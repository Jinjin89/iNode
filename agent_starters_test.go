package inode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

var agentVendors = []string{"claude", "codex", "agy", "omp"}
var ompSessionID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

const (
	agentFocus      = "bugs, risky edge cases, and unclear code"
	agentSessionID  = "11111111-1111-4111-8111-111111111111"
	agentConfigVars = "ANTHROPIC_BASE_URL CODEX_HOME HTTPS_PROXY OMP_PROFILE PI_CODING_AGENT_DIR"
)

func TestAgentStarterFiles(t *testing.T) {
	want := []string{
		"examples/openai/plugin", "examples/openai/summarize_page.flow",
		"examples/openai/nodes/ask.node", "examples/openai/nodes/chat.node", "examples/openai/nodes/chat.py",
	}
	for _, vendor := range agentVendors {
		for _, file := range []string{"plugin", "review_folder.flow", "nodes/agent.py", "nodes/agent_common.py", "nodes/ask.node", "nodes/edit.node", "nodes/extract.node"} {
			want = append(want, "examples/"+vendor+"/"+file)
		}
	}
	slices.Sort(want)
	var got []string
	err := fs.WalkDir(starterFS, ".", func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			got = append(got, path)
		}
		return err
	})
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("embedded starter files: got %v, %v, want %v", got, err, want)
	}
}

func TestAgentStarterCommon(t *testing.T) {
	var common []byte
	for _, vendor := range agentVendors {
		path := filepath.Join("examples", vendor, "nodes", "agent_common.py")
		data, err := os.ReadFile(path)
		if err != nil || len(data) == 0 {
			t.Fatalf("read %s: %v", path, err)
		}
		if common != nil && !bytes.Equal(data, common) {
			t.Fatalf("%s differs from the other starters", path)
		}
		common = data
	}
}

func TestAgentStarterLifecycle(t *testing.T) {
	p := fileProject(t, nil)
	b := &backend{dir: p.dir}
	checkSearch := func(installed bool) {
		t.Helper()
		for query, vendors := range map[string][]string{"agent": agentVendors, "pi": {"omp"}, "omp": {"omp"}} {
			entries, err := b.search(query)
			if err != nil {
				t.Fatal(err)
			}
			for _, vendor := range vendors {
				if !slices.ContainsFunc(entries, func(e PluginEntry) bool {
					return e.Name == vendor && e.Origin == "starter" && e.Source == "starter:"+vendor && e.Installed == installed
				}) {
					t.Fatalf("search %s: expected %s installed=%v, got %+v", query, vendor, installed, entries)
				}
			}
		}
	}
	checkSearch(false)
	for _, vendor := range agentVendors {
		source := "starter:" + vendor
		info, err := p.InspectPlugin(t.Context(), source)
		if err != nil || info.Name != vendor || info.Source != source || info.Version != "1" ||
			len(info.Accesses) == 0 || info.Setup != nil || info.Process != nil || info.Preparation != nil || info.Error != "" {
			t.Fatalf("inspect %s: %+v, %v", source, info, err)
		}
		if err := p.Add(t.Context(), source, io.Discard); err != nil {
			t.Fatalf("add %s: %v", source, err)
		}
	}
	checkSearch(true)

	text, optional := Port{Type: textType}, Port{Type: textType, Optional: true}
	object := Port{Type: typ("object")}
	ports := map[string]struct{ in, out Ports }{
		"ask": {
			Ports{"prompt": text, "dir": optional, "model": optional, "effort": optional},
			Ports{"text": text},
		},
		"extract": {
			Ports{"prompt": text, "schema": object, "dir": optional, "model": optional, "effort": optional},
			Ports{"data": object},
		},
		"edit": {
			Ports{"prompt": text, "dir": text, "session": optional, "model": optional, "effort": optional},
			Ports{"text": text, "dir": text, "session": text},
		},
		"review_folder": {
			Ports{"dir": text, "focus": {Type: textType, Default: agentFocus}},
			Ports{"summary": {Type: anyType}, "findings": {Type: anyType}},
		},
	}
	for _, vendor := range agentVendors {
		var found []string
		for _, n := range p.Nodes() {
			short, ok := strings.CutPrefix(n.Name, vendor+".")
			if !ok {
				continue
			}
			found = append(found, short)
			node, err := p.Describe(n.Name)
			if err != nil || node.Doc == "" || node.NoOutsideEffect || (node.Workflow != nil) != (short == "review_folder") {
				t.Fatalf("describe %s: %+v, %v", n.Name, node, err)
			}
			want := ports[short]
			if !reflect.DeepEqual(node.Inputs, want.in) || !reflect.DeepEqual(node.Outputs, want.out) {
				t.Fatalf("%s ports: got %+v -> %+v, want %+v -> %+v", n.Name, node.Inputs, node.Outputs, want.in, want.out)
			}
		}
		if !slices.Equal(found, keys(ports)) {
			t.Fatalf("%s nodes: got %v, want %v", vendor, found, keys(ports))
		}
		if err := p.Remove(vendor); err != nil {
			t.Fatal(err)
		}
		for _, n := range p.Nodes() {
			if strings.HasPrefix(n.Name, vendor+".") {
				t.Fatalf("%s still registered after removal", n.Name)
			}
		}
	}
	checkSearch(false)
}

// Read settings and schemas while the adapter's private scratch folder exists.
// The trace is created before parsing so even a malformed invocation is visible.
const fakeAgentCLI = `#!/usr/bin/env python3
import json, os, subprocess, sys
from pathlib import Path

env = os.environ
vendor = Path(sys.argv[0]).name
args = sys.argv[1:]
mode = env["TEST_AGENT_MODE"]
trace = Path(env["TEST_AGENT_TRACE"])
trace.touch()
stdin = sys.stdin.buffer.read().decode("utf-8")
if mode == "swap":
    target = Path(env["TEST_AGENT_TARGET"])
    target.rename(target.with_name("original"))
    target.symlink_to(target.with_name("other"))
record = dict(vendor=vendor, argv=args, stdin=stdin, cwd=os.getcwd(), files=os.listdir(), path=env["PATH"],
              env={k: env[k] for k in env["TEST_AGENT_VARS"].split() if k in env})
def option(flag):
    return args[args.index(flag) + 1]

if "--settings" in args:
    record["settings"] = json.loads(Path(option("--settings")).read_text())
if "--output-schema" in args:
    record["schema"] = json.loads(Path(option("--output-schema")).read_text())
if "--json-schema" in args:
    schema = option("--json-schema")
    record["schema"] = json.loads(Path(schema).read_text() if vendor == "agy" else schema)
if vendor == "omp":
    flags = ("--mode", "--session-id", "--resume", "--output-schema", "--output-schema-mode",
             "--tools", "--approval-mode", "--model", "--thinking", "--config", "--trusted-extension")
    opts = {flag: option(flag) for flag in flags if flag in args}
    if "--config" in opts:
        record["settings"] = json.loads(Path(opts["--config"]).read_text())
    if "--trusted-extension" in opts:
        record["guard"] = Path(opts["--trusted-extension"]).read_text()
    if opts["--mode"] == "text" and ("--output-schema" not in opts or opts.get("--output-schema-mode") != "strict"):
        sys.exit("missing strict output schema")
with trace.open("a") as out:
    print(json.dumps(record), file=out)

if mode in ("wait", "stdout", "stderr"):
    child = subprocess.Popen(["sleep", "60"])
    tmp = trace.with_suffix(".tmp")
    tmp.write_text(str(child.pid))
    tmp.replace(trace.with_suffix(".pid"))
    if mode != "wait":
        stream = sys.stdout if mode == "stdout" else sys.stderr
        for _ in range(129):
            stream.buffer.write(b"x" * 65536)
        stream.flush()
    sys.exit(child.wait())
if mode == "login":
    print("not logged in: private-stdout-marker")
    detail = dict(message="private-stderr-marker Authorization: Basic dXNlcjpwYXNz",
                  token="secret123", proxy=env["HTTPS_PROXY"], secret=env["TEST_SECRET_MARKER"])
    sys.exit(json.dumps(detail, separators=(",", ":")))
if mode == "raw":
    print(env["TEST_AGENT_TEXT"])
    sys.exit(0)
if env["TEST_AGENT_STDERR"]:
    print(env["TEST_AGENT_STDERR"], file=sys.stderr)
if mode == "cli-error":
    sys.exit(1)
if mode == "malformed":
    print("{bad json")
if mode == "warning":
    print("WARNING: harmless message")

prompt = json.loads(stdin)["message"]["content"] if vendor == "agy" else stdin
text = "answer " + prompt if mode == "echo" else env["TEST_AGENT_TEXT"]
if mode == "map":
    text = json.dumps({"prompt": prompt})
failed = mode in ("ERROR", "exit-error", "WAITING", "aborted")
if failed:
    text += ' private-stdout-marker {"token":"secret123"} Authorization: Basic dXNlcjpwYXNz'
id_key = {"claude": "session_id", "codex": "thread_id", "agy": "conversation_id", "omp": "id"}[vendor]
session = {id_key: env["TEST_AGENT_ID"]} if env["TEST_AGENT_ID"] else {}
structured = {}
if mode == "structured" and vendor in ("claude", "agy"):
    structured = {"structured_output": json.loads(text)}
    text = "see structured output"

if vendor == "claude":
    print(json.dumps(dict(type="result", subtype="success", is_error=failed,
                          result=text, **session, **structured)))
elif vendor == "codex":
    print(json.dumps(dict(type="thread.started", **session)))
    print(json.dumps(dict(type="turn.started")))
    if mode == "reconnect":
        print(json.dumps(dict(type="error", message="Reconnecting... 1/5")))
    if mode != "no-file":
        Path(option("-o")).write_text(text, encoding="utf-8")
    if mode == "unfinished":
        sys.exit(0)
    if failed:
        print(json.dumps(dict(type="turn.failed", error={"message": text})))
    else:
        print(json.dumps(dict(type="item.completed", item=dict(type="agent_message", text=text))))
        print(json.dumps(dict(type="turn.completed")))
elif vendor == "agy":
    status = "WAITING" if mode == "WAITING" else "ERROR" if failed else "SUCCESS"
    print(json.dumps(dict(event="result", result=dict(status=status, response=text, **session, **structured))))
elif vendor == "omp":
    if opts["--mode"] == "text":
        if text:
            print(text)
        sys.exit(4 if mode == "schema-violation" else 0)
    if opts["--mode"] != "json":
        sys.exit("unexpected output mode")
    if mode == "cost-cap":
        sys.exit(3)
    if mode != "override-id":
        session["id"] = opts.get("--session-id") or opts.get("--resume") or session["id"]
    print(json.dumps(dict(type="session", **session)))
    if mode == "tool-error":
        result = dict(content=[dict(type="text", text=text)])
        print(json.dumps(dict(type="tool_execution_end", toolName="write", isError=True, result=result)))
        text = "done"
    reason = "aborted" if mode == "aborted" else "error" if failed else "stop"
    message = dict(role="assistant", stopReason=reason, content=[dict(type="text", text="partial" if failed else text)])
    if failed:
        message["errorMessage"] = text
    if mode == "unfinished":
        print(json.dumps(dict(type="message_end", message=message)))
    else:
        print(json.dumps(dict(type="agent_end", messages=[message])))
if mode == "exit-error":
    sys.exit(1)
`

type agentTrace struct {
	Vendor, Cwd, Stdin, Path, Guard string
	Argv, Files                     []string
	Env                             map[string]string
	Settings, Schema                Values
}

// Keep real agents off PATH, even for the missing-binary case.
func fakeAgentPath(t *testing.T) string {
	t.Helper()
	bin, tools := t.TempDir(), t.TempDir()
	for _, name := range []string{"python3", "sleep"} {
		path, err := exec.LookPath(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, filepath.Join(tools, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, vendor := range agentVendors {
		if err := os.WriteFile(filepath.Join(bin, vendor), []byte(fakeAgentCLI), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+tools)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("TEST_AGENT_MODE", "echo")
	t.Setenv("TEST_AGENT_TEXT", "")
	t.Setenv("TEST_AGENT_STDERR", "")
	t.Setenv("TEST_AGENT_ID", agentSessionID)
	t.Setenv("TEST_SECRET_MARKER", "supersecret")
	markers := "INODE_PROJECT_DIR CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_SSE_PORT CODEX_THREAD_ID CODEX_CI " +
		"AGY_CONVERSATION_ID ANTIGRAVITY_CONVERSATION_ID PI_SESSION_FILE PI_TOOL_CALL_ID PI_SESSION_ID OMP_BASH_SESSION " +
		"PI_TOOL_BRIDGE_URL PI_TOOL_BRIDGE_TOKEN PI_TOOL_BRIDGE_SESSION PI_ARTIFACTS_DIR PI_EVAL_LOCAL_ROOTS " +
		"PI_TOUCH_SOCK PI_TOUCH_ID PI_TOUCH_SYNC"
	for _, key := range strings.Fields(markers) {
		t.Setenv(key, "stale")
	}
	t.Setenv("TEST_AGENT_VARS", markers+" PWD "+agentConfigVars)
	t.Setenv("ANTHROPIC_BASE_URL", "https://provider.invalid")
	t.Setenv("CODEX_HOME", filepath.Join(tools, "codex-home"))
	t.Setenv("OMP_PROFILE", "test-profile")
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(tools, "pi-home"))
	t.Setenv("HTTPS_PROXY", "https://proxy.invalid")
	return tools
}

func newAgentTrace(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "trace")
	t.Setenv("TEST_AGENT_TRACE", path)
	return path
}

func readAgentTrace(t *testing.T, path, vendor string, count int) []agentTrace {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Split(bytes.TrimSpace(data), []byte("\n"))
	if len(lines) != count {
		t.Fatalf("expected %d %s calls, got %d", count, vendor, len(lines))
	}
	calls := make([]agentTrace, count)
	for i, line := range lines {
		if err := json.Unmarshal(line, &calls[i]); err != nil || calls[i].Vendor != vendor {
			t.Fatalf("%s trace: %s, %v", vendor, line, err)
		}
	}
	return calls
}

// Return the session ID the adapter should wrap for an edit.
func (a agentTrace) checkCommand(t *testing.T, mode string, in Values) string {
	t.Helper()
	dir, _ := in["dir"].(string)
	session, _ := in["session"].(string)
	model, _ := in["model"].(string)
	effort, _ := in["effort"].(string)
	model, effort = strings.TrimSpace(model), strings.TrimSpace(effort)
	edit := mode == "edit"
	extract := mode == "extract" || mode == "review_folder"
	if (a.Schema != nil) != extract {
		t.Fatalf("%s: unexpected schema %v", mode, a.Schema)
	}

	// Check the full argument list so unexpected permissions and prompts on argv cannot slip in.
	value := func(flag string) string {
		t.Helper()
		i := slices.Index(a.Argv, flag)
		if i < 0 || i+1 >= len(a.Argv) {
			t.Fatalf("missing %s value in %q", flag, a.Argv)
		}
		return a.Argv[i+1]
	}
	modelFlag, effortFlag := "--model", "--effort"
	id := agentSessionID
	var want []string
	switch a.Vendor {
	case "claude":
		want = []string{"-p", "--output-format", "json", "--permission-prompts", "none", "--disable-slash-commands",
			"--no-chrome", "--strict-mcp-config", "--safe-mode", "--disallowedTools", "mcp__*"}
		if edit {
			want = append(want, "--permission-mode", "acceptEdits", "--tools", "Read,Glob,Grep,Edit,Write")
			if session != "" {
				want = append(want, "--resume", agentSessionID)
			}
		} else {
			tools := ""
			if dir != "" {
				tools = "Read,Glob,Grep"
			}
			want = append(want, "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", tools)
		}
		if extract {
			want = append(want, "--json-schema", value("--json-schema"))
		}
	case "codex":
		modelFlag, effortFlag = "-m", "-c"
		if effort != "" {
			effort = "model_reasoning_effort=" + strconv.Quote(effort)
		}
		sandbox := "read-only"
		want = []string{"--no-daemon", "-a", "never", "exec", "--disable", "hooks"}
		if session == "" {
			want = append(want, "--no-subagents")
		}
		if edit {
			sandbox = "workspace-write"
			want = append(want, "-c", "sandbox_workspace_write.writable_roots=[]",
				"-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
				"-c", "sandbox_workspace_write.exclude_slash_tmp=true")
		} else if dir == "" {
			want = append(want, "--disable", "shell_tool", "--disable", "view_image")
		}
		want = append(want, "-C", ".", "-s", sandbox)
		if session != "" {
			want = append(want, "resume")
		}
		want = append(want, "--json", "-o", value("-o"), "--skip-git-repo-check")
		if !edit {
			want = append(want, "--ephemeral")
		}
		if extract {
			want = append(want, "--output-schema", value("--output-schema"))
		}
	case "agy":
		permission := "request-review"
		deny := []any{}
		if dir == "" {
			permission = "strict"
			deny = append(deny, "read_file(*)")
		}
		if !edit {
			deny = append(deny, "write_file(*)")
		}
		deny = append(deny, "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)")
		settings := Values{"allowNonWorkspaceAccess": false, "toolPermission": permission, "permissions": Values{"deny": deny}}
		if !edit {
			settings["agentMode"] = ""
		}
		if !reflect.DeepEqual(a.Settings, settings) {
			t.Fatalf("agy settings: got %v, want %v", a.Settings, settings)
		}
		want = []string{"--no-server", "--sandbox", "--disable-slash-commands", "--input-format", "stream-json",
			"--output-format", "stream-json", "--settings", value("--settings")}
		if edit {
			want = append(want, "--mode", "accept-edits")
		}
		if extract {
			want = append(want, "--json-schema", value("--json-schema"))
		}
		if session != "" {
			want = append(want, "--conversation", agentSessionID)
		}
	case "omp":
		effortFlag = "--thinking"
		want = []string{"-p"}
		if !edit {
			want = append(want, "--no-tools")
		}
		want = append(want, "--no-extensions", "--no-skills", "--no-rules",
			"--no-context-files", "--no-lsp", "--no-pty", "--no-title")
		if edit {
			config := value("--config")
			settings := Values{"edit": Values{"mode": "replace"},
				"mcp": Values{"enableProjectConfig": false, "allowedServers": []any{"__inode_none__"}}}
			if !reflect.DeepEqual(a.Settings, settings) {
				t.Fatalf("omp config: got %v, want %v", a.Settings, settings)
			}
			if a.Guard == "" || !filepath.IsAbs(config) || filepath.Dir(config) == a.Cwd {
				t.Fatalf("expected an edit guard and separate scratch config, got %q", a.Argv)
			}
			want = append(want, "--only-mcp", "__inode_none__", "--config", config,
				"--mode", "json", "--approval-mode", "write", "--tools", "read,grep,glob,edit,write",
				"--trusted-extension", filepath.Join(filepath.Dir(config), "guard.js"))
			if session == "" {
				id = value("--session-id")
				if !ompSessionID.MatchString(id) {
					t.Fatalf("expected a fresh lowercase UUID, got %q", id)
				}
				want = append(want, "--session-id", id)
			} else {
				id = session[strings.LastIndexByte(session, ':')+1:]
				want = append(want, "--resume", id)
			}
		} else {
			format := "json"
			if extract {
				format = "text"
			}
			want = append(want, "--mode", format, "--no-session", "--approval-mode", "always-ask")
			if dir != "" {
				want = append(want, "--tools", "read,grep,glob")
			}
			if extract {
				want = append(want, "--output-schema", value("--output-schema"), "--output-schema-mode", "strict")
			}
		}
	}
	if model != "" {
		want = append(want, modelFlag, model)
	}
	if effort != "" {
		want = append(want, effortFlag, effort)
	}
	if a.Vendor == "codex" {
		if session != "" {
			want = append(want, agentSessionID)
		}
		want = append(want, "-")
	}
	if !slices.Equal(a.Argv, want) {
		t.Fatalf("%s argv: got %q, want %q", mode, a.Argv, want)
	}
	return id
}

func agentRun(t *testing.T, p *Project, name string, in, want Values) (agentTrace, Values) {
	t.Helper()
	trace := newAgentTrace(t)
	run, err := p.Start(t.Context(), name, in)
	if err != nil || run.State != "done" {
		t.Fatalf("%s: got %+v, %v, want %v", name, run, err, want)
	}
	vendor, mode, _ := strings.Cut(name, ".")
	a := readAgentTrace(t, trace, vendor, 1)[0]
	id := a.checkCommand(t, mode, in)
	if mode == "edit" {
		hash := sha256.Sum256([]byte(a.Cwd))
		want["session"] = fmt.Sprintf("inode-session:v1:%s:%x:%s", vendor, hash[:8], id)
	}
	if !reflect.DeepEqual(run.Outputs, want) {
		t.Fatalf("%s outputs: got %v, want %v", name, run.Outputs, want)
	}
	wantEnv := map[string]string{"PWD": a.Cwd}
	for _, key := range strings.Fields(agentConfigVars) {
		wantEnv[key] = os.Getenv(key)
	}
	if !reflect.DeepEqual(a.Env, wantEnv) {
		t.Fatalf("%s child env: got %v, want %v", name, a.Env, wantEnv)
	}
	if dir, _ := in["dir"].(string); dir == "" {
		rel, err := filepath.Rel(p.dir, a.Cwd)
		if err != nil || !filepath.IsAbs(a.Cwd) || filepath.IsLocal(rel) || len(a.Files) != 0 {
			t.Fatalf("%s needs an empty cwd outside %s, got %q containing %v", name, p.dir, a.Cwd, a.Files)
		}
		if _, err := os.Stat(a.Cwd); !os.IsNotExist(err) {
			t.Fatalf("temporary cwd %q not cleaned up: %v", a.Cwd, err)
		}
	} else {
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(p.dir, dir)
		}
		canonical, err := filepath.EvalSymlinks(dir)
		if err != nil || a.Cwd != canonical {
			t.Fatalf("%s cwd: got %q, want %q, %v", name, a.Cwd, canonical, err)
		}
	}
	prompt := a.Stdin
	if vendor == "agy" {
		var event struct {
			Event   string
			Message struct{ Content string }
		}
		if err := json.Unmarshal([]byte(a.Stdin), &event); err != nil || event.Event != "user" || !strings.HasSuffix(a.Stdin, "\n") {
			t.Fatalf("agy stdin: %q, %v", a.Stdin, err)
		}
		prompt = event.Message.Content
	}
	if mode == "review_folder" {
		if !strings.Contains(prompt, agentFocus) {
			t.Fatalf("missing review focus in %q", prompt)
		}
	} else if prompt != in["prompt"] {
		t.Fatalf("%s stdin: got %q, want %q", name, prompt, in["prompt"])
	}
	return a, run.Outputs
}

func agentFailure(t *testing.T, p *Project, name string, in Values, reason string, launched bool, forbidden ...string) string {
	t.Helper()
	trace := newAgentTrace(t)
	run, err := p.Start(t.Context(), name, in)
	checkAgentFailure(t, p, name, run, err, reason, forbidden...)
	if _, err := os.Stat(trace); launched && err != nil || !launched && !os.IsNotExist(err) {
		t.Fatalf("%s %v: expected CLI launch=%v, stat trace: %v", name, in, launched, err)
	}
	return trace
}

func checkAgentFailure(t *testing.T, p *Project, name string, run *Record, runErr error, reason string, forbidden ...string) {
	t.Helper()
	if runErr == nil || run == nil || run.State != "failed" || len(run.Outputs) != 0 {
		t.Fatalf("%s: expected failure containing %q, got %v", name, reason, runErr)
	}
	saved, err := p.ShowRun(run.ID)
	if err != nil || saved.State != "failed" {
		t.Fatalf("%s: cannot read failed run %s: %v", name, run.ID, err)
	}
	data, err := json.Marshal(saved)
	if err != nil {
		t.Fatal(err)
	}
	// Check the entire persisted record, including fields other than Error.
	forbidden = append(forbidden, "Traceback", "supersecret", "alice:", "s3cr3t", "private-stdout-marker",
		"private-stderr-marker", "secret123", "dXNlcjpwYXNz", "field x must be number", "mock/missing", "bogus")
	for _, text := range []string{runErr.Error(), run.Error, string(data)} {
		for _, fragment := range forbidden {
			if strings.Contains(text, fragment) {
				t.Fatalf("%s: unexpected content in failure or run history", name)
			}
		}
	}
	for _, msg := range []string{runErr.Error(), run.Error, saved.Error} {
		if len(msg) > 1024 {
			t.Fatalf("%s: oversized diagnostic (%d bytes)", name, len(msg))
		}
		if !strings.Contains(msg, reason) {
			t.Fatalf("%s: expected %q in %q", name, reason, msg)
		}
	}
}

func TestAgentStarterCLI(t *testing.T) {
	tools := fakeAgentPath(t)
	files := map[string]string{
		"source folder/readme":  "unchanged",
		"nested/.inode/private": "private",
		"sample.flow":           "steps: {m: {use: map, in: {over: [a, b], do: claude.ask}}}",
	}
	for _, vendor := range agentVendors {
		files["collect_"+vendor+".flow"] = fmt.Sprintf(agentMapFlow, vendor)
		files["repeat_"+vendor+".flow"] = fmt.Sprintf(agentRepeatFlow, vendor)
	}
	p := fileProject(t, files)
	if err := os.Symlink("source folder", filepath.Join(p.dir, "workspace")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".inode", filepath.Join(p.dir, "private")); err != nil {
		t.Fatal(err)
	}
	for _, vendor := range agentVendors {
		if err := p.Add(t.Context(), "starter:"+vendor, io.Discard); err != nil {
			t.Fatal(err)
		}
	}
	mapFits := fitsAt(t, p, "sample", "steps.m.in.do")
	retryFits := fitsAt(t, p, "retry", "do")
	for i, vendor := range agentVendors {
		ask := vendor + ".ask"
		t.Run(vendor+"/ask", func(t *testing.T) {
			t.Setenv("TEST_AGENT_MODE", "reply")
			first, _ := agentRun(t, p, ask, Values{"prompt": "--help /quit"}, Values{"text": ""})
			second, _ := agentRun(t, p, ask, Values{"prompt": "/quit\n  keep this verbatim  \n", "dir": "", "model": "", "effort": ""}, Values{"text": ""})
			if first.Cwd == second.Cwd {
				t.Fatalf("reused temporary folder %q", first.Cwd)
			}
			t.Setenv("TEST_AGENT_TEXT", "done")
			prompt := "@file"
			if vendor == "omp" {
				prompt = "--help /quit user@example.com"
			}
			agentRun(t, p, ask, Values{"prompt": prompt, "model": "  "}, Values{"text": "done"})
			agentRun(t, p, ask, Values{"prompt": "ask", "model": " model-1 ", "effort": " high "}, Values{"text": "done"})
			agentRun(t, p, ask, Values{"prompt": "read", "dir": "workspace", "model": "model one", "effort": "high"}, Values{"text": "done"})
			agentFailure(t, p, ask, Values{"prompt": "read", "dir": "missing"}, "existing directory", false)
			if _, err := os.Stat(filepath.Join(p.dir, "missing")); !os.IsNotExist(err) {
				t.Fatalf("ask created missing directory: %v", err)
			}
		})
		t.Run(vendor+"/extract", func(t *testing.T) {
			testAgentExtract(t, p, vendor)
		})
		t.Run(vendor+"/edit", func(t *testing.T) {
			other := agentVendors[(i+1)%len(agentVendors)]
			testAgentEdit(t, p, vendor, other)
		})
		t.Run(vendor+"/dir-swap", func(t *testing.T) {
			testAgentDirSwap(t, p, vendor)
		})
		t.Run(vendor+"/validation", func(t *testing.T) {
			for _, bad := range []struct{ key, value string }{
				{"prompt", "  \t"}, {"model", "-bad"}, {"model", " -bad"}, {"model", "a\x00b"}, {"effort", "low\nhigh"},
			} {
				in := Values{"prompt": "hi"}
				in[bad.key] = bad.value
				agentFailure(t, p, ask, in, bad.key, false)
			}
			home := os.Getenv("HOME")
			for _, dir := range []string{
				".", "workspace/..", "workspace/../other", "..", "~/sub/../other", "../" + filepath.Base(p.dir),
				p.dir, filepath.Dir(p.dir), p.dir + "/workspace/../other", p.dir + "/workspace/..",
				"/", home, "~", ".inode", ".inode/secrets", "private/secrets", "nested",
				"~otheruser", " ", "a\x00b", "", "workspace/readme",
			} {
				agentFailure(t, p, vendor+".edit", Values{"prompt": "hi", "dir": dir}, "dir", false)
			}
			for _, base := range []string{home, p.dir} {
				if _, err := os.Stat(filepath.Join(base, "other")); !os.IsNotExist(err) {
					t.Fatalf("rejected traversal created a folder under %s: %v", base, err)
				}
			}
		})
		t.Run(vendor+"/path", func(t *testing.T) {
			bin := filepath.Join(p.dir, "workspace", "bin")
			if err := os.MkdirAll(bin, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(bin, vendor), []byte("#!/bin/sh\nexit 42\n"), 0700); err != nil {
				t.Fatal(err)
			}
			path := os.Getenv("PATH")
			t.Setenv("PATH", "bin:.:all/relative::"+path)
			call, _ := agentRun(t, p, ask, Values{"prompt": "read", "dir": "workspace"}, Values{"text": "answer read"})
			if call.Path != path {
				t.Fatalf("child PATH: got %q, want only absolute entries %q", call.Path, path)
			}
		})
		t.Run(vendor+"/diagnostics", func(t *testing.T) {
			in := Values{"prompt": "hi"}
			t.Setenv("HTTPS_PROXY", "http://alice:s3cr3t@proxy.local:8080")
			t.Setenv("ENABLE_AUTH", "1")
			t.Setenv("TEST_AGENT_MODE", "login")
			agentFailure(t, p, ask, in, "authentication failed (exit status 1); run '"+vendor+"' in a terminal to sign in", true)
			t.Run("quota", func(t *testing.T) {
				t.Setenv("TEST_AGENT_MODE", "cli-error")
				for _, detail := range []string{"429 quota exceeded", "Daily allowance exhausted"} {
					t.Setenv("TEST_AGENT_STDERR", detail+"\nuse a Gemini API key (GEMINI_API_KEY) private-stderr-marker")
					agentFailure(t, p, ask, in, "hit a rate or quota limit (exit status 1)", true,
						"authentication failed", detail, "Gemini API key", "GEMINI_API_KEY")
				}
			})

			// The same private error envelope must be classified on exit 0 and
			// on exit 1 with empty stderr. Only the status label changes.
			failure := map[string]struct{ detail, cause, status string }{
				"claude": {"invalid schema", "could not produce valid structured output", "provider error"},
				"codex":  {"invalid credentials", "authentication failed", "turn.failed"},
				"agy":    {"rate limit", "hit a rate or quota limit", "status ERROR"},
				"omp":    {"invalid yield", "could not produce valid structured output", "status ERROR"},
			}[vendor]
			t.Setenv("TEST_AGENT_TEXT", failure.detail)
			t.Setenv("TEST_AGENT_MODE", "ERROR")
			agentFailure(t, p, ask, in, failure.cause+" ("+failure.status+")", true)
			t.Setenv("TEST_AGENT_MODE", "exit-error")
			agentFailure(t, p, ask, in, failure.cause+" (exit status 1)", true)
			if vendor == "agy" {
				t.Setenv("TEST_AGENT_MODE", "WAITING")
				t.Setenv("TEST_AGENT_TEXT", "")
				agentFailure(t, p, ask, in, "make the prompt self-contained", true)
			}
			t.Setenv("PATH", tools)
			agentFailure(t, p, ask, Values{"prompt": "read", "dir": "."}, "choose a dir", false)
			agentFailure(t, p, ask, in, "not found on PATH", false)
		})
		for _, stream := range []string{"stdout", "stderr"} {
			t.Run(vendor+"/overflow/"+stream, func(t *testing.T) {
				testAgentProcessGroup(t, p, ask, stream)
			})
		}
		t.Run(vendor+"/review_folder", func(t *testing.T) {
			finding := Values{"area": "loop", "severity": "low", "issue": "off by one", "suggestion": "use <"}
			review := Values{"summary": "one issue", "findings": []any{finding}}
			data, err := json.Marshal(review)
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv("TEST_AGENT_MODE", "structured")
			t.Setenv("TEST_AGENT_TEXT", string(data))
			agentRun(t, p, vendor+".review_folder", Values{"dir": "workspace"}, review)
		})
		t.Run(vendor+"/boxes", func(t *testing.T) {
			newAgentTrace(t)
			candidate := candidateAt(t, mapFits, ask, "ready")
			if !slices.Equal(candidate.CallerInputs, []string{"prompt"}) || len(candidate.FillInputs) != 0 {
				t.Fatalf("map do: %+v", candidate)
			}
			run, err := p.Start(t.Context(), "map", Values{"over": []any{"a", "b"}, "do": ask})
			if err != nil || !reflect.DeepEqual(run.Outputs, Values{"result": []any{"answer a", "answer b"}}) {
				t.Fatalf("map %s: %+v, %v", ask, run, err)
			}
			candidateAt(t, retryFits, ask, "incompatible")
			retry := Step{Use: Definition{Name: "retry"}, In: Values{"times": 2, "do": Values{"use": ask, "in": Values{"prompt": "hi"}}}}
			report := p.Check(Definition{Workflow: &Workflow{Steps: map[string]Step{"again": retry}}})
			if !strings.Contains(Problems(report.Problems).Error(), "outside effect") {
				t.Fatalf("retry %s: %+v", ask, report.Problems)
			}
			testAgentMap(t, p, vendor, mapFits)
		})
		t.Run(vendor+"/repeat", func(t *testing.T) {
			testAgentRepeat(t, p, vendor)
		})
		t.Run(vendor+"/stop", func(t *testing.T) {
			testAgentProcessGroup(t, p, ask, "wait")
		})
	}
	t.Run("omp/mentions", func(t *testing.T) {
		const reason = "omp expands @file mentions"
		for _, prompt := range []string{"@/etc/passwd", `@"/tmp/secret.txt"`, "@'rel/file'", "see @../secret", "(@file)"} {
			agentFailure(t, p, "omp.ask", Values{"prompt": prompt}, reason, false)
			agentFailure(t, p, "omp.extract", Values{"prompt": prompt, "schema": Values{"type": "object"}}, reason, false)
			agentFailure(t, p, "omp.edit", Values{"prompt": prompt, "dir": "workspace"}, reason, false)
		}
	})
	testAgentReplies(t, p)
}

func testAgentExtract(t *testing.T, p *Project, vendor string) {
	name := vendor + ".extract"
	t.Setenv("TEST_AGENT_MODE", "reply")
	t.Setenv("TEST_AGENT_TEXT", "{}")
	in := Values{"prompt": "extract", "schema": Values{"type": "object", "properties": Values{}, "additionalProperties": false}}
	agentRun(t, p, name, in, Values{"data": Values{}})
	if vendor == "codex" {
		agentFailure(t, p, name, Values{"prompt": "extract", "schema": Values{"type": "object"}}, "explicit object properties", false)
		objectMap := Values{"type": "object", "properties": Values{}, "additionalProperties": Values{"type": "string"}}
		for _, schema := range []Values{
			{"type": "object", "properties": Values{}, "additionalProperties": true},
			objectMap,
			{"type": "object", "properties": Values{"labels": objectMap}},
		} {
			agentFailure(t, p, name, Values{"prompt": "extract", "schema": schema}, "additionalProperties to be false or omitted", false)
		}
	}
	for _, reply := range []string{"[]", "not JSON"} {
		t.Setenv("TEST_AGENT_TEXT", reply)
		agentFailure(t, p, name, in, "JSON object", true)
	}
	if vendor == "omp" {
		t.Setenv("TEST_AGENT_MODE", "schema-violation")
		for _, test := range []struct{ stdout, stderr string }{
			{"schema_violation private-stdout-marker", ""},
			{"", "schema_violation private-stderr-marker"},
			{"", "field x must be number"},
			{"", "invalid credentials private-stderr-marker"},
		} {
			t.Setenv("TEST_AGENT_TEXT", test.stdout)
			t.Setenv("TEST_AGENT_STDERR", test.stderr)
			agentFailure(t, p, name, in, "could not produce valid structured output (exit status 4)", true)
		}
		t.Setenv("TEST_AGENT_STDERR", "")
	}

	// Supply neither required nor additionalProperties at any level.
	fields := Values{"label": Values{"type": "string"}, "value": Values{"type": "string"}}
	row := Values{"type": "object", "properties": fields}
	schema := Values{"type": "object", "properties": Values{"head": row, "rows": Values{"type": "array", "items": row}}}
	in = Values{"prompt": "extract", "schema": schema, "dir": "workspace", "model": "mini", "effort": "medium"}
	item := Values{"label": "name", "value": "Ada"}
	data := Values{"head": item, "rows": []any{item}}
	reply, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_AGENT_MODE", "structured")
	t.Setenv("TEST_AGENT_TEXT", string(reply))
	trace, _ := agentRun(t, p, name, in, Values{"data": data})
	if vendor == "codex" {
		schema["additionalProperties"], schema["required"] = false, []any{"head", "rows"}
		row["additionalProperties"], row["required"] = false, []any{"label", "value"}
	}
	if !reflect.DeepEqual(trace.Schema, schema) {
		t.Fatalf("%s schema: got %v, want %v", vendor, trace.Schema, schema)
	}
}

func testAgentEdit(t *testing.T, p *Project, vendor, other string) {
	name := vendor + ".edit"
	t.Setenv("TEST_AGENT_MODE", "reply")
	root, err := filepath.EvalSymlinks(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	// Start through a symlink, then resume using exactly the two returned values.
	canonical := filepath.Join(root, "source folder")
	in := Values{"prompt": "leave it alone", "dir": "workspace"}
	_, outputs := agentRun(t, p, name, in, Values{"dir": canonical, "text": ""})
	if vendor == "omp" {
		for _, test := range []struct {
			label, message string
			denied         bool
		}{
			{"policy", "Tool \"write\" is blocked by user policy.\nTo allow: remove \"tools.approval.write: deny\" from config.", true},
			{"approval", `Tool "write" requires approval but no interactive UI available.`, true},
			{"guard", "Tool \"write\" is blocked by tool policy.\nReason: writes are confined to dir", true},
			{"recoverable", "File not found: missing.txt", false},
		} {
			t.Run(test.label, func(t *testing.T) {
				t.Setenv("TEST_AGENT_MODE", "tool-error")
				t.Setenv("TEST_AGENT_TEXT", test.message)
				if test.denied {
					agentFailure(t, p, name, in, "denied a requested tool or approval", true)
				} else {
					agentRun(t, p, name, in, Values{"dir": canonical, "text": "done"})
				}
			})
		}
	}
	if vendor == "agy" {
		// Hold the empty SUCCESS reply and UUID fixed while varying only stderr.
		for _, test := range []struct {
			label, stderr string
			denied        bool
		}{
			{"auto-denied", "write_file request auto-denied in headless mode", true},
			{"tool-denied", "tool 'write_file' was denied", true},
			{"permission-log", "read /tmp/x: permission denied", false},
			{"transaction-log", "read /tmp/transaction.log: permission denied", false},
			{"optional-mcp", "MCP server optional: connection refused", false},
			{"mcp-connection", "MCP connection refused", false},
			{"multiline-mcp", "Connecting to MCP\nconnection refused", false},
		} {
			t.Run(test.label, func(t *testing.T) {
				t.Setenv("TEST_AGENT_STDERR", test.stderr)
				if test.denied {
					agentFailure(t, p, name, in, "denied a requested tool or approval", true)
				} else {
					agentRun(t, p, name, in, Values{"dir": canonical, "text": ""})
				}
			})
		}
	}
	session := outputs["session"].(string)
	t.Setenv("TEST_AGENT_TEXT", "resumed")
	resume := Values{"dir": outputs["dir"], "session": session, "prompt": "continue", "model": "mini", "effort": "low"}
	agentRun(t, p, name, resume, Values{"dir": canonical, "text": "resumed"})
	if data, err := os.ReadFile(filepath.Join(canonical, "readme")); err != nil || string(data) != "unchanged" {
		t.Fatalf("existing file changed: %q, %v", data, err)
	}

	dir := "new " + vendor + "/folder"
	created := filepath.Join(root, dir)
	if _, err := os.Stat(created); !os.IsNotExist(err) {
		t.Fatalf("expected missing folder: %v", err)
	}
	t.Setenv("TEST_AGENT_TEXT", "")
	_, fresh := agentRun(t, p, name, Values{"prompt": "leave it alone", "dir": dir, "session": ""}, Values{"dir": created, "text": ""})
	if entries, err := os.ReadDir(created); err != nil || len(entries) != 0 {
		t.Fatalf("expected an empty new folder: %v, %v", entries, err)
	}

	agentFailure(t, p, name, Values{"prompt": "hi", "dir": dir, "session": session}, "different dir", false)
	agentFailure(t, p, other+".edit", Values{"prompt": "hi", "dir": "workspace", "session": session}, "different agent", false)
	prefix := session[:strings.LastIndexByte(session, ':')+1]
	id := session[len(prefix):]
	if vendor == "omp" && strings.HasSuffix(fresh["session"].(string), ":"+id) {
		t.Fatalf("fresh edit reused session ID %s", id)
	}
	for _, bad := range []string{id, prefix, prefix + "refactor", prefix + "-option",
		prefix + "bad id", prefix + "a\x00b", prefix + "a:b", prefix + "a/b", prefix + "a\\b"} {
		agentFailure(t, p, name, Values{"prompt": "hi", "dir": "workspace", "session": bad}, "invalid session", false)
	}
	t.Setenv("TEST_AGENT_MODE", "override-id")
	t.Setenv("TEST_AGENT_ID", "")
	agentFailure(t, p, name, resume, "did not return a valid session ID", true)
	t.Setenv("TEST_AGENT_ID", "22222222-2222-4222-8222-222222222222")
	agentFailure(t, p, name, resume, "different session ID on resume", true)
	if vendor == "omp" {
		agentFailure(t, p, name, in, "did not open the requested fresh session", true)
		t.Setenv("TEST_AGENT_MODE", "cli-error")
		t.Setenv("TEST_AGENT_STDERR", fmt.Sprintf("Session %q not found.", agentSessionID))
		agentFailure(t, p, name, Values{"prompt": "continue", "dir": canonical, "session": prefix + agentSessionID},
			"could not resume that session (exit status 1)", true)
	}
}

func TestAgentStarterOMPGuard(t *testing.T) {
	node, err := exec.LookPath("node")
	if errors.Is(err, exec.ErrNotFound) {
		t.Skip("Node is needed to run the generated OMP extension")
	}
	if err != nil {
		t.Fatal(err)
	}
	fakeAgentPath(t)
	p := fileProject(t, nil)
	if err := p.Add(t.Context(), "starter:omp", io.Discard); err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "dir")
	call, _ := agentRun(t, p, "omp.edit", Values{"prompt": "guard", "dir": dir}, Values{"dir": dir, "text": "answer guard"})
	// Run the actual extension captured before scratch cleanup as an ES module.
	writeFiles(t, root, map[string]string{
		"guard.mjs": call.Guard, "dir/file": "inside", "dir/nested/.inode/state": "private", "sibling/file": "outside",
	})
	cmd := exec.CommandContext(t.Context(), node, "--input-type=module")
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(`import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import guard from "../guard.mjs";

fs.symlinkSync("../sibling", "outside");
fs.symlinkSync("missing", "dangling");
fs.symlinkSync("nested/.inode", "private");
let call;
guard({ on(name, fn) { if (name === "tool_call") call = fn; } });
function check(toolName, input, blocked) {
    const result = call({toolName, input});
    assert.equal(result?.block ?? false, blocked, JSON.stringify({toolName, input}));
}
check("write", {path: "new/folder/file"}, false);
check("edit", {file_path: "file", rename: "other"}, false);
check("write", {path: path.resolve("file")}, false);
for (const target of ["../sibling/file", path.resolve("../sibling/file"), "outside/new/file",
                      "dangling", ".inode/state", "nested/.inode/state", "private/new", ".INODE/x",
                      ":/outside/x", ":../outside/x", " ok.txt", "ok.txt ", " ~/x", "sub\\x"]) {
    check("write", {path: target}, true);
    check("edit", {file_path: target}, true);
    check("edit", {path: "file", rename: target}, true);
}
for (const input of [{}, {path: "file", diff: "patch"}, {path: "file", edits: []}, {input: "patch"}]) {
    check("edit", input, true);
}
check("bash", {path: "file"}, true);
`)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("OMP guard: %v\n%s", err, out)
	}
}

func testAgentDirSwap(t *testing.T, p *Project, vendor string) {
	root := t.TempDir()
	writeFiles(t, root, map[string]string{"target/file": "original", "other/file": "redirect"})
	target := filepath.Join(root, "target")
	before, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_AGENT_TARGET", target)
	t.Setenv("TEST_AGENT_MODE", "swap")
	in := Values{"prompt": "fix", "dir": target}
	trace := agentFailure(t, p, vendor+".edit", in, "dir changed during the run", true)
	if dest, err := os.Readlink(target); err != nil || dest != filepath.Join(root, "other") {
		t.Fatalf("target was not redirected: %q, %v", dest, err)
	}
	// The fake reports getcwd after the swap. Its working directory must
	// still be the inode originally selected, now named original.
	call := readAgentTrace(t, trace, vendor, 1)[0]
	call.checkCommand(t, "edit", in)
	after, err := os.Stat(call.Cwd)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("CLI lost its pinned directory: %q, %v", call.Cwd, err)
	}
}

func testAgentProcessGroup(t *testing.T, p *Project, ask, mode string) {
	t.Setenv("TEST_AGENT_MODE", mode)
	pidFile := newAgentTrace(t) + ".pid"
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	var run *Record
	var err error
	go func() {
		run, err = p.Start(ctx, ask, Values{"prompt": "wait"})
		close(done)
	}()
	var pid int
	dead := func() bool {
		if syscall.Kill(pid, 0) == syscall.ESRCH {
			return true
		}
		// In containers PID 1 may not reap a killed grandchild immediately.
		status, _ := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
		return bytes.Contains(status, []byte("\nState:\tZ"))
	}
	defer func() {
		cancel()
		if t.Failed() && pid > 0 && !dead() {
			syscall.Kill(pid, syscall.SIGKILL)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("agent still running during cleanup")
		}
	}()
	// On overflow the group can already be dead by the first poll.
	waitProcess(t, func() bool {
		data, _ := os.ReadFile(pidFile)
		pid, _ = strconv.Atoi(string(data))
		return pid > 0
	})
	if mode == "wait" {
		if dead() {
			t.Fatalf("descendant %d was already dead before cancellation", pid)
		}
		cancel()
	}
	select {
	case <-done:
		if mode != "wait" {
			checkAgentFailure(t, p, ask, run, err, "CLI output exceeded 8 MiB")
		} else if !errors.Is(err, context.Canceled) || run == nil || run.State != "interrupted" {
			t.Fatalf("cancel %s: %+v, %v", ask, run, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("%s (%s) did not return promptly", ask, mode)
	}
	waitProcess(t, dead)
}

func testAgentReplies(t *testing.T, p *Project) {
	ask := Values{"prompt": "hi"}
	t.Run("claude/results", func(t *testing.T) {
		t.Setenv("TEST_AGENT_MODE", "raw")
		t.Setenv("TEST_AGENT_TEXT", `{"error":"invalid credentials"}`)
		agentFailure(t, p, "claude.ask", ask, "expected a JSON result", true)

		in := Values{"prompt": "extract", "schema": Values{"type": "object", "properties": Values{"ok": Values{"type": "boolean"}}}}
		t.Setenv("TEST_AGENT_TEXT", `{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["schema failed"]}`)
		agentFailure(t, p, "claude.extract", in, "could not produce valid structured output", true)
		t.Setenv("TEST_AGENT_TEXT", `{"type":"result","subtype":"success","structured_output":["not","dict"],"result":"{\"ok\":true}"}`)
		agentFailure(t, p, "claude.extract", in, "JSON object", true)

		t.Setenv("TEST_AGENT_MODE", "reply")
		t.Setenv("TEST_AGENT_TEXT", "```json\n{\"ok\":true}\n```")
		agentRun(t, p, "claude.extract", in, Values{"data": Values{"ok": true}})
	})
	t.Run("codex/events", func(t *testing.T) {
		t.Setenv("TEST_AGENT_TEXT", "complete")
		for _, mode := range []string{"reconnect", "warning", "no-file"} {
			t.Setenv("TEST_AGENT_MODE", mode)
			agentRun(t, p, "codex.ask", ask, Values{"text": "complete"})
		}
		t.Setenv("TEST_AGENT_MODE", "malformed")
		agentFailure(t, p, "codex.ask", ask, "malformed JSON event", true)
		t.Setenv("TEST_AGENT_MODE", "unfinished")
		for _, partial := range []string{"", "partial answer"} {
			t.Setenv("TEST_AGENT_TEXT", partial)
			agentFailure(t, p, "codex.edit", Values{"prompt": "fix", "dir": "workspace"}, "incomplete turn", true)
		}
	})
	t.Run("agy/results", func(t *testing.T) {
		t.Setenv("TEST_AGENT_MODE", "raw")
		t.Setenv("TEST_AGENT_TEXT", `{"event":"result","error":null,"result":{"status":"SUCCESS","error":null,"response":"ok"}}`)
		agentRun(t, p, "agy.ask", ask, Values{"text": "ok"})
		t.Setenv("TEST_AGENT_TEXT", `{"event":"result","result":{"status":"SUCCESS","response":false}}`)
		agentFailure(t, p, "agy.ask", ask, "invalid text", true)
	})
	t.Run("omp/diagnostic-wording", func(t *testing.T) {
		t.Setenv("TEST_AGENT_MODE", "cli-error")
		for _, message := range []string{
			`Invalid --thinking value: "bogus".`,
			"unknown flag: --bogus",
			"Model \"mock/missing\" not found\nSet an API key environment variable: ANTHROPIC_API_KEY",
		} {
			t.Setenv("TEST_AGENT_STDERR", message)
			agentFailure(t, p, "omp.ask", ask, "rejected the model, effort, or CLI option (exit status 1)", true)
		}
		t.Setenv("TEST_AGENT_STDERR", "No models available.\nSet an API key environment variable: ANTHROPIC_API_KEY")
		agentFailure(t, p, "omp.ask", ask, "authentication failed (exit status 1)", true)

		t.Setenv("TEST_AGENT_MODE", "cost-cap")
		for _, message := range []string{"cost cap exceeded private-stderr-marker", "private-stderr-marker", "unknown flag: --bogus"} {
			t.Setenv("TEST_AGENT_STDERR", message)
			agentFailure(t, p, "omp.ask", ask, "hit a rate or quota limit (exit status 3)", true)
		}
	})
	t.Run("omp/turns", func(t *testing.T) {
		t.Setenv("TEST_AGENT_MODE", "raw")
		stream := func(events ...string) { t.Setenv("TEST_AGENT_TEXT", strings.Join(events, "\n")) }
		const start = `{"type":"agent_start"}`
		const pause = `{"type":"agent_end","isTerminal":false,"messages":[{"role":"assistant","content":"intermediate"}]}`
		const final = `{"type":"agent_end","isTerminal":true,"messages":[{"role":"assistant","content":"final"}]}`
		stream(pause)
		agentFailure(t, p, "omp.ask", ask, "incomplete turn", true)
		stream(pause, start, final)
		agentRun(t, p, "omp.ask", ask, Values{"text": "final"})
		stream(final, start)
		agentFailure(t, p, "omp.ask", ask, "incomplete turn", true)
		stream(`{"type":"agent_end","messages":[{"role":"assistant","content":"complete"}]}`)
		agentRun(t, p, "omp.ask", ask, Values{"text": "complete"})
		stream(`{"type":"message_end","message":{"role":"assistant","content":"old"}}`, final, start, `{"type":"agent_end"}`)
		agentRun(t, p, "omp.ask", ask, Values{"text": ""})
		stream(`{"type":"tool_execution_end","result":{"isError":true,"content":"Tool \"write\" is blocked by tool policy."}}`,
			pause, start, final)
		agentFailure(t, p, "omp.ask", ask, "denied a requested tool or approval", true)
	})
	t.Run("omp/events", func(t *testing.T) {
		t.Setenv("TEST_AGENT_MODE", "warning")
		t.Setenv("TEST_AGENT_TEXT", "complete")
		agentRun(t, p, "omp.ask", ask, Values{"text": "complete"})
		t.Setenv("TEST_AGENT_MODE", "malformed")
		agentFailure(t, p, "omp.ask", ask, "malformed JSON event", true)
		t.Setenv("TEST_AGENT_MODE", "unfinished")
		t.Setenv("TEST_AGENT_TEXT", "private-stdout-marker")
		agentFailure(t, p, "omp.edit", Values{"prompt": "fix", "dir": "workspace"}, "incomplete turn", true)
		t.Setenv("TEST_AGENT_MODE", "aborted")
		t.Setenv("TEST_AGENT_TEXT", "max-cost exceeded")
		agentFailure(t, p, "omp.ask", ask, "hit a rate or quota limit (status ABORTED)", true)

		t.Setenv("TEST_AGENT_MODE", "raw")
		t.Setenv("TEST_AGENT_TEXT", `{"type":"message_end","message":{"role":"assistant","content":"fallback"}}
{"type":"agent_end","messages":[]}`)
		agentRun(t, p, "omp.ask", ask, Values{"text": "fallback"})
		t.Setenv("TEST_AGENT_TEXT", `{"type":"agent_end","messages":[{"role":"assistant","content":"earlier"},{"role":"assistant","content":[{"type":"text","text":"a"},{"type":"thinking","text":"private"},{"type":"text","text":"b"}]},{"role":"tool","content":"ignored"}]}`)
		agentRun(t, p, "omp.ask", ask, Values{"text": "ab"})
		t.Setenv("TEST_AGENT_TEXT", `{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":false}]}]}`)
		agentFailure(t, p, "omp.ask", ask, "invalid text", true)
	})
}

const agentMapFlow = `steps:
  m:
    use: map
    in:
      over: [a, b]
      do:
        use: %s.extract
        in:
          schema: {type: object, properties: {prompt: {type: string}}}
outputs: {result: =m.result}`

func testAgentMap(t *testing.T, p *Project, vendor string, candidates FitsResult) {
	review := candidateAt(t, candidates, vendor+".review_folder", "ready")
	if !slices.Equal(review.CallerInputs, []string{"dir"}) || len(review.FillInputs) != 0 {
		t.Fatalf("map review_folder: %+v", review)
	}
	extract := candidateAt(t, candidates, vendor+".extract", "needs_fill")
	if !slices.Equal(extract.CallerInputs, []string{"prompt"}) || !slices.Equal(extract.FillInputs, []string{"schema"}) {
		t.Fatalf("map extract: %+v", extract)
	}
	// Candidates describe unbound nodes. Box reports the remaining inputs of the selected node.
	name := "collect_" + vendor
	box := fitsAt(t, p, name, "steps.m.in.do").Box
	if box == nil || !slices.Equal(box.CallerInputs, []string{"prompt"}) || len(box.FillInputs) != 0 {
		t.Fatalf("extract not ready after filling schema: %+v", box)
	}
	trace := newAgentTrace(t)
	t.Setenv("TEST_AGENT_MODE", "map")
	run, err := p.Start(t.Context(), name, nil)
	want := Values{"result": []any{Values{"prompt": "a"}, Values{"prompt": "b"}}}
	if err != nil || !reflect.DeepEqual(run.Outputs, want) {
		t.Fatalf("map %s.extract: %+v, %v", vendor, run, err)
	}
	for _, call := range readAgentTrace(t, trace, vendor, 2) {
		call.checkCommand(t, "extract", nil)
	}
}

const agentRepeatFlow = `steps:
  loop:
    use: repeat
    in:
      start: {dir: workspace, session: ""}
      max: 2
      do:
        use:
          inputs: {state: "object{dir: text, session: text}"}
          steps:
            fix: {use: %s.edit, in: {prompt: fix, dir: =inputs.state.dir, session: =inputs.state.session}}
            done: {use: data.equal, in: {a: =inputs.state.session, b: =fix.session}}
          outputs:
            state: {dir: =fix.dir, session: =fix.session}
            done: =done.value
outputs: {result: =loop.result}`

func testAgentRepeat(t *testing.T, p *Project, vendor string) {
	trace := newAgentTrace(t)
	run, err := p.Start(t.Context(), "repeat_"+vendor, nil)
	if err != nil {
		t.Fatal(err)
	}
	iterations := run.Steps["loop"].Steps
	if len(iterations) != 2 {
		t.Fatalf("expected two edits, got %d", len(iterations))
	}
	state := Values{"dir": "workspace", "session": ""}
	for i, call := range readAgentTrace(t, trace, vendor, 2) {
		iteration := iterations[strconv.Itoa(i+1)]
		fix := iteration.Steps["fix"]
		if fix.Inputs["dir"] != state["dir"] || fix.Inputs["session"] != state["session"] || iteration.Outputs["done"] != (i == 1) {
			t.Fatalf("iteration %d: expected state %v, got inputs %v and outputs %v", i+1, state, fix.Inputs, iteration.Outputs)
		}
		call.checkCommand(t, "edit", state)
		state = Values{"dir": fix.Outputs["dir"], "session": fix.Outputs["session"]}
	}
	if !reflect.DeepEqual(run.Outputs["result"], state) {
		t.Fatalf("repeat: got %v, want %v", run.Outputs, state)
	}
}
