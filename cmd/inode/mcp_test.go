package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"inode"
)

func TestCommandPluginConfirmation(t *testing.T) {
	server, err := filepath.Abs("../../adapters/mcp/testdata/server.py")
	if err != nil {
		t.Fatal(err)
	}
	cliProject(t)
	call := func(args []string, input string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		return out.String(), diagnostic.String(), err
	}
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	callTTY := func(args []string, input string) (string, string, error) {
		t.Helper()
		stdinIsTerminal = func() bool { return true }
		stdinReader = strings.NewReader(input)
		defer func() { stdinReader, stdinIsTerminal = prevReader, prevTTY }()
		var out, diagnostic bytes.Buffer
		err := command(t.Context(), args, &out, &diagnostic)
		return out.String(), diagnostic.String(), err
	}
	assertNonTTYRefused := func(label string, args []string, piped string) {
		t.Helper()
		for _, tc := range []struct {
			name string
			open bool
			in   string
		}{
			{"piped", false, piped},
			{"eof", false, ""},
			{"open_pipe", true, ""},
		} {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			cmd := exec.CommandContext(ctx, cliBinary, args...)
			cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
			var r, w *os.File
			if tc.open {
				var err error
				r, w, err = os.Pipe()
				if err != nil {
					cancel()
					t.Fatal(err)
				}
				cmd.Stdin = r
			} else {
				cmd.Stdin = strings.NewReader(tc.in)
			}
			var out, diagnostic bytes.Buffer
			cmd.Stdout, cmd.Stderr = &out, &diagnostic
			err := cmd.Run()
			if tc.open {
				r.Close()
				w.Close()
			}
			cancel()
			if err == nil || !strings.Contains(diagnostic.String(), "confirm ") || !strings.Contains(diagnostic.String(), "on a terminal") {
				t.Fatalf("%s (%s): expected non-TTY refusal, got out=%q diag=%q err=%v", label, tc.name, out.String(), diagnostic.String(), err)
			}
		}
	}
	source := inode.CommandText([]any{"python3", server, "modern"})
	text, diag, err := call([]string{"plugins", "inspect", source}, "")
	if err != nil {
		t.Fatalf("inspect: %s %s, %v", text, diag, err)
	}
	var inspected inode.Plugin
	if err := json.Unmarshal([]byte(text), &inspected); err != nil {
		t.Fatal(err)
	}
	if inspected.Preparation == nil || len(inspected.Preparation.Editable) != 2 || inspected.Preparation.Editable[1].Kind != "bindings" {
		t.Fatalf("generic editable fields: %+v", inspected)
	}
	if _, err := os.Stat("python3"); !os.IsNotExist(err) {
		t.Fatal("inspection wrote a source folder")
	}
	assertNonTTYRefused("new MCP command", []string{"add", source}, "piped\n\ny\n")
	if _, err := os.Stat("piped"); !os.IsNotExist(err) {
		t.Fatal("non-TTY add wrote a source folder")
	}
	if _, err := os.Stat("plugins"); !os.IsNotExist(err) {
		t.Fatal("non-TTY add installed a plugin")
	}
	if _, diag, err := callTTY([]string{"add", source}, "declined\n\nn\n"); err != nil || !strings.HasSuffix(diag, "Install plugin? [y/N]: not installed\n") {
		t.Fatalf("declining says nothing was installed: %s, %v", diag, err)
	}
	if _, err := os.Stat("declined"); !os.IsNotExist(err) {
		t.Fatal("declining wrote a source folder")
	}
	if _, err := os.Stat("plugins"); !os.IsNotExist(err) {
		t.Fatal("installed before confirmation")
	}
	answers, _ := json.Marshal(inode.Values{"kind": "command", "source": source, "name": "answered"})
	if text, diag, err = call([]string{"add", string(answers)}, ""); err != nil || diag != "" || !strings.Contains(text, "answered\t1") {
		t.Fatalf("answers given as an object install without questions: %s %s, %v", text, diag, err)
	}
	if text, diag, err = call([]string{"remove", "answered"}, ""); err != nil {
		t.Fatalf("remove: %s %s, %v", text, diag, err)
	}
	text, diag, err = callTTY([]string{"add", "python3"}, "command\nbare\n\nn\n")
	if err != nil || !strings.Contains(diag, "MCP server command") || strings.Count(diag, "Plugin name") != 1 || strings.Count(diag, "Source type") != 1 {
		t.Fatalf("metadata choices and fields must each be asked once: %s %s %v", text, diag, err)
	}
	if _, err := os.Stat("bare"); !os.IsNotExist(err) {
		t.Fatal("declining a source choice installed a plugin")
	}
	if _, diag, err := call([]string{"secret", "set", "launch"}, "private-adapter-key\n"); err != nil {
		t.Fatalf("secret: %s %v", diag, err)
	}
	text, diag, err = callTTY([]string{"add", source}, "edited\nAPI_KEY\nlaunch\n\ny\n")
	if err != nil || !strings.Contains(text, "Program:") || !strings.Contains(text, "Working folder:") || !strings.Contains(text, "API_KEY from secret launch") || !strings.Contains(text, "Replacing a plugin stops its running process and calls.") {
		t.Fatalf("install: %s %s, %v", text, diag, err)
	}
	if strings.Contains(text+diag, "private-adapter-key") {
		t.Fatal("launch secret appeared in confirmation/log")
	}
	data, err := os.ReadFile("edited/plugin")
	if err != nil || !json.Valid(data) {
		t.Fatalf("ordinary source manifest: %s, %v", data, err)
	}
	var manifest struct {
		Process []string `json:"process"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil || len(manifest.Process) < 3 || manifest.Process[0] != "inode" || manifest.Process[1] != "mcp" {
		t.Fatalf("portable MCP manifest process: %s, %v", data, err)
	}
	for _, name := range []string{"edited.echo", "edited.media%2Erender"} {
		text, diag, err = call([]string{"run", name, "text=large"}, "")
		if err != nil {
			t.Fatalf("run: %s %s, %v", text, diag, err)
		}
		var outputs inode.Values
		if err := json.Unmarshal([]byte(text), &outputs); err != nil {
			t.Fatal(err)
		}
		result := outputs["result"].(map[string]any)
		if result["text"] != "large" {
			t.Fatalf("lifted text for %s: %#v", name, result)
		}
		if name == "edited.media%2Erender" {
			file := result["files"].([]any)[0].(map[string]any)
			if file["$file"] == nil || file["size"] != float64(200000) || file["name"] != "1-image.png" {
				t.Fatalf("stored media: %#v", file)
			}
		}
	}
	text, diag, err = call([]string{"run", "edited.protocol"}, "")
	if err == nil || strings.Contains(text+diag, "private-adapter-key") || !strings.Contains(diag, "[secret launch]") || !strings.Contains(diag, "edited.protocol") {
		t.Fatalf("host must scrub bound secret from protocol failure: %s %s %v", text, diag, err)
	}
	if paths, _ := filepath.Glob(".inode/work/plugin-*"); len(paths) != 0 {
		t.Fatalf("run folders left behind: %v", paths)
	}
	trace, err := os.ReadFile(".inode/plugins/edited/trace")
	if err != nil || !bytes.Contains(trace, []byte("tools/call")) {
		t.Fatalf("server was not reached: %v", err)
	}
	entries, _ := filepath.Glob("/proc/[0-9]*/cwd")
	installed, _ := filepath.Abs(".inode/plugins/edited")
	pid := 0
	for _, entry := range entries {
		dir, _ := os.Readlink(entry)
		args, _ := os.ReadFile(filepath.Join(filepath.Dir(entry), "cmdline"))
		if dir == installed && bytes.HasPrefix(args, []byte("python3\x00")) {
			fmtPID := filepath.Base(filepath.Dir(entry))
			json.Unmarshal([]byte(fmtPID), &pid)
			break
		}
	}
	if pid == 0 {
		t.Fatal("server PID not found through /proc")
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	client, _, err := inode.Connect(context.Background(), ".", false)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		var rows []inode.Plugin
		err = client.Call(context.Background(), "plugins", nil, func(data json.RawMessage) error { return json.Unmarshal(data, &rows) })
		if err != nil {
			t.Fatal(err)
		}
		if rows[0].State == "unavailable" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("server crash did not mark plugin unavailable")
		}
	}
	assertNonTTYRefused("existing generated adapter folder", []string{"add", "edited"}, "\n\ny\n")
	if _, diag, err = callTTY([]string{"add", "edited"}, ""); err != nil || !strings.Contains(diag, "Plugin name") || !strings.Contains(diag, "not installed") {
		t.Fatalf("adapter re-add must prompt before reading stdin: %q, %v", diag, err)
	}
	if text, diag, err = callTTY([]string{"add", "edited"}, "\n\ny\n"); err != nil || !strings.Contains(text, "Program:") {
		t.Fatalf("interactive add again: %s %s, %v", text, diag, err)
	}
	if text, diag, err = call([]string{"add", `{"source":"edited","kind":"plugin"}`}, ""); err != nil {
		t.Fatalf("non-TTY explicit JSON add again: %s %s, %v", text, diag, err)
	}
	if text, diag, err = call([]string{"run", "edited.echo", "text=recovered"}, ""); err != nil || !strings.Contains(text, "recovered") {
		t.Fatalf("recovery: %s %s, %v", text, diag, err)
	}
	delayed := inode.CommandText([]any{"python3", server, "delayed"})
	text, diag, err = callTTY([]string{"add", delayed}, "delayed\n\ny\n")
	if err != nil || !strings.Contains(text, "Starting program…") {
		t.Fatalf("delayed startup: %s %s %v", text, diag, err)
	}
	if text, diag, err = call([]string{"run", "delayed.echo", "text=ready"}, ""); err != nil || !strings.Contains(text, "ready") {
		t.Fatalf("delayed modern tool: %s %s %v", text, diag, err)
	}
}

func TestMCPProjectPortability(t *testing.T) {
	server, err := filepath.Abs("../../adapters/mcp/testdata/server.py")
	if err != nil {
		t.Fatal(err)
	}
	serverBytes, err := os.ReadFile(server)
	if err != nil {
		t.Fatal(err)
	}
	executable := append([]byte("#!/usr/bin/env python3\n"), serverBytes...)
	call := func(args []string, input string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		return out.String(), diagnostic.String(), err
	}
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	callTTY := func(args []string, input string) (string, string, error) {
		t.Helper()
		stdinIsTerminal = func() bool { return true }
		stdinReader = strings.NewReader(input)
		defer func() { stdinReader, stdinIsTerminal = prevReader, prevTTY }()
		var out, diagnostic bytes.Buffer
		err := command(t.Context(), args, &out, &diagnostic)
		return out.String(), diagnostic.String(), err
	}
	moved := t.TempDir()
	t.Run("origin", func(t *testing.T) {
		cliProject(t)
		if err := os.WriteFile("local_server.py", executable, 0755); err != nil {
			t.Fatal(err)
		}
		if text, diag, err := call([]string{"nodes"}, ""); err != nil {
			t.Fatalf("start backend: %s %s, %v", text, diag, err)
		}
		if text, diag, err := callTTY([]string{"add", "./local_server.py modern"}, "localmcp\n\ny\n"); err != nil {
			t.Fatalf("add local MCP: %s %s, %v", text, diag, err)
		}
		data, err := os.ReadFile("localmcp/plugin")
		if err != nil {
			t.Fatal(err)
		}
		var manifest struct {
			Process []string `json:"process"`
		}
		if err := json.Unmarshal(data, &manifest); err != nil || strings.Join(manifest.Process, "|") != "inode|mcp|--|./local_server.py|modern" {
			t.Fatalf("expected portable MCP process, got %s (%v)", data, err)
		}
		if text, diag, err := call([]string{"run", "localmcp.echo", "text=here"}, ""); err != nil || !strings.Contains(text, `"here"`) {
			t.Fatalf("run in origin: %s %s, %v", text, diag, err)
		}
		if err := os.WriteFile(filepath.Join(moved, "local_server.py"), executable, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.CopyFS(filepath.Join(moved, "localmcp"), os.DirFS("localmcp")); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("moved", func(t *testing.T) {
		t.Chdir(moved)
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var out, diagnostic bytes.Buffer
			if err := invokeCLI(ctx, []string{"stop"}, &out, &diagnostic); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		})
		if text, diag, err := call([]string{"add", `{"source":"localmcp","kind":"plugin"}`}, ""); err != nil {
			t.Fatalf("add moved MCP: %s %s, %v", text, diag, err)
		}
		if text, diag, err := call([]string{"run", "localmcp.echo", "text=moved"}, ""); err != nil || !strings.Contains(text, `"moved"`) {
			t.Fatalf("run after move: %s %s, %v", text, diag, err)
		}
	})
	movedAbs := t.TempDir()
	t.Run("absolute_in_project_origin", func(t *testing.T) {
		cliProject(t)
		absServer, err := filepath.Abs("local_server.py")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(absServer, executable, 0755); err != nil {
			t.Fatal(err)
		}
		if text, diag, err := call([]string{"nodes"}, ""); err != nil {
			t.Fatalf("start backend: %s %s, %v", text, diag, err)
		}
		if text, diag, err := callTTY([]string{"add", absServer + " modern"}, "absmcp\n\ny\n"); err != nil {
			t.Fatalf("add absolute in-project MCP: %s %s, %v", text, diag, err)
		}
		data, err := os.ReadFile("absmcp/plugin")
		if err != nil {
			t.Fatal(err)
		}
		var manifest struct {
			Process []string       `json:"process"`
			Adapter map[string]any `json:"adapter"`
		}
		if err := json.Unmarshal(data, &manifest); err != nil || strings.Join(manifest.Process, "|") != "inode|mcp|--|./local_server.py|modern" || manifest.Adapter["source"] != "./local_server.py modern" {
			t.Fatalf("expected canonical portable MCP manifest, got %s (%v)", data, err)
		}
		if err := os.WriteFile(filepath.Join(movedAbs, "local_server.py"), executable, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.CopyFS(filepath.Join(movedAbs, "absmcp"), os.DirFS("absmcp")); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("absolute_in_project_moved", func(t *testing.T) {
		t.Chdir(movedAbs)
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var out, diagnostic bytes.Buffer
			if err := invokeCLI(ctx, []string{"stop"}, &out, &diagnostic); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		})
		if text, diag, err := call([]string{"add", `{"source":"absmcp","kind":"plugin"}`}, ""); err != nil {
			t.Fatalf("add relocated abs MCP: %s %s, %v", text, diag, err)
		}
		if text, diag, err := call([]string{"run", "absmcp.echo", "text=relocated"}, ""); err != nil || !strings.Contains(text, `"relocated"`) {
			t.Fatalf("run relocated abs MCP: %s %s, %v", text, diag, err)
		}
	})
}

func TestMCPUnicodeNBSPInspectRoundTrip(t *testing.T) {
	cliProject(t)
	cmdLine := "python3 '/tmp/a\u00a0b/server.py' 'arg\u00a0one'"
	var out, diag bytes.Buffer
	if err := invokeCLI(t.Context(), []string{"plugins", "inspect", cmdLine}, &out, &diag); err != nil {
		t.Fatalf("inspect NBSP command: %s %s, %v", &out, &diag, err)
	}
	var first inode.Plugin
	if err := json.Unmarshal(out.Bytes(), &first); err != nil || first.Preparation == nil {
		t.Fatalf("first inspect: %s, %v", &out, err)
	}
	reinput, err := json.Marshal(first.Preparation.Input)
	if err != nil {
		t.Fatal(err)
	}
	out.Reset()
	diag.Reset()
	if err := invokeCLI(t.Context(), []string{"plugins", "inspect", string(reinput)}, &out, &diag); err != nil {
		t.Fatalf("re-inspect NBSP input: %s %s, %v", &out, &diag, err)
	}
	var second inode.Plugin
	if err := json.Unmarshal(out.Bytes(), &second); err != nil || second.Preparation == nil {
		t.Fatalf("second inspect: %s, %v", &out, err)
	}
	if second.Preparation.Input["source"] != first.Preparation.Input["source"] {
		t.Fatalf("NBSP source drifted: first=%q second=%q", first.Preparation.Input["source"], second.Preparation.Input["source"])
	}
	firstProc, _ := json.Marshal(first.Process)
	secondProc, _ := json.Marshal(second.Process)
	if string(firstProc) != string(secondProc) || !strings.Contains(string(firstProc), "\u00a0") {
		t.Fatalf("NBSP process drifted: first=%s second=%s", firstProc, secondProc)
	}
}

func TestUnixBackslashNotPathSeparator(t *testing.T) {
	if os.PathSeparator != '/' {
		t.Skip("Unix-only separator test")
	}
	dir := t.TempDir()
	args, err := resolveMCPArgs(dir, []string{`my\tool`})
	if err != nil || len(args) != 1 || args[0] != `my\tool` {
		t.Fatalf("resolveMCPArgs rewrote bare backslash binary: %#v, %v", args, err)
	}
	manifest, _, err := mcpPlugin(dir, inode.Values{"source": `'my\tool'`, "kind": "command"})
	if err != nil {
		t.Fatalf("mcpPlugin failed: %v", err)
	}
	proc, _ := manifest["process"].([]string)
	if strings.Join(proc, "|") != `inode|mcp|--|my\tool` {
		t.Fatalf("mcpPlugin rewrote bare backslash binary: %#v", proc)
	}
}
