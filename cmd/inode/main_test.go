package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"inode"
)

var cliBinary string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "inode-cli-test-")
	if err != nil {
		panic(err)
	}
	cliBinary = filepath.Join(dir, "inode")
	build := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", "-race", "-o", cliBinary, ".")
	if data, err := build.CombinedOutput(); err != nil {
		os.RemoveAll(dir)
		fmt.Fprintf(os.Stderr, "%s: %v\n", data, err)
		os.Exit(1)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

func invokeCLI(ctx context.Context, args []string, out, diagnostic *bytes.Buffer) error {
	cmd := exec.CommandContext(ctx, cliBinary, args...)
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	cmd.Stdout, cmd.Stderr = out, diagnostic
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w: %s", err, diagnostic)
	}
	return nil
}

func cliProject(t *testing.T) {
	t.Helper()
	t.Chdir(t.TempDir())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(ctx, []string{"stop"}, &out, &diagnostic); err != nil {
			t.Errorf("cleanup: %v", err)
		}
		if _, _, err := inode.Connect(ctx, ".", false); err == nil {
			t.Error("backend left running")
		}
	})
}

func TestHelp(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, arg := range []string{"help", "-h", "--help"} {
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(context.Background(), []string{arg}, &out, &diagnostic); err != nil {
			t.Fatal(err)
		}
		if out.String() != inode.Help()+"\n"+usage+"\n" || diagnostic.Len() != 0 {
			t.Fatalf("help: %s; %s", &out, &diagnostic)
		}
	}
	var out bytes.Buffer
	if err := invokeCLI(context.Background(), []string{"skill"}, &out, &bytes.Buffer{}); err != nil || out.String() != inode.Skill() || !strings.Contains(out.String(), "name: inode") {
		t.Fatalf("skill: %s; %v", &out, err)
	}
	if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
		t.Fatal("help touched the project")
	}
}

func TestCommands(t *testing.T) {
	cliProject(t)
	if err := os.WriteFile("upper.flow", []byte("inputs: {text: text}\nsteps: {upper: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =upper.text}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		args    []string
		content string
		fails   bool
	}{
		{[]string{"nodes"}, "upper\t", false},
		{[]string{"show", "upper"}, `"no_outside_effect": true`, false},
		{[]string{"check", "upper.flow"}, `"problems": []`, false},
		{[]string{"check", `{"outputs":{"text":"hi"}}`}, `"problems": []`, false},
		{[]string{"save", "draft", "", `{"outputs":{"text":"hi"}}`}, `"name": "draft"`, false},
		{[]string{"run", "upper", "text=hi"}, `"text": "HI"`, false},
		{[]string{"run", "text.upper", "text=123"}, `"text": "123"`, false},
		{[]string{"run", "map", "over=[hi, yo]", "do=text.upper"}, `"YO"`, false},
		{[]string{"run", "retry", "times=1", "do={use: text.upper, in: {text: hi}}"}, `"result": "HI"`, false},
		{[]string{"run", "number.add", "a=2", "b=3"}, `"value": 5`, false},
		{[]string{"run", "text.join", "parts=[a, b]", "separator=,"}, `"text": "a,b"`, false},
		{[]string{"run", "data.value", "value==a.b"}, `"value": "=a.b"`, false},
		{[]string{"runs"}, "\tupper\tdone", false},
		{[]string{"run", "upper"}, "required port", true},
		{[]string{"run", "upper", "text=hi", "other=1"}, "unknown port", true},
		{[]string{"run", "upper", "text=hi", "text=bye"}, "repeated", true},
		{[]string{"run", "upper", "text"}, "use key=value", true},
		{[]string{"run", "number.add", "a=hi", "b=3"}, "needs number", true},
		{[]string{"run", "number.divide", "a=1", "b=0"}, "non-zero divisor", true},
		{[]string{"run", "text.join", "parts=["}, "YAML value", true},
		{[]string{"show", "missing"}, "unknown node", true},
		{[]string{"check", "missing"}, "unknown node", true},
		{[]string{"nodes", "extra"}, "usage:", true},
		{nil, "usage:", true},
	} {
		t.Run(strings.Join(test.args, " "), func(t *testing.T) {
			var out, diagnostic bytes.Buffer
			err := invokeCLI(context.Background(), test.args, &out, &diagnostic)
			if test.fails {
				if err == nil || !strings.Contains(err.Error(), test.content) {
					t.Fatalf("wanted %q; got %v", test.content, err)
				}
			} else if err != nil || !strings.Contains(out.String(), test.content) || test.args[0] != "nodes" && test.args[0] != "runs" && !json.Valid(out.Bytes()) {
				t.Fatalf("got %s, %v; wanted %q", &out, err, test.content)
			}
		})
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(context.Background(), []string{"runs"}, &out, &diagnostic); err != nil || out.Len() == 0 {
		t.Fatalf("missing records: %s, %v", &out, err)
	}
	id := strings.Fields(out.String())[0]
	out.Reset()
	if err := invokeCLI(context.Background(), []string{"runs", "show", id}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), id) {
		t.Fatalf("show run: %s, %v", &out, err)
	}
	out.Reset()
	if err := invokeCLI(context.Background(), []string{"runs", "again", id}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	var next string
	if err := json.Unmarshal(out.Bytes(), &next); err != nil || next == "" || next == id {
		t.Fatalf("run again: %s, %v", &out, err)
	}
}

func TestRunPinsFileBeforeExecution(t *testing.T) {
	cliProject(t)
	if err := os.Mkdir("nodes", 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"source.bin":     "accepted before execution reads stdin",
		"nodes/pin.node": "doc: Wait before reading a file\ninputs: {source: file}\noutputs: {result: file}\nrun: {args: [python3, wait.py], stdin: =inputs.source, stdout: result}",
		"nodes/wait.py":  "import shutil,sys,time\nfrom pathlib import Path\nPath('../ready').touch()\nwhile not Path('../release').exists(): time.sleep(0.005)\nshutil.copyfileobj(sys.stdin.buffer,sys.stdout.buffer)\n",
	} {
		if err := os.WriteFile(name, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var out, diagnostic bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- invokeCLI(ctx, []string{"run", "pin", "source=source.bin"}, &out, &diagnostic) }()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat("ready"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("file reader did not reach its gate")
		}
		time.Sleep(5 * time.Millisecond)
	}
	p, err := inode.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	runs, err := p.Runs()
	if err != nil || len(runs) != 1 || runs[0].State != "running" || runs[0].Started.IsZero() {
		t.Fatalf("accepted ordinary run: %+v, %v", runs, err)
	}
	accepted, ok := runs[0].Inputs["source"].(map[string]any)
	if !ok || accepted["$file"] == nil {
		t.Fatalf("ordinary acceptance retained a path: %+v", runs[0])
	}
	// Ordinary runs call begin before launch; there is no pre-begin run queue.
	// The reader is blocked, yet acceptance has already persisted the bytes.
	blob := filepath.Join(".inode", "files", strings.TrimPrefix(accepted["$file"].(string), "sha256:"))
	data, err := os.ReadFile(blob)
	if err != nil || string(data) != "accepted before execution reads stdin" {
		t.Fatalf("bytes were not pinned on acceptance: %q, %v", data, err)
	}
	if err := os.Remove("source.bin"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("release", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var outputs map[string]map[string]any
	if err := json.Unmarshal(out.Bytes(), &outputs); err != nil || outputs["result"]["$file"] != accepted["$file"] {
		t.Fatalf("CLI lost accepted bytes: %s, %v", &out, err)
	}
}

func TestPluginCommands(t *testing.T) {
	source, err := filepath.Abs("../../examples/tiny_plugin")
	if err != nil {
		t.Fatal(err)
	}
	cliProject(t)
	if err := os.CopyFS("tiny_plugin", os.DirFS(source)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("broken.flow", []byte("steps: ["), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		args    []string
		content string
	}{
		{[]string{"add", `{"source":"tiny_plugin","kind":"plugin"}`}, "tiny\t1\nAdd a short greeting\nAccesses:\n- Reads and writes its own greeting file."},
		{[]string{"plugins"}, "tiny\t1\tinstalled\ttiny_plugin"},
		{[]string{"nodes"}, "tiny.greet\tGreet a name"},
		{[]string{"nodes"}, "broken\tbroken.flow:"},
		{[]string{"show", "tiny.greet"}, `"name": "tiny.greet"`},
		{[]string{"run", "tiny.greet", "name=cat"}, `"text": "hi cat"`},
	} {
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(context.Background(), test.args, &out, &diagnostic); err != nil || !strings.Contains(out.String(), test.content) {
			t.Fatalf("%v: %s, %v", test.args, &out, err)
		}
	}
	if err := os.RemoveAll(".inode/plugins/tiny"); err != nil {
		t.Fatal(err)
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(context.Background(), []string{"plugins"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), "tiny\t1\tmissing\ttiny_plugin") {
		t.Fatalf("missing: %s, %v", &out, err)
	}
	if err := invokeCLI(context.Background(), []string{"show", "tiny.greet"}, &out, &diagnostic); err == nil || !strings.Contains(err.Error(), "inode add tiny_plugin") {
		t.Fatalf("missing diagnosis: %v", err)
	}
	if err := invokeCLI(context.Background(), []string{"remove", "tiny"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := invokeCLI(context.Background(), []string{"plugins"}, &out, &diagnostic); err != nil || out.Len() != 0 {
		t.Fatalf("removed: %s, %v", &out, err)
	}
}

func TestCLIRunFiltersAndRemove(t *testing.T) {
	cliProject(t)
	const trigger = "--x\tline\n\x1b[31m"
	if err := os.MkdirAll(".inode/runs", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(".inode/runs/broken.json", []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, record := range []inode.Record{
		{ID: "a", Node: "daily", Trigger: "morning", State: "done"},
		{ID: "b", Node: "daily", Trigger: "morning", State: "failed"},
		{ID: "c", Node: "daily", Trigger: "morning-2", State: "done"},
		{ID: "d", Node: "daily-2", Trigger: "morning", State: "done"},
		{ID: "e", Node: "--daily", Step: "a\tb", Trigger: trigger, State: "done"},
	} {
		data, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(".inode", "runs", record.ID+".json"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	runs := func(args ...string) string {
		t.Helper()
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(t.Context(), append([]string{"runs"}, args...), &out, &diagnostic); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	if got := runs("--node", "daily", "--trigger", "morning", "--state", "done"); got != "a\tdaily\tdone\tmorning\n" {
		t.Fatalf("filtered runs: %q", got)
	}
	if got := runs("--state=corrupt"); got != "broken\t(corrupt)\tcorrupt\t\n" {
		t.Fatalf("corrupt run: %q", got)
	}
	if got := runs("--node=--daily", "--trigger="+trigger, "--state=done"); got != "e\t--daily · "+inode.SanitizeTerminal("a\tb")+"\tdone\t"+inode.SanitizeTerminal(trigger)+"\n" {
		t.Fatalf("filtered and sanitized runs: %q", got)
	}
	for _, args := range [][]string{{"runs", "remove"}, {"runs", "--bad", "x"}, {"runs", "--node"}, {"runs", "--node", "--daily"}, {"runs", "remove", "a", "gone"}} {
		if err := invokeCLI(t.Context(), args, &bytes.Buffer{}, &bytes.Buffer{}); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
	runs("remove", "a", "b", "e", "broken")
	if got := runs(); strings.Count(got, "\n") != 2 || !strings.HasPrefix(got, "c\t") || !strings.Contains(got, "\nd\t") {
		t.Fatalf("remaining runs: %q", got)
	}
}

func TestCLITriggerDoc(t *testing.T) {
	cliProject(t)
	if err := os.WriteFile("digest.flow", []byte("inputs: {doc: text}\noutputs: {text: =inputs.doc}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, flags := range [][]string{{"--doc", "  Morning digest  "}, {"--doc=Evening\tnews\x1b[31m"}, {"--doc", "run=note"}} {
		args := append([]string{"trigger", "add"}, flags...)
		args = append(args, "schedule.every", "interval=60", "run=digest", "doc=body")
		if err := invokeCLI(t.Context(), args, &bytes.Buffer{}, &bytes.Buffer{}); err != nil {
			t.Fatal(err)
		}
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"trigger", "list"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	for _, doc := range []string{"Morning digest", inode.SanitizeTerminal("Evening\tnews\x1b[31m"), "run=note"} {
		if !strings.Contains(out.String(), "-> digest · "+doc+"\toff") {
			t.Fatalf("missing sanitized trigger note %q: %q", doc, out.String())
		}
	}
	data, err := os.ReadFile("triggers/schedule.every-1.flow")
	if err != nil || !bytes.Contains(data, []byte("doc: body")) {
		t.Fatalf("target doc input lost: %s, %v", data, err)
	}
}

func TestCLITriggerSaveAndWorkflowRemove(t *testing.T) {
	cliProject(t)
	if err := os.WriteFile("message.flow", []byte("outputs: {text: hi}"), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(args ...string) []byte {
		t.Helper()
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(t.Context(), args, &out, &diagnostic); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return out.Bytes()
	}
	var node inode.Node
	if err := json.Unmarshal(call("show", "message"), &node); err != nil {
		t.Fatal(err)
	}
	var name string
	if err := json.Unmarshal(call("trigger", "add", "schedule.every", "interval=60", "run=message"), &name); err != nil {
		t.Fatal(err)
	}
	fields := strings.Split(strings.TrimSpace(string(call("trigger", "list"))), "\t")
	v := fields[len(fields)-1]
	if len(v) != 64 {
		t.Fatalf("missing trigger version in %q", fields)
	}
	var saved inode.Trigger
	data := call("trigger", "save", name, v, "--doc", "  updated  ", "schedule.every", "interval=30", "run=message")
	if err := json.Unmarshal(data, &saved); err != nil || saved.Workflow.Doc != "updated" || saved.Version == v || saved.State != "off" {
		t.Fatalf("trigger save: %s, %v", data, err)
	}
	if err := invokeCLI(t.Context(), []string{"workflow", "remove", "message", node.Version}, &bytes.Buffer{}, &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), name) {
		t.Fatalf("expected trigger reference: %v", err)
	}
	draft := `{"steps":{"event":{"use":"schedule.every","in":{"interval":60}},"run":{"use":"text.upper","in":{"text":"hi"},"after":["event"]}}}`
	data = call("trigger", "save", name, saved.Version, draft)
	if err := json.Unmarshal(data, &saved); err != nil || saved.Workflow.Steps["run"].Use.Name != "text.upper" {
		t.Fatalf("JSON trigger save: %s, %v", data, err)
	}
	call("workflow", "remove", "message", node.Version)
	if _, err := os.Stat("message.flow"); !os.IsNotExist(err) {
		t.Fatalf("message.flow still present: %v", err)
	}
}

func TestTriggerCommands(t *testing.T) {
	cliProject(t)
	if err := os.WriteFile("upper.flow", []byte("inputs: {text: text}\nsteps: {u: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =u.text}"), 0600); err != nil {
		t.Fatal(err)
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"trigger", "add", "schedule.every", "interval=0.002", "run=upper", "text=hi"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	var name string
	if err := json.Unmarshal(out.Bytes(), &name); err != nil || name != "schedule.every-1" {
		t.Fatalf("trigger name: %s, %v", &out, err)
	}
	for _, args := range [][]string{{"trigger", "list"}, {"trigger", "on", name}, {"trigger", "off", name}, {"trigger", "clear", name}, {"trigger", "remove", name}} {
		out.Reset()
		diagnostic.Reset()
		if err := invokeCLI(t.Context(), args, &out, &diagnostic); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		if args[1] == "list" && !strings.Contains(out.String(), name+"\tschedule.every interval=0.002 -> upper\toff\t") {
			t.Fatalf("trigger list: %s", &out)
		}
	}
	out.Reset()
	if err := invokeCLI(t.Context(), []string{"trigger", "list"}, &out, &diagnostic); err != nil || out.Len() != 0 {
		t.Fatalf("trigger remove: %s, %v", &out, err)
	}
}

func TestSecretCommands(t *testing.T) {
	cliProject(t)
	var out, diagnostic bytes.Buffer
	for _, action := range []string{"create", "set"} {
		out.Reset()
		diagnostic.Reset()
		if err := invokeCLI(t.Context(), []string{"secret", action, "token", "argument-value"}, &out, &diagnostic); err == nil || !strings.Contains(err.Error(), "usage:") || strings.Contains(err.Error(), "argument-value") {
			t.Fatalf("secret %s must refuse an argument value: %v", action, err)
		}
	}
	if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
		t.Fatal("invalid command started a backend")
	}
	if err := os.Mkdir("nodes", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("nodes/length.node", []byte("doc: Length\ninputs: {token: secret}\noutputs: {length: number}\nrun: python3 length.py"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("nodes/length.py", []byte("import json,sys\nprint(json.dumps({'length':len(json.load(sys.stdin)['token'])}))\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		action, input string
		want          int
		conflict      bool
	}{
		{"create", "abc\r\n", 3, false},
		{"create", "replacement\n", 3, true},
		{"set", "abc", 3, false},
		{"set", "abc\n", 3, false},
		{"set", "abc\r\n", 3, false},
		{"set", "abc\n\n", 4, false},
		{"set", "abc\r", 4, false},
	} {
		out.Reset()
		diagnostic.Reset()
		cmd := exec.CommandContext(t.Context(), cliBinary, "secret", test.action, "123")
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(test.input)
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		if test.conflict {
			if err == nil || !strings.Contains(diagnostic.String(), `secret "123" already exists`) {
				t.Fatalf("duplicate create: %s, %v", &diagnostic, err)
			}
			if value, err := os.ReadFile(".inode/secrets/123.secret"); err != nil || string(value) != "abc" {
				t.Fatalf("duplicate create did not preserve the original secret: %v", err)
			}
		} else if err != nil {
			t.Fatalf("%s from stdin: %s, %v", test.action, &diagnostic, err)
		}
		if strings.Contains(out.String()+diagnostic.String(), strings.TrimSpace(test.input)) {
			t.Fatalf("secret %s echoed stdin", test.action)
		}
		if err := invokeCLI(t.Context(), []string{"run", "length", "token=123"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), fmt.Sprintf(`"length": %d`, test.want)) {
			t.Fatalf("stdin %q: %s, %v", test.input, &out, err)
		}
	}
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"secret", "list"}, "123\n"},
		{[]string{"secret", "remove", "123"}, ""},
		{[]string{"secret", "list"}, ""},
	} {
		out.Reset()
		diagnostic.Reset()
		if err := invokeCLI(t.Context(), test.args, &out, &diagnostic); err != nil || out.String() != test.want {
			t.Fatalf("%v: %s, %v", test.args, &out, err)
		}
	}
}

func TestSecretTerminalPrompt(t *testing.T) {
	cliProject(t)
	script := `import os, pty, select, subprocess, sys, termios, time
master, slave = pty.openpty()
initial = termios.tcgetattr(slave)
process = subprocess.Popen([sys.argv[1], "secret", sys.argv[2], "token"], stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    diagnostic = b""
    while not diagnostic.endswith(b"Secret value: "):
        assert select.select([process.stderr], [], [], 5)[0], "no prompt"
        data = os.read(process.stderr.fileno(), 4096)
        assert data, "exited before prompting"
        diagnostic += data
    deadline = time.monotonic() + 5
    while termios.tcgetattr(slave)[3] & termios.ECHO:
        assert time.monotonic() < deadline, "echo stayed enabled"
        time.sleep(0.001)
    os.write(master, b"abc\n")
    output, error = process.communicate(timeout=5)
    assert process.returncode == 0, error
    assert termios.tcgetattr(slave) == initial, "terminal was not restored"
    echoed = os.read(master, 4096) if select.select([master], [], [], 0)[0] else b""
    assert b"abc" not in diagnostic + output + error + echoed, "secret was echoed"
    assert output == b"" and error == b"\n", (output, error)
finally:
    if process.poll() is None:
        process.kill()
        process.wait()
    os.close(master)
    os.close(slave)
`
	for _, action := range []string{"create", "set"} {
		cmd := exec.CommandContext(t.Context(), "python3", "-c", script, cliBinary, action)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		if data, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("secret %s terminal prompt: %s, %v", action, data, err)
		}
	}
	value, err := os.ReadFile(".inode/secrets/token.secret")
	if err != nil || string(value) != "abc" {
		t.Fatalf("terminal input: %q, %v", value, err)
	}
}

func TestRunFromPreviewSourceRemoved(t *testing.T) {
	t.Chdir(t.TempDir())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var args []any
		if err := json.NewDecoder(r.Body).Decode(&args); err != nil {
			t.Error(err)
			return
		}
		switch args[0] {
		case "runs from":
			fmt.Fprintf(w, `{"value":{"source":{"run":%q,"step":"b"},"inputs":{"copy1":"HI"}}}`, args[1])
		case "runs show":
			reply := inode.CallError{Message: `run "other" not found: file does not exist`}
			switch args[1] {
			case "gone":
				reply.Message, reply.Kind = "source has disappeared", "not_found"
			case "denied":
				reply.Message = "open /not found/denied.json: permission denied"
			}
			json.NewEncoder(w).Encode(reply)
		default:
			t.Errorf("unexpected operation: %v", args)
		}
	}))
	defer server.Close()
	if err := os.Mkdir(".inode", 0700); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(inode.Client{Address: server.Listener.Addr().String()})
	if err := os.WriteFile(".inode/backend", data, 0600); err != nil {
		t.Fatal(err)
	}
	var out, diagnostic bytes.Buffer
	err := command(t.Context(), []string{"runs", "from", "gone", "b"}, &out, &diagnostic)
	if err != nil || !strings.Contains(out.String(), `"HI"`) || diagnostic.Len() != 0 {
		t.Fatalf("preview after removal: %s, %s, %v", &out, &diagnostic, err)
	}
	for _, id := range []string{"denied", "other"} {
		if err := command(t.Context(), []string{"runs", "from", id, "b"}, &out, &diagnostic); err == nil || !strings.Contains(err.Error(), "not found") {
			t.Fatalf("lost source lookup error for %q: %v", id, err)
		}
	}
}

func TestRunFromCommand(t *testing.T) {
	cliProject(t)
	flow := "steps: {a: {use: text.upper, in: {text: hi}}, b: {use: text.upper, in: {text: =a.text}}}\noutputs: {text: =b.text}"
	if err := os.WriteFile("tiny.flow", []byte(flow), 0600); err != nil {
		t.Fatal(err)
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"run", "tiny"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := invokeCLI(t.Context(), []string{"runs"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	id := strings.Fields(out.String())[0]
	for _, start := range []bool{false, true} {
		args := []string{"runs", "from", id, "b"}
		if start {
			args = append(args, "--start")
		}
		out.Reset()
		diagnostic.Reset()
		if err := invokeCLI(t.Context(), args, &out, &diagnostic); err != nil {
			t.Fatal(err)
		}
		if !start && (!strings.Contains(out.String(), `"source"`) || !strings.Contains(out.String(), `"HI"`) || !strings.Contains(diagnostic.String(), "ago") || !strings.Contains(diagnostic.String(), "--start")) {
			t.Fatalf("preview/provenance/confirmation missing: %s, %s", &out, &diagnostic)
		}
		if start {
			var next string
			if err := json.Unmarshal(out.Bytes(), &next); err != nil || next == "" || next == id {
				t.Fatalf("start: %s, %v", &out, err)
			}
		}
	}
}

func TestBackendLifecycleCommands(t *testing.T) {
	cliProject(t)
	for _, args := range [][]string{nil, {"help"}, {"version"}, {"unknown"}, {"nodes", "extra"}, {"stop"}} {
		var out, diagnostic bytes.Buffer
		invokeCLI(context.Background(), args, &out, &diagnostic)
		if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
			t.Fatalf("%v started or prepared a backend", args)
		}
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(context.Background(), []string{"nodes"}, &out, &diagnostic); err != nil || !strings.Contains(diagnostic.String(), "started backend") || !strings.Contains(diagnostic.String(), "inode stop") {
		t.Fatalf("automatic start: %s, %v", &diagnostic, err)
	}
	first, err := os.ReadFile(".inode/backend")
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"nodes"}, {"start"}} {
		out.Reset()
		diagnostic.Reset()
		if err := invokeCLI(context.Background(), args, &out, &diagnostic); err != nil || strings.Contains(diagnostic.String(), "started backend") {
			t.Fatalf("reuse %v: %s, %v", args, &diagnostic, err)
		}
		current, err := os.ReadFile(".inode/backend")
		if err != nil || !bytes.Equal(first, current) {
			t.Fatalf("%v replaced the backend", args)
		}
	}
	out.Reset()
	diagnostic.Reset()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := invokeCLI(ctx, []string{"serve"}, &out, &diagnostic); err == nil || !strings.Contains(diagnostic.String(), "already holds") {
		t.Fatalf("second backend: %s, %v", &diagnostic, err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(ctx, []string{"stop"}, &out, &diagnostic); err != nil || out.String() != "backend stopped\n" {
		t.Fatalf("stop: %s, %v", &out, err)
	}
	if _, err := os.Stat(".inode/backend"); !os.IsNotExist(err) {
		t.Fatal("stop kept the connection file")
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(ctx, []string{"start"}, &out, &diagnostic); err != nil || !strings.Contains(diagnostic.String(), "started backend") || !strings.Contains(out.String(), "http://127.0.0.1:") {
		t.Fatalf("explicit start: %s, %s, %v", &out, &diagnostic, err)
	}
}

func TestInterruptRunCommand(t *testing.T) {
	cliProject(t)
	if err := os.Mkdir("nodes", 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"wait.node": "doc: Wait\nrun: python3 wait.py",
		"wait.py":   "import json, signal, sys\njson.load(sys.stdin)\nopen('ready', 'w').close()\nsignal.pause()\n",
	} {
		if err := os.WriteFile(filepath.Join("nodes", name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diagnostic bytes.Buffer
	cmd := exec.Command(cliBinary, "run", "wait")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	cmd.Stdout, cmd.Stderr = &out, &diagnostic
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() { cmd.Process.Kill() })
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		if _, err := os.Stat("nodes/ready"); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("command exited before its run: %s, %v", &diagnostic, err)
		case <-deadline:
			t.Fatal("program did not start")
		case <-tick.C:
		}
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err == nil || !strings.Contains(diagnostic.String(), "interrupted") {
			t.Fatalf("interruption: %s, %v", &diagnostic, err)
		}
	case <-deadline:
		t.Fatal("interrupted command did not stop its run")
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(context.Background(), []string{"runs"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), "\twait\tinterrupted") {
		t.Fatalf("backend run survived the interrupt: %s, %v", &out, err)
	}
}

func TestRunPartCommand(t *testing.T) {
	cliProject(t)
	flow := `inputs:
  text: text
  unused: {type: text, optional: true}
steps:
  a: {use: text.upper, in: {text: =inputs.text}}
  b: {use: text.join, in: {parts: [=a.text, "!"], separator: ""}}
  broken: {use: number.add, in: {a: =b.text, b: 1}}
outputs: {out: =broken.value}
`
	if err := os.WriteFile("part.flow", []byte(flow), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"run", "--to"},
		{"run", "--to", "b"},
		{"run", "part", "--to", "a", "--to", "b"},
	} {
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(t.Context(), args, &out, &diagnostic); err == nil {
			t.Fatalf("%v should fail", args)
		}
	}
	if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
		t.Fatal("invalid run --to flags started a backend")
	}
	for _, args := range [][]string{
		{"run", "part", "--to", "b", "text=Hi"},
		{"run", "part", "--to", "b", "text=Hi", "unused=extra"},
		{"run", "--to", "b", "part", "text=Hi"},
		{"run", "part", "--to=a", "text=Hi"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			var out, diagnostic bytes.Buffer
			if err := invokeCLI(t.Context(), args, &out, &diagnostic); err != nil {
				t.Fatalf("%v: %s, %v", args, &diagnostic, err)
			}
			var outputs map[string]any
			if err := json.Unmarshal(out.Bytes(), &outputs); err != nil {
				t.Fatalf("output JSON: %s, %v", &out, err)
			}
			want := "HI!"
			if slices.Contains(args, "--to=a") {
				want = "HI"
			}
			if outputs["text"] != want {
				t.Fatalf("got %#v, want text=%q", outputs, want)
			}
		})
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"runs"}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "\tpart · b\tdone") || !strings.Contains(out.String(), "\tpart · a\tdone") {
		t.Fatalf("runs table should format node · step: %s", &out)
	}
	var partID string
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if strings.Contains(line, "\tpart · b\tdone") {
			partID = strings.Fields(line)[0]
			break
		}
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"runs", "show", partID}, &out, &diagnostic); err != nil {
		t.Fatal(err)
	}
	var record struct {
		Node    string `json:"node"`
		Step    string `json:"step"`
		Unsaved bool   `json:"unsaved"`
	}
	if err := json.Unmarshal(out.Bytes(), &record); err != nil || record.Node != "part" || record.Step != "b" || record.Unsaved {
		t.Fatalf("part run record: %s, %v", &out, err)
	}
	updated := strings.Replace(flow, `"!"`, `"?"`, 1)
	if err := os.WriteFile("part.flow", []byte(updated), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"runs", "again", partID}, &out, &diagnostic); err != nil {
		t.Fatalf("runs again: %s, %v", &diagnostic, err)
	}
	var nextID string
	if err := json.Unmarshal(out.Bytes(), &nextID); err != nil || nextID == "" || nextID == partID {
		t.Fatalf("runs again id: %s, %v", &out, err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"runs", "follow", nextID}, &out, &diagnostic); err != nil {
		t.Fatalf("runs follow: %s, %v", &diagnostic, err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	var rerun struct {
		State   string         `json:"state"`
		Outputs map[string]any `json:"outputs"`
	}
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &rerun); err != nil || rerun.State != "done" || rerun.Outputs["text"] != "HI?" {
		t.Fatalf("runs again should reflect updated saved workflow: %s, %v", lines[len(lines)-1], err)
	}
}

func TestParseFitsArgs(t *testing.T) {
	flow := `{"steps":{"a":{"use":"agent"}}}`
	for _, test := range []struct {
		args        []string
		use         string
		path        []string
		all, asJSON bool
	}{
		{[]string{"agent", "model"}, "agent", []string{"model"}, false, false},
		{[]string{"--", "-demo", "a.text"}, "-demo", []string{"steps", "a", "in", "text"}, false, false},
		{[]string{"--json", "--", "-demo", "--all"}, "-demo", []string{"--all"}, false, true},
		{[]string{" \n" + flow + "\t", " \t[\"steps\",\"a\",\"in\",\"model\"]\n"}, flow, []string{"steps", "a", "in", "model"}, false, false},
		{[]string{"agent", "--all", "in.model"}, "agent", []string{"in", "model"}, true, false},
		{[]string{"--json", "flow.flow", "a.model", "--all"}, "flow.flow", []string{"steps", "a", "in", "model"}, true, true},
		{[]string{"flow", "a.after", "--json"}, "flow", []string{"steps", "a", "after"}, false, true},
		{[]string{"flow", "steps.a.in.tools.0"}, "flow", []string{"steps", "a", "in", "tools", "0"}, false, false},
		{[]string{"flow", "steps/a/in/model"}, "flow", []string{"steps", "a", "in", "model"}, false, false},
		{[]string{"flow", "outputs.result"}, "flow", []string{"outputs", "result"}, false, false},
		{[]string{"flow", "source.page.body"}, "flow", []string{"source", "page", "body"}, false, false},
		{[]string{"flow", "source.page"}, "flow", []string{"source", "page"}, false, false},
		{[]string{"flow", "steps.a"}, "flow", []string{"steps", "a"}, false, false},
		{[]string{flow, `["steps","a","in","model"]`}, flow, []string{"steps", "a", "in", "model"}, false, false},
		{[]string{flow, `["a","b.c"]`}, flow, []string{"a", "b.c"}, false, false},
	} {
		use, path, all, asJSON, err := parseFitsArgs(test.args)
		if err != nil || use != test.use || !slices.Equal(path, test.path) || all != test.all || asJSON != test.asJSON {
			t.Errorf("%q: got %q %q all=%v json=%v, %v", test.args, use, path, all, asJSON, err)
		}
	}
	for _, test := range []struct {
		args []string
		want string
	}{
		{nil, "usage:"},
		{[]string{"agent", "--json"}, "usage:"},
		{[]string{"agent", "model", "extra"}, "usage:"},
		{[]string{"--bad", "agent", "model"}, "unknown flag"},
		{[]string{"--all", "agent", "--all", "model"}, "--all is repeated"},
		{[]string{"agent", "--json", "model", "--json"}, "--json is repeated"},
		{[]string{"{", "model"}, "workflow JSON"},
		{[]string{" \n{", "model"}, "workflow JSON"},
		{[]string{"agent", "  ["}, "array of strings"},
		{[]string{"agent", "["}, "array of strings"},
		{[]string{"agent", `["tools",0]`}, "array of strings"},
		{[]string{"agent", "[]"}, "empty"},
		{[]string{"agent", "steps..in.model"}, "empty"},
	} {
		if _, _, _, _, err := parseFitsArgs(test.args); err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("%q: got %v, want %q", test.args, err, test.want)
		}
	}
}

func TestFormatFits(t *testing.T) {
	data := json.RawMessage(`{"kind":"box","box":{"accepts_zero":true},"candidates":[
		{"name":"chat","status":"needs_fill","mode":"box","fill_inputs":["key"],"caller_inputs":["request"],"doc":"Send\ta\nmessage"},
		{"name":"upper","status":"ready","mode":"box","caller_inputs":["text"]},
		{"name":"fetch","status":"needs_fill","mode":"box","fill_inputs":["url","token"]},
		{"name":"zero","status":"ready","mode":"box"},
		{"name":"plain","status":"ready","mode":"wire","port":"text"},
		{"name":"list","status":"unchecked","mode":"wire","port":"text","wrap_list":true},
		{"name":"next","status":"ready","mode":"after"},
		{"name":"bad\r","status":"incompatible","mode":"box","reason":"wrong\u001btype","doc":"Bad"}
	]}`)
	want := "chat\tneeds_fill\tfill: key; caller: request\tSend\\ta\\nmessage\n" +
		"upper\tready\tcaller: text\t\nfetch\tneeds_fill\tfill: url, token\t\nzero\tready\tbox\t\n" +
		"plain\tready\tport: text\t\nlist\tunchecked\tport: text (list)\t\nnext\tready\tafter\t\n"
	for _, all := range []bool{false, true} {
		var out, diagnostic bytes.Buffer
		if all {
			want += "bad\\r\tincompatible\twrong\\x1btype\tBad\n"
		}
		if err := formatFits(data, all, false, &out, &diagnostic); err != nil || out.String() != want || diagnostic.Len() != 0 {
			t.Errorf("all=%v: %q, %q, %v", all, &out, &diagnostic, err)
		}
	}
	var out, diagnostic, pretty bytes.Buffer
	if err := json.Indent(&pretty, data, "", "  "); err != nil {
		t.Fatal(err)
	}
	if err := formatFits(data, false, true, &out, &diagnostic); err != nil || out.String() != pretty.String()+"\n" || diagnostic.Len() != 0 {
		t.Errorf("JSON: %s, %s, %v", &out, &diagnostic, err)
	}
	out.Reset()
	empty := json.RawMessage(`{"expected":"text\n","candidates":[{"status":"incompatible"}]}`)
	if err := formatFits(empty, false, false, &out, &diagnostic); err != nil || out.Len() != 0 || diagnostic.String() != "no installed nodes fit text\\n; try inode search or --all\n" {
		t.Errorf("empty: %q, %q, %v", &out, &diagnostic, err)
	}
}

func TestFitsRequest(t *testing.T) {
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"--", "-demo", "a.text"}, `["fits","-demo",["steps","a","in","text"],"-demo"]`},
		{[]string{"demo.flow", "a.after"}, `["fits","demo.flow",["steps","a","after"],"demo.flow"]`},
		{[]string{`  {"steps":{}}  `, `  ["outputs","result"]  `}, `["fits",{"steps":{}},["outputs","result"],""]`},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, err := io.ReadAll(r.Body)
			if err != nil || string(body) != test.want {
				t.Errorf("fits %q: got %s, %v, want %s", test.args, body, err, test.want)
			}
			fmt.Fprintln(w, `{"value":{"kind":"value","candidates":[]}}`)
		}))
		client := &inode.Client{Address: server.Listener.Addr().String()}
		err := fits(t.Context(), client, test.args, io.Discard, io.Discard)
		server.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestFitsCommand(t *testing.T) {
	cliProject(t)
	flow := `{"steps":{"a":{"use":"text.upper","in":{"text":"hi"}}},"outputs":{"result":"=a.text"}}`
	for _, name := range []string{"flow.flow", "-demo.flow"} {
		if err := os.WriteFile(name, []byte(flow), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"fits", "flow", "a.text", "--bad"}, &out, &diagnostic); err == nil || !strings.Contains(err.Error(), "unknown flag") {
		t.Fatalf("invalid flag: %v", err)
	}
	if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
		t.Fatal("invalid fits flags started a backend")
	}
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"fits", "flow.flow", "a.text"}, "text.upper\tready\tport: text\t"},
		{[]string{"fits", "--", "-demo", "a.text"}, "text.upper\tready\tport: text\t"},
		{[]string{"fits", "flow", "a.after"}, "text.upper\tready\tafter\t"},
		{[]string{"fits", "text.upper", "--all", "text"}, "number.add\tincompatible\t"},
		{[]string{"fits", "--json", "\n" + flow + " ", `  ["steps","a","in","text"]  `}, `"kind": "value"`},
	} {
		out.Reset()
		diagnostic.Reset()
		err := invokeCLI(t.Context(), test.args, &out, &diagnostic)
		if err != nil || !strings.Contains(out.String(), test.want) || slices.Contains(test.args, "--json") && !json.Valid(out.Bytes()) {
			t.Errorf("%q: %s, %s, %v", test.args, &out, &diagnostic, err)
		}
	}
}

func TestExtractCommand(t *testing.T) {
	cliProject(t)
	flow := `inputs: {x: text}
steps:
  a: {use: text.upper, in: {text: =inputs.x}}
  b: {use: text.join, in: {parts: [=a.text, "!"], separator: ""}}
outputs: {out: =b.text}
`
	if err := os.WriteFile("flow.flow", []byte(flow), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"extract"},
		{"extract", "flow"},
		{"extract", "flow", "--steps", ""},
		{"extract", "flow", "--steps", "a,,b"},
		{"extract", "flow", "--steps", "a", "--bogus"},
	} {
		var out, diagnostic bytes.Buffer
		if err := invokeCLI(t.Context(), args, &out, &diagnostic); err == nil {
			t.Fatalf("%v should fail", args)
		}
	}
	if _, err := os.Stat(".inode"); !os.IsNotExist(err) {
		t.Fatal("invalid extract flags started a backend")
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"extract", "flow", "--steps", "a"}, &out, &diagnostic); err != nil {
		t.Fatalf("extract: %s, %v", &diagnostic, err)
	}
	var result struct {
		Workflow json.RawMessage `json:"workflow"`
		Name     string          `json:"name"`
		Inner    json.RawMessage `json:"inner"`
	}
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || result.Name == "" || len(result.Workflow) == 0 || len(result.Inner) == 0 {
		t.Fatalf("extract result: %s, %v", &out, err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"extract", "flow", "--steps", "a,b", "--inputs", "a.text", "--outputs", "b.text", "--save", "sub"}, &out, &diagnostic); err != nil {
		t.Fatalf("extract --save: %s, %v", &diagnostic, err)
	}
	var saved struct {
		Saved struct {
			Name string `json:"name"`
		} `json:"saved"`
		Extracted struct {
			Name     string `json:"name"`
			Workflow struct {
				Steps map[string]struct {
					Use any `json:"use"`
				} `json:"steps"`
			} `json:"workflow"`
		} `json:"extracted"`
	}
	if err := json.Unmarshal(out.Bytes(), &saved); err != nil || saved.Saved.Name != "sub" || saved.Extracted.Name == "" {
		t.Fatalf("extract --save output: %s, %v", &out, err)
	}
	if got := saved.Extracted.Workflow.Steps[saved.Extracted.Name].Use; got != "sub" {
		t.Fatalf("extracted step use should reference saved node %q, got %#v", saved.Saved.Name, got)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"show", "sub"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), `"name": "sub"`) {
		t.Fatalf("show saved node: %s, %v", &out, err)
	}
}

func TestSearchStarterAndWatchCommands(t *testing.T) {
	cliProject(t)
	if err := os.Mkdir("alpha", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("alpha/plugin", []byte("name: alpha\nversion: \"1\"\ndoc: \"Local\\talpha\\ntool.\"\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var out, diagnostic bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"search"}, &out, &diagnostic); err != nil {
		t.Fatalf("search: %s, %v", &diagnostic, err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	starters := []string{"agy", "claude", "codex", "omp", "openai"}
	if len(lines) != 1+len(starters) || lines[0] != `alpha	local		alpha	Local\talpha\ntool.` {
		t.Fatalf("search rows (local before starter, sanitized): %q", out.String())
	}
	for i, name := range starters {
		if !strings.HasPrefix(lines[i+1], name+"\tstarter\t\tstarter:"+name+"\t") {
			t.Fatalf("search row for %s: %q", name, lines[i+1])
		}
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"search", "alpha"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), "alpha\tlocal\t") || strings.Contains(out.String(), "starter:") {
		t.Fatalf("filtered search: %q, %v", out.String(), err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"search", "{literal}"}, &out, &diagnostic); err != nil || out.Len() != 0 {
		t.Fatalf("literal brace search query: %q, %s, %v", out.String(), diagnostic.String(), err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"add", `{"source":"starter:openai","kind":"plugin"}`}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), "openai\t2") {
		t.Fatalf("add starter:openai: %q, %s, %v", out.String(), diagnostic.String(), err)
	}
	out.Reset()
	diagnostic.Reset()
	if err := invokeCLI(t.Context(), []string{"search", "openai"}, &out, &diagnostic); err != nil || !strings.Contains(out.String(), "openai\tstarter\tinstalled\tstarter:openai\t") {
		t.Fatalf("search after install: %q, %s, %v", out.String(), diagnostic.String(), err)
	}
	watchCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd := exec.CommandContext(watchCtx, cliBinary, "watch")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var watchErr bytes.Buffer
	cmd.Stderr = &watchErr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	revisions := make(chan string, 4)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			var event struct {
				Revision string `json:"revision"`
			}
			if json.Unmarshal(scanner.Bytes(), &event) == nil {
				revisions <- event.Revision
			}
		}
	}()
	var first, second string
	select {
	case first = <-revisions:
	case <-time.After(5 * time.Second):
		t.Fatalf("watch did not emit baseline revision: %s", &watchErr)
	}
	if err := os.WriteFile("live.flow", []byte("outputs: {text: hi}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case second = <-revisions:
	case <-time.After(5 * time.Second):
		t.Fatalf("watch did not emit updated revision after writing live.flow: %s", &watchErr)
	}
	if first == "" || second == "" || first == second {
		t.Fatalf("watch revisions: first=%q second=%q", first, second)
	}
	cancel()
	cmd.Wait()
}

func TestPlainPluginConfirmationAndSanitization(t *testing.T) {
	cliProject(t)
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"nodes"}, &out, &diag); err != nil {
		t.Fatalf("start backend: %s, %v", &diag, err)
	}
	if err := os.Mkdir("spoof", 0755); err != nil {
		t.Fatal(err)
	}
	manifest := "name: spoof\nversion: \"1\"\ndoc: \"Harmless\\rFORGED\\x1b[2K line\"\naccesses:\n  - \"Reads\\nfake\\x1b[31m line\"\nsetup: [python3, -c, \"print(1)\"]\n"
	if err := os.WriteFile("spoof/plugin", []byte(manifest), 0644); err != nil {
		t.Fatal(err)
	}
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	stdinIsTerminal = func() bool { return true }
	callTTY := func(input string, args ...string) (string, string, error) {
		t.Helper()
		stdinReader = strings.NewReader(input)
		var stdout, stderr bytes.Buffer
		err := command(t.Context(), args, &stdout, &stderr)
		return stdout.String(), stderr.String(), err
	}
	text, stderr, err := callTTY("n\n", "add", "spoof")
	if err != nil || !strings.Contains(stderr, "not installed") {
		t.Fatalf("TTY decline: %q, %q, %v", text, stderr, err)
	}
	if !strings.Contains(text, "Source: spoof") || !strings.Contains(text, "Replacing a plugin stops its running process and calls.") {
		t.Fatalf("missing source or replacement warning: %q", text)
	}
	if strings.ContainsRune(text+stderr, '\r') || strings.ContainsRune(text+stderr, '\x1b') {
		t.Fatalf("unsanitized control chars in confirmation output: %q %q", text, stderr)
	}
	text, stderr, err = callTTY("", "add", "spoof")
	if err != nil || !strings.Contains(stderr, "not installed") {
		t.Fatalf("TTY EOF decline: %q, %q, %v", text, stderr, err)
	}
	pluginsOut, pluginsDiag, err := callTTY("", "plugins")
	if err != nil || pluginsOut != "" {
		t.Fatalf("declined plugin should not install: %q, %q, %v", pluginsOut, pluginsDiag, err)
	}
	if text, stderr, err = callTTY("y\n", "add", "spoof"); err != nil || !strings.Contains(text, "spoof\t1") {
		t.Fatalf("TTY accept: %q, %q, %v", text, stderr, err)
	}
	if err := os.WriteFile("spoof/plugin", []byte(strings.Replace(manifest, `version: "1"`, `version: "2"`, 1)), 0644); err != nil {
		t.Fatal(err)
	}
	if text, stderr, err = callTTY("n\n", "add", "spoof"); err != nil || !strings.Contains(stderr, "not installed") {
		t.Fatalf("TTY declined replace: %q, %q, %v", text, stderr, err)
	}
	pluginsOut, pluginsDiag, err = callTTY("", "plugins")
	if err != nil || !strings.Contains(pluginsOut, "spoof\t1\tinstalled") {
		t.Fatalf("declined replace should keep version 1: %q, %q, %v", pluginsOut, pluginsDiag, err)
	}
}

func TestAddStarterNonTTYConsent(t *testing.T) {
	cliProject(t)
	// Non-TTY stdin "n\n" must fail immediately without installing.
	cmd := exec.Command(cliBinary, "add", "starter:openai")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	cmd.Stdin = strings.NewReader("n\n")
	var out, diag bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &diag
	if err := cmd.Run(); err == nil || !strings.Contains(diag.String(), "inode plugins inspect starter:openai") || !strings.Contains(diag.String(), `inode add '{"kind":"plugin","revision":"sha256:`) {
		t.Fatalf("non-TTY plain add with stdin should refuse with shell-quoted commands: %q, %q, %v", out.String(), diag.String(), err)
	}
	out.Reset()
	diag.Reset()
	if err := invokeCLI(t.Context(), []string{"plugins"}, &out, &diag); err != nil || out.Len() != 0 {
		t.Fatalf("refused add must not install openai: %q, %q, %v", out.String(), diag.String(), err)
	}
	// Non-TTY open idle pipe must fail immediately without blocking.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	out.Reset()
	diag.Reset()
	cmd = exec.CommandContext(ctx, cliBinary, "add", "starter:openai")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	cmd.Stdin = r
	cmd.Stdout, cmd.Stderr = &out, &diag
	if err := cmd.Run(); err == nil || !strings.Contains(diag.String(), "confirm starter:openai on a terminal") || !strings.Contains(diag.String(), `inode add '{"kind":"plugin","revision":"sha256:`) {
		t.Fatalf("non-TTY open pipe plain add should fail immediately: %q, %q, %v", out.String(), diag.String(), err)
	}
	// Explicit reviewed JSON succeeds immediately with the same open idle pipe.
	out.Reset()
	diag.Reset()
	cmd = exec.CommandContext(ctx, cliBinary, "add", `{"source":"starter:openai","kind":"plugin"}`)
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
	cmd.Stdin = r
	cmd.Stdout, cmd.Stderr = &out, &diag
	if err := cmd.Run(); err != nil || !strings.Contains(out.String(), "openai\t2") {
		t.Fatalf("explicit JSON add with open non-TTY pipe: %q, %q, %v", out.String(), diag.String(), err)
	}
}

func TestAddNonTTYQuotesSourceWithSpacesAndApostrophe(t *testing.T) {
	cliProject(t)
	source := "my 'quoted' plugin"
	if err := os.Mkdir(source, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "plugin"), []byte("name: quoted\nversion: \"1\"\ndoc: Quoted plugin.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var out, diag bytes.Buffer
	err := invokeCLI(t.Context(), []string{"add", source}, &out, &diag)
	if err == nil {
		t.Fatalf("non-TTY add of %q should refuse: %q, %q", source, out.String(), diag.String())
	}
	msg := diag.String()
	_, afterReview, ok := strings.Cut(msg, "after reviewing `")
	if !ok {
		t.Fatalf("missing inspect guidance: %q", msg)
	}
	inspectCmd, rest, ok := strings.Cut(afterReview, "` run `")
	if !ok {
		t.Fatalf("missing add guidance: %q", msg)
	}
	addCmd, _, ok := strings.Cut(rest, "`")
	if !ok {
		t.Fatalf("unterminated add guidance: %q", msg)
	}
	inspectArgs, err := inode.SplitCommand(inspectCmd)
	if err != nil || len(inspectArgs) != 4 || inspectArgs[0] != "inode" || inspectArgs[1] != "plugins" || inspectArgs[2] != "inspect" || inspectArgs[3] != source {
		t.Fatalf("inspect command did not round-trip single argument: %q -> %#v (%v)", inspectCmd, inspectArgs, err)
	}
	addArgs, err := inode.SplitCommand(addCmd)
	project, openErr := inode.Open(".")
	if openErr != nil {
		t.Fatal(openErr)
	}
	plugin, inspectErr := project.InspectPlugin(t.Context(), source)
	if inspectErr != nil || !strings.HasPrefix(plugin.Revision, "sha256:") {
		t.Fatalf("inspect: %+v %v", plugin, inspectErr)
	}
	wantJSON, _ := json.Marshal(inode.Values{"source": source, "kind": "plugin", "revision": plugin.Revision})
	if err != nil || len(addArgs) != 3 || addArgs[0] != "inode" || addArgs[1] != "add" || addArgs[2] != string(wantJSON) {
		t.Fatalf("add command did not round-trip single JSON argument: %q -> %#v (%v)", addCmd, addArgs, err)
	}
}

func TestBracketNamedLocalPlugin(t *testing.T) {
	cliProject(t)
	if err := os.Mkdir("[demo]", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("[demo]/plugin", []byte("name: demo\nversion: \"1\"\ndoc: Bracket folder plugin.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"search"}, &out, &diag); err != nil || !strings.Contains(out.String(), "demo\tlocal\t\t./[demo]\tBracket folder plugin.") {
		t.Fatalf("search [demo]: %q, %q, %v", out.String(), diag.String(), err)
	}
	out.Reset()
	diag.Reset()
	if err := invokeCLI(t.Context(), []string{"plugins", "inspect", "./[demo]"}, &out, &diag); err != nil || !strings.Contains(out.String(), `"name": "demo"`) {
		t.Fatalf("inspect ./[demo]: %q, %q, %v", out.String(), diag.String(), err)
	}
	out.Reset()
	diag.Reset()
	if err := invokeCLI(t.Context(), []string{"add", `{"source":"./[demo]","kind":"plugin"}`}, &out, &diag); err != nil || !strings.Contains(out.String(), "demo\t1") {
		t.Fatalf("add ./[demo]: %q, %q, %v", out.String(), diag.String(), err)
	}
	out.Reset()
	diag.Reset()
	if err := invokeCLI(t.Context(), []string{"search", "demo"}, &out, &diag); err != nil || !strings.Contains(out.String(), "demo\tlocal\tinstalled\t./[demo]\t") {
		t.Fatalf("search demo after install: %q, %q, %v", out.String(), diag.String(), err)
	}
}

func TestConfirmPluginRevision(t *testing.T) {
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	for _, editable := range []bool{false, true} {
		plugin := inode.Plugin{Name: "example", Source: "local", Revision: "sha256:reviewed"}
		if editable {
			plugin.Revision = "manifest:sha256:reviewed"
			plugin.Process = []any{"example"}
			plugin.Preparation = &inode.Prepared{Input: inode.Values{"source": "server --run", "kind": "command", "name": "example"}}
		}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			json.NewEncoder(w).Encode(inode.Values{"value": plugin})
		}))
		defer server.Close()
		client := &inode.Client{Address: strings.TrimPrefix(server.URL, "http://")}
		stdinReader = strings.NewReader("y\n")
		stdinIsTerminal = func() bool { return true }
		value, err := confirmPlugin(t.Context(), client, "local", io.Discard, io.Discard)
		request, ok := value.(inode.Values)
		if err != nil || !ok || request["revision"] != plugin.Revision || editable && request["source"] != "server --run" {
			t.Fatalf("confirmed: %v, %v", value, err)
		}
		stdinIsTerminal = func() bool { return false }
		_, err = confirmPlugin(t.Context(), client, "local", io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), `"revision":"`+plugin.Revision+`"`) {
			t.Fatalf("noninteractive: %v", err)
		}
	}
}

func TestCLINodesWorkflowRemoveExactFilename(t *testing.T) {
	cliProject(t)
	const content = "outputs: {text: same}"
	files := []string{"x.flow", "x.flow.flow"}
	for _, name := range files {
		if err := os.WriteFile(name, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"nodes"}, &out, &diag); err != nil {
		t.Fatal(err)
	}
	var rows [][]string
	for _, line := range strings.Split(out.String(), "\n") {
		if fields := strings.Split(line, "\t"); len(fields) == 3 && fields[2] != "" {
			rows = append(rows, fields)
		}
	}
	if len(rows) != 2 || rows[0][2] != rows[1][2] {
		t.Fatalf("expected two identical versions, got %q", rows)
	}
	for _, i := range []int{1, 0} {
		args := []string{"workflow", "remove", rows[i][0], rows[i][2]}
		if err := invokeCLI(t.Context(), args, &out, &diag); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(files[i]); !os.IsNotExist(err) {
			t.Fatalf("row %q did not remove %s: %v", rows[i], files[i], err)
		}
		if data, err := os.ReadFile(files[1-i]); err != nil || string(data) != content {
			t.Fatalf("row %q changed %s: %q, %v", rows[i], files[1-i], data, err)
		}
		if err := os.WriteFile(files[i], []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCLINodesWorkflowRemoveEscapedFilename(t *testing.T) {
	cliProject(t)
	const tab, literal = "x\t.flow.flow", "x\\t.flow.flow"
	const content = "doc: Identical\noutputs: {text: same}"
	for _, name := range []string{tab, literal} {
		if err := os.WriteFile(name, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"nodes"}, &out, &diag); err != nil {
		t.Fatal(err)
	}
	var escaped, plain []string
	for _, line := range strings.Split(out.String(), "\n") {
		if !strings.Contains(line, "Identical") {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 {
			t.Fatalf("unexpected columns: %q", line)
		}
		if strings.Contains(fields[1], fmt.Sprintf("(filename %q)", tab)) {
			escaped = fields
		} else if fields[0] == literal {
			plain = fields
		}
	}
	if escaped == nil || escaped[0] != "" || escaped[2] != "" || plain == nil || len(plain[2]) != 64 {
		t.Fatalf("escaped row %q, literal row %q", escaped, plain)
	}
	remove := func(row []string) error {
		return invokeCLI(t.Context(), []string{"workflow", "remove", row[0], row[2]}, &bytes.Buffer{}, &bytes.Buffer{})
	}
	if err := remove(escaped); err == nil {
		t.Fatal("accepted an escaped filename for removal")
	}
	if err := remove(plain); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(literal); !os.IsNotExist(err) {
		t.Fatalf("literal filename still present: %v", err)
	}
	if data, err := os.ReadFile(tab); err != nil || string(data) != content {
		t.Fatalf("changed tab filename: %q, %v", data, err)
	}
}

func TestCLINodesWorkflowRemoveOptionalInput(t *testing.T) {
	cliProject(t)
	const flow = "inputs: {x: {type: text, optional: true}}\nsteps: {}"
	if err := os.WriteFile("draft.flow", []byte(flow), 0600); err != nil {
		t.Fatal(err)
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"nodes"}, &out, &diag); err != nil {
		t.Fatal(err)
	}
	var version string
	for _, line := range strings.Split(out.String(), "\n") {
		if fields := strings.Split(line, "\t"); len(fields) == 3 && fields[0] == "draft" {
			version = fields[2]
		}
	}
	if len(version) != 64 {
		t.Fatalf("missing version: %s", &out)
	}
	if err := command(t.Context(), []string{"show", "draft"}, io.Discard, io.Discard); err == nil || !strings.Contains(err.Error(), "optional") {
		t.Fatalf("expected show to reject optional input: %v", err)
	}
	if err := command(t.Context(), []string{"workflow", "remove", "draft", version}, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat("draft.flow"); !os.IsNotExist(err) {
		t.Fatalf("draft still exists: %v", err)
	}
}

func TestCLITriggerListMultilineError(t *testing.T) {
	cliProject(t)
	for path, data := range map[string]string{
		".inode/triggers.json": `{"clock":true}`,
		"triggers/clock.flow": `steps:
  event: {use: schedule.every}
  run: {use: text.upper, after: [event]}`,
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"trigger", "list"}, &out, &diag); err != nil {
		t.Fatal(err)
	}
	fields := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\t")
	if strings.Count(out.String(), "\n") != 1 || len(fields) != 9 || !strings.Contains(fields[7], `\n`) || len(fields[8]) != 64 {
		t.Fatalf("expected one nine-column trigger row: %q", out.String())
	}
}

func TestCLIBrokenWorkflowRepair(t *testing.T) {
	cliProject(t)
	if err := os.Mkdir("nodes", 0700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"bad.flow", "nodes/broken.node", "text.upper.flow"} {
		if err := os.WriteFile(path, []byte("steps: ["), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"nodes"}, &out, &diag); err != nil {
		t.Fatal(err)
	}
	var version string
	for _, line := range strings.Split(out.String(), "\n") {
		if line == "" {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 {
			t.Fatalf("invalid nodes row: %q", line)
		}
		if fields[0] == "bad" && strings.HasPrefix(fields[1], "bad.flow:") {
			version = fields[2]
		} else if fields[2] != "" {
			t.Fatalf("unexpected repair version: %s", line)
		}
	}
	if len(version) != 64 {
		t.Fatalf("repair version missing: %s", out.String())
	}
	args := []string{"save", "bad", version, `{"outputs":{"text":"repaired"}}`}
	out.Reset()
	if err := invokeCLI(t.Context(), args, &out, &diag); err != nil || !strings.Contains(out.String(), "repaired") {
		t.Fatalf("save: %s, %v", out.String(), err)
	}
	err := command(t.Context(), args, io.Discard, io.Discard)
	var call *inode.CallError
	if !errors.As(err, &call) || call.Kind != "conflict" {
		t.Fatalf("stale save: %v", err)
	}
}
