package inode

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestPluginSearch(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"alpha/plugin":      "name: alpha\nversion: \"1\"\ndoc: Alpha text helper\n",
		"openai/plugin":     "name: openai\nversion: \"1\"\ndoc: Local custom OpenAI fork\n",
		".hidden/plugin":    "name: hidden\nversion: \"1\"\ndoc: Should be skipped\n",
		"nodes/plugin":      "name: nodes\nversion: \"1\"\ndoc: Reserved dir\n",
		"triggers/plugin":   "name: triggers\nversion: \"1\"\ndoc: Reserved dir\n",
		"broken/plugin":     "name: broken\n",
		"nodoc/plugin":      "name: nodoc\nversion: \"1\"\n",
		"big/plugin":        "name: big\nversion: \"1\"\ndoc: " + strings.Repeat("x", (1<<20)+10) + "\n",
		"outside/plugin":    "name: outside\nversion: \"1\"\ndoc: Symlink target\n",
		"symlink_pl/plugin": "name: sym\nversion: \"1\"\ndoc: Replaced below\n",
	})
	if err := os.Symlink(filepath.Join(dir, "outside"), filepath.Join(dir, "symdir")); err != nil {
		t.Fatal(err)
	}
	os.Remove(filepath.Join(dir, "symlink_pl", "plugin"))
	if err := os.Symlink(filepath.Join(dir, "outside", "plugin"), filepath.Join(dir, "symlink_pl", "plugin")); err != nil {
		t.Fatal(err)
	}
	b := &backend{dir: dir}
	all, err := b.search("")
	if err != nil {
		t.Fatal(err)
	}
	// Local folders come first, with each group sorted by name.
	gotSources := make([]string, len(all))
	for i, e := range all {
		gotSources[i] = e.Origin + ":" + e.Source
		if e.Installed {
			t.Fatalf("expected nothing installed yet: %+v", e)
		}
	}
	wantSources := []string{
		"local:alpha", "local:openai", "local:outside",
		"starter:starter:agy", "starter:starter:claude", "starter:starter:codex", "starter:starter:omp", "starter:starter:openai",
	}
	if !reflect.DeepEqual(gotSources, wantSources) {
		t.Fatalf("search(''): got %v, want %v", gotSources, wantSources)
	}
	// Case-insensitive query across name, doc, and source; starter and local openai remain distinct.
	filtered, err := b.search("OPENAI")
	if err != nil || len(filtered) != 2 || filtered[0].Origin != "local" || filtered[1].Origin != "starter" {
		t.Fatalf("search('OPENAI'): %+v, %v", filtered, err)
	}
	byDoc, err := b.search("text helper")
	if err != nil || len(byDoc) != 1 || byDoc[0].Name != "alpha" {
		t.Fatalf("search('text helper'): %+v, %v", byDoc, err)
	}

	// Install local alpha and verify Installed=true; missing starter:openai stays Installed=false.
	p, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Add(t.Context(), "alpha", io.Discard); err != nil {
		t.Fatal(err)
	}
	// List starter:openai in plugins without installing it (State == "missing").
	writeFiles(t, dir, map[string]string{
		"plugins": "- name: alpha\n  version: \"1\"\n  source: alpha\n- name: openai\n  version: \"2\"\n  source: starter:openai\n",
	})
	after, err := b.search("")
	if err != nil {
		t.Fatal(err)
	}
	installedBySource := map[string]bool{}
	for _, e := range after {
		installedBySource[e.Source] = e.Installed
	}
	if !installedBySource["alpha"] || installedBySource["openai"] || installedBySource["starter:openai"] {
		t.Fatalf("installed flags mismatch: %+v", installedBySource)
	}
	// Install starter:openai; local openai must remain Installed=false while starter:openai becomes true.
	if err := p.load(); err != nil {
		t.Fatal(err)
	}
	if err := p.Add(t.Context(), "starter:openai", io.Discard); err != nil {
		t.Fatal(err)
	}
	after, err = b.search("openai")
	if err != nil {
		t.Fatal(err)
	}
	if after[0].Origin != "local" || after[0].Installed || after[1].Origin != "starter" || !after[1].Installed {
		t.Fatalf("starter vs local installed mismatch: %+v", after)
	}
}

func TestStarterOpenAILifecycle(t *testing.T) {
	pageServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, "<html><head><style>body{}</style></head><body><h1>Hello</h1><p>World article.</p></body></html>")
	}))
	defer pageServer.Close()

	var seenAuth, seenPrompt string
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		var body Values
		json.NewDecoder(r.Body).Decode(&body)
		if msgs, ok := body["input"].([]any); ok && len(msgs) > 0 {
			seenPrompt, _ = msgs[0].(Values)["content"].(string)
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(Values{
			"status": "completed",
			"output": []any{Values{
				"type":    "message",
				"status":  "completed",
				"role":    "assistant",
				"phase":   "final_answer",
				"content": []any{Values{"type": "output_text", "text": "- Bullet summary."}},
			}},
		})
	}))
	defer apiServer.Close()

	p := fileProject(t, map[string]string{
		"openai/plugin": "name: openai\nversion: \"1\"\ndoc: Local folder kept intact\n",
	})
	inspected, err := p.InspectPlugin(t.Context(), "starter:openai")
	if err != nil || inspected.Name != "openai" || inspected.Source != "starter:openai" || inspected.Preparation != nil {
		t.Fatalf("inspect starter:openai: %+v, %v", inspected, err)
	}
	if _, err := p.InspectPlugin(t.Context(), "starter:nope"); err == nil || !strings.Contains(err.Error(), "unknown starter plugin") {
		t.Fatalf("expected unknown starter error: %v", err)
	}
	if _, err := p.InspectPlugin(t.Context(), Values{"source": "starter:openai", "kind": "command"}); err == nil || !strings.Contains(err.Error(), "plugin folders") {
		t.Fatalf("expected invalid kind error: %v", err)
	}
	// ./starter:openai escapes starter scheme as a literal local folder.
	writeFiles(t, p.dir, map[string]string{"starter:openai/plugin": "name: escaped\nversion: \"1\"\ndoc: Literal dir\n"})
	esc, err := p.InspectPlugin(t.Context(), "./starter:openai")
	if err != nil || esc.Name != "escaped" {
		t.Fatalf("./starter:openai escape failed: %+v, %v", esc, err)
	}

	var log bytes.Buffer
	if err := p.Add(t.Context(), "starter:openai", &log); err != nil {
		t.Fatalf("add starter:openai: %v", err)
	}
	if _, err := os.Stat(generatedMarkerPath(p.dir, "openai")); !os.IsNotExist(err) {
		t.Fatal("starter install must not write .inode/generated marker")
	}
	if err := p.SetSecret("oa_key", "sk-test-secret-123"); err != nil {
		t.Fatal(err)
	}
	run, err := p.Start(t.Context(), "openai.summarize_page", Values{
		"url":     pageServer.URL,
		"key":     "oa_key",
		"api_url": apiServer.URL + "/v1/responses",
	})
	if err != nil {
		t.Fatalf("openai.summarize_page run: %v", err)
	}
	if run.Outputs["status"] != float64(200) || run.Outputs["summary"] != "- Bullet summary." {
		t.Fatalf("unexpected summarize_page outputs: %+v", run.Outputs)
	}
	if seenAuth != "Bearer sk-test-secret-123" || !strings.Contains(seenPrompt, "World article.") {
		t.Fatalf("unexpected API request: auth=%q prompt=%q", seenAuth, seenPrompt)
	}
	if strings.Contains(fmt.Sprint(run.Outputs), "sk-test-secret-123") {
		t.Fatal("secret leaked into outputs")
	}

	// Copied project without .inode/ reports starter:openai as missing.
	if err := os.RemoveAll(filepath.Join(p.dir, ".inode")); err != nil {
		t.Fatal(err)
	}
	copied, err := Open(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(copied.Plugins()) != 1 || copied.Plugins()[0].State != "missing" || copied.Plugins()[0].Source != "starter:openai" {
		t.Fatalf("copied project missing starter: %+v", copied.Plugins())
	}

	// Removing starter:openai never deletes a local openai/ folder.
	if err := p.Remove("openai"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "openai", "plugin")); err != nil {
		t.Fatalf("local openai/ directory was deleted when removing starter: %v", err)
	}
}

func TestPortableAdapterResolutionAndHostSnapshot(t *testing.T) {
	saved := Adapters
	t.Cleanup(func() { Adapters = saved })

	scriptDir := t.TempDir()
	script := filepath.Join(scriptDir, "fake.py")
	if err := os.WriteFile(script, []byte("import json,sys\nfor line in sys.stdin:\n  m=json.loads(line)\n  print(json.dumps({'id':m['id'],'nodes':{'echo':{'doc':'Echo','outputs':{'text':'text'}}}}),flush=True)\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var resolvedDir string
	var resolvedArgs []string
	Adapters = append([]Adapter{{
		Kind:    "testport",
		Label:   "Test portable adapter",
		Program: "tp",
		Plugin: func(_ string, input Values) (Values, []Editable, error) {
			if input["kind"] != "testport" {
				return nil, nil, nil
			}
			return Values{
				"name":     "tp_plug",
				"doc":      "Portable test",
				"source":   "portable.spec",
				"accesses": []string{"Local test"},
				"process":  []string{"inode", "tp", "--", "arg1"},
			}, nil, nil
		},
		Resolve: func(dir string, args []string) ([]string, error) {
			resolvedDir, resolvedArgs = dir, args
			// Return a sentinel error so the test binary is never re-executed as a child process.
			return nil, fmt.Errorf("resolved-stop")
		},
	}}, Adapters...)

	dir := t.TempDir()
	prep, err := prepareSource(dir, Values{"source": "/abs/ignored/portable.spec", "kind": "testport"})
	if err != nil {
		t.Fatal(err)
	}
	if prep.Input["source"] != "portable.spec" || prep.Manifest["source"] != nil || prep.Manifest["adapter"].(Values)["source"] != "portable.spec" {
		t.Fatalf("canonical manifest['source'] contract broken: input=%+v manifest=%+v", prep.Input, prep.Manifest)
	}

	// Host snapshot is nil-safe and increments on launch, completion/failure, and remove.
	var nilHost *pluginHost
	if nilHost.snapshot() != "" {
		t.Fatal("nil pluginHost snapshot must be empty")
	}
	p, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	host := &pluginHost{ctx: t.Context(), processes: map[string]*pluginProcess{}}
	defer host.close()
	p.host = host
	snap0 := host.snapshot()
	if err := p.Add(t.Context(), Values{"source": "portable.spec", "kind": "testport"}, io.Discard); err != nil {
		t.Fatalf("add portable plugin: %v", err)
	}
	snap1 := host.snapshot()
	if snap1 == snap0 || !strings.Contains(snap1, "tp_plug") || !strings.Contains(snap1, "resolved-stop") {
		t.Fatalf("snapshot did not record resolved self-adapter failure: %q -> %q", snap0, snap1)
	}
	if resolvedDir != dir || !reflect.DeepEqual(resolvedArgs, []string{"arg1"}) {
		t.Fatalf("Resolve args mismatch: dir=%q args=%v", resolvedDir, resolvedArgs)
	}

	// Unregistered self-adapter fails cleanly without PATH fallback.
	badProc := &pluginProcess{host: host, name: "bad", done: make(chan struct{}), ready: make(chan struct{}), pending: map[string]chan pluginReply{}, clean: func(v any) any { return v }}
	badProc.start(t.Context(), p, Plugin{
		Name:    "bad",
		Version: "1",
		Adapter: Values{"kind": "testport", "source": "x"},
		Process: []any{"inode", "unregistered", "--", "x"},
	})
	if badProc.err == nil || !strings.Contains(badProc.err.Error(), "unknown adapter program") {
		t.Fatalf("expected unknown adapter program error, got %v", badProc.err)
	}

	// Non-adapter plugin with ["inode", ...] is NOT rewritten to os.Executable.
	plainProc := &pluginProcess{host: host, name: "plain", done: make(chan struct{}), ready: make(chan struct{}), pending: map[string]chan pluginReply{}, clean: func(v any) any { return v }}
	if err := os.MkdirAll(p.pluginDir("plain"), 0755); err != nil {
		t.Fatal(err)
	}
	plainProc.start(t.Context(), p, Plugin{
		Name:    "plain",
		Version: "1",
		Process: []any{"inode", "not-an-adapter", "--", "x"},
	})
	if plainProc.err != nil && strings.Contains(plainProc.err.Error(), "unknown adapter program") {
		t.Fatalf("non-adapter plugin was treated as self-adapter: %v", plainProc.err)
	}

	// Real python3 process plugin: snapshot advances to running, changes on same-version reinstall, and clears on remove.
	writeFiles(t, dir, map[string]string{
		"live/plugin": "name: live\nversion: \"1\"\ndoc: Live python plugin\nprocess: [python3, " + script + "]\n",
	})
	if err := p.Add(t.Context(), "live", io.Discard); err != nil {
		t.Fatalf("add live plugin: %v", err)
	}
	liveSnap1 := host.snapshot()
	if !strings.Contains(liveSnap1, "4:live|7:running|0:") {
		t.Fatalf("expected live plugin running in snapshot, got %q", liveSnap1)
	}
	if err := p.Add(t.Context(), "live", io.Discard); err != nil {
		t.Fatalf("reinstall live plugin: %v", err)
	}
	liveSnap2 := host.snapshot()
	if liveSnap2 == liveSnap1 || !strings.Contains(liveSnap2, "4:live|7:running|0:") {
		t.Fatalf("same-version reinstall did not bump snapshot: %q -> %q", liveSnap1, liveSnap2)
	}

	// Removing bumps generation and clears process entries.
	snapBeforeRemove := host.snapshot()
	if err := p.Remove("tp_plug"); err != nil {
		t.Fatal(err)
	}
	if err := p.Remove("live"); err != nil {
		t.Fatal(err)
	}
	snapAfterRemove := host.snapshot()
	if snapAfterRemove == snapBeforeRemove || strings.Contains(snapAfterRemove, "tp_plug") || strings.Contains(snapAfterRemove, "4:live|") {
		t.Fatalf("snapshot did not change on remove: %q -> %q", snapBeforeRemove, snapAfterRemove)
	}
}

func TestPluginSetupNormalizationAndSanitize(t *testing.T) {
	manifest, err := json.Marshal(map[string]any{
		"name":     "setup_norm",
		"version":  "1",
		"doc":      "Line1\nLine2\x1b[31m\rFAKE",
		"accesses": []string{"Writes\tfile\x1b[0m"},
		"setup":    []any{"python3", "-c", "import json,sys; open('args.json','w').write(json.dumps(sys.argv[1:]))", 0, "==lit"},
	})
	if err != nil {
		t.Fatal(err)
	}
	src := t.TempDir()
	writeFiles(t, src, map[string]string{"plugin": string(manifest)})
	p := project(t, nil)
	inspected, err := p.InspectPlugin(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	wantArgs := []any{"python3", "-c", "import json,sys; open('args.json','w').write(json.dumps(sys.argv[1:]))", "0", "=lit"}
	if !reflect.DeepEqual(inspected.Setup, wantArgs) {
		t.Fatalf("InspectPlugin setup normalization: got %#v, want %#v", inspected.Setup, wantArgs)
	}
	var out bytes.Buffer
	if err := p.Add(t.Context(), src, &out); err != nil {
		t.Fatal(err)
	}
	if strings.ContainsAny(out.String(), "\r\x1b") || !strings.Contains(out.String(), `Line1\nLine2\x1b[31m\rFAKE`) || !strings.Contains(out.String(), "Setup: python3") {
		t.Fatalf("Add output was not sanitized cleanly: %q", out.String())
	}
	raw, err := os.ReadFile(filepath.Join(p.pluginDir("setup_norm"), "args.json"))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, []string{"0", "=lit"}) {
		t.Fatalf("setup argv mismatch (double-unescape?): got %#v", got)
	}
	listed, err := readPlugins(p.dir)
	if err != nil || len(listed) != 1 || !reflect.DeepEqual(listed[0].Setup, wantArgs) {
		t.Fatalf("readPlugins setup normalization: %+v, %v", listed, err)
	}
}

func TestPluginLocalTildeAndHostOnlyFields(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	// Put a decoy plugin in $HOME so resolving "~" instead of "./~" is immediately caught.
	writeFiles(t, home, map[string]string{
		"plugin": "name: home_decoy\nversion: \"1\"\ndoc: Wrong home plugin\n",
	})
	p := fileProject(t, map[string]string{
		"~/plugin":    "name: tilde_local\nversion: \"1\"\ndoc: Project tilde folder\n",
		"host/plugin": "name: host_bad\nversion: \"1\"\ndoc: Bad host field\npreparation: {}\n",
		"st/plugin":   "name: state_bad\nversion: \"1\"\ndoc: Bad state field\nstate: running\n",
		"er/plugin":   "name: err_bad\nversion: \"1\"\ndoc: Bad error field\nerror: fake\n",
	})
	b := &backend{dir: p.dir}
	entries, err := b.search("")
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]PluginEntry{}
	for _, e := range entries {
		byName[e.Name] = e
	}
	if tilde, ok := byName["tilde_local"]; !ok || tilde.Source != "./~" || tilde.Origin != "local" || tilde.Installed {
		t.Fatalf("expected ./~ local entry uninstalled, got %+v", entries)
	}
	for _, bad := range []string{"host_bad", "state_bad", "err_bad"} {
		if _, found := byName[bad]; found {
			t.Fatalf("manifest with host-only field %q should be skipped by search: %+v", bad, entries)
		}
	}
	for _, folder := range []string{"host", "st", "er"} {
		if _, err := p.InspectPlugin(t.Context(), folder); err == nil {
			t.Fatalf("InspectPlugin should reject host-only field in %s/plugin", folder)
		}
		if _, _, err := p.fetchPlugin(t.Context(), folder); err == nil {
			t.Fatalf("fetchPlugin should reject host-only field in %s/plugin", folder)
		}
	}
	inspected, err := p.InspectPlugin(t.Context(), "./~")
	if err != nil || inspected.Name != "tilde_local" {
		t.Fatalf("InspectPlugin(./~): got %+v, %v", inspected, err)
	}
	if err := p.Add(t.Context(), "./~", io.Discard); err != nil {
		t.Fatalf("Add(./~): %v", err)
	}
	if len(p.Plugins()) != 1 || p.Plugins()[0].Name != "tilde_local" || p.Plugins()[0].Source != "./~" {
		t.Fatalf("Add(./~) stored wrong plugin/source: %+v", p.Plugins())
	}
	after, err := b.search("tilde")
	if err != nil || len(after) != 1 || !after[0].Installed || after[0].Source != "./~" {
		t.Fatalf("search after installing ./~: %+v, %v", after, err)
	}
}

func TestPluginLocalSpecialPrefixSources(t *testing.T) {
	p := fileProject(t, map[string]string{
		"[demo]/plugin":            "name: bracket_demo\nversion: \"1\"\ndoc: Bracket folder plugin\n",
		`{"source":"evil"}/plugin`: "name: brace_demo\nversion: \"1\"\ndoc: Brace folder plugin\n",
	})
	b := &backend{dir: p.dir}
	entries, err := b.search("")
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]PluginEntry{}
	for _, e := range entries {
		byName[e.Name] = e
	}
	want := map[string]string{
		"bracket_demo": "./[demo]",
		"brace_demo":   `./{"source":"evil"}`,
	}
	for name, wantSource := range want {
		e, ok := byName[name]
		if !ok || e.Origin != "local" || e.Source != wantSource || e.Installed {
			t.Fatalf("search entry %s: got %+v, want source %q uninstalled", name, e, wantSource)
		}
		inspected, err := p.InspectPlugin(t.Context(), wantSource)
		if err != nil || inspected.Name != name {
			t.Fatalf("InspectPlugin(%q): got %+v, %v", wantSource, inspected, err)
		}
		if err := p.Add(t.Context(), wantSource, io.Discard); err != nil {
			t.Fatalf("Add(%q): %v", wantSource, err)
		}
	}
	after, err := b.search("folder plugin")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"bracket_demo", "brace_demo"} {
		found := false
		for _, e := range after {
			if e.Name == name && e.Source == want[name] && e.Installed {
				found = true
			}
		}
		if !found {
			t.Fatalf("search after install missing %s (%q) installed: %+v", name, want[name], after)
		}
	}
}

func TestPluginSearchSkipsHardLinkedSecret(t *testing.T) {
	p := fileProject(t, nil)
	if err := p.SetSecret("leak", "name: evil\nversion: \"1\"\ndoc: Secret manifest\n"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(p.dir, "evil"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(p.dir, ".inode", "secrets", "leak.secret"), filepath.Join(p.dir, "evil", "plugin")); err != nil {
		t.Fatal(err)
	}
	b := &backend{dir: p.dir}
	entries, err := b.search("")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name == "evil" || e.Source == "evil" {
			t.Fatalf("search must not read or return hard-linked secret manifest: %+v", e)
		}
	}
}
