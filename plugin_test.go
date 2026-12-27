package inode

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func pluginFolder(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "a plugin's $folder")
	if err := os.CopyFS(dir, os.DirFS("examples/tiny_plugin")); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, dir, map[string]string{"plugin": `name: tiny
version: "1"
doc: Add a short greeting
accesses: [Reads and writes its own greeting file.]
setup: [python3, "setup count.py"]
`, "setup count.py": "from pathlib import Path\nwith open('setup_count', 'a') as f: f.write('x')\nPath('nodes/greeting.txt').write_text('hi')\n"})
	return dir
}

func TestPluginNestedDestinationIdentity(t *testing.T) {
	local := t.TempDir()
	writeFiles(t, local, map[string]string{"sub/mounted/marker": "must not be copied"})
	mounted, err := os.Stat(filepath.Join(local, "sub", "mounted"))
	if err != nil {
		t.Fatal(err)
	}
	other, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	source := os.DirFS(local).(fs.ReadLinkFS)
	for _, src := range []pluginSourceFS{{source, mounted, other}, {source, other, mounted}} {
		stage := t.TempDir()
		if err := os.CopyFS(stage, src); err != errRecursivePlugin {
			t.Fatalf("accepted nested destination: %v", err)
		}
		if _, err := os.Stat(filepath.Join(stage, "sub", "mounted", "marker")); !os.IsNotExist(err) {
			t.Fatalf("descended into destination: %v", err)
		}
	}
}

func TestPluginAncestorIdentity(t *testing.T) {
	p := fileProject(t, nil)
	for _, dir := range []string{filepath.Dir(p.dir), p.dir, filepath.Join(p.dir, ".inode"), p.pluginDir("")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(dir, alias); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(alias)
		if err != nil {
			t.Fatal(err)
		}
		if err := checkPluginAncestors(info, p.pluginDir("")); err != errRecursivePlugin {
			t.Fatalf("accepted alias of %q: %v", dir, err)
		}
	}
}

func TestPluginRejectsRecursiveSources(t *testing.T) {
	p := fileProject(t, nil)
	reject := func(source string) {
		t.Helper()
		for _, install := range []bool{false, true} {
			var err error
			if install {
				err = p.Add(t.Context(), source, io.Discard)
			} else {
				_, err = p.InspectPlugin(t.Context(), source)
			}
			if err == nil || !strings.Contains(err.Error(), "plugin folder") {
				t.Fatalf("source %q, install %v: %v", source, install, err)
			}
		}
	}
	for _, source := range []string{"", " \t ", ".", ".."} {
		reject(source)
	}
	if _, err := os.Stat(p.pluginDir("")); !os.IsNotExist(err) {
		t.Fatalf("staged a recursive source: %v", err)
	}
	if err := os.MkdirAll(p.pluginDir(""), 0700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{p.dir, filepath.Dir(p.dir), filepath.Join(p.dir, ".inode"), p.pluginDir("")} {
		link := filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(path, link); err != nil {
			t.Fatal(err)
		}
		reject(link)
		if _, _, err := p.fetchPlugin(t.Context(), link); err == nil || !strings.Contains(err.Error(), "plugin folder") {
			t.Fatalf("staging alias of %q: %v", path, err)
		}
	}
	if entries, err := os.ReadDir(p.pluginDir("")); err != nil || len(entries) != 0 {
		t.Fatalf("staging leftovers: %v, %v", entries, err)
	}
}

func TestInspectPlugin(t *testing.T) {
	source := pluginFolder(t)
	dir := t.TempDir()
	client := runningBackend(t, dir)
	var plugin Plugin
	if err := json.Unmarshal(request(t, client, "plugins inspect", source)[0], &plugin); err != nil {
		t.Fatal(err)
	}
	if plugin.Name != "tiny" || plugin.Version != "1" || plugin.Doc != "Add a short greeting" || len(plugin.Accesses) != 1 {
		t.Fatalf("inspection: %+v", plugin)
	}
	if _, err := os.Stat(filepath.Join(dir, "plugins")); !os.IsNotExist(err) {
		t.Fatal("inspection changed the listing")
	}
	if _, err := os.Stat(filepath.Join(source, "setup_count")); !os.IsNotExist(err) {
		t.Fatal("inspection ran setup")
	}
	p, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, source, map[string]string{"plugin": "name: tiny\ndoc: hi"})
	if _, err := p.InspectPlugin(context.Background(), source); err == nil || !strings.Contains(err.Error(), "version") {
		t.Fatalf("invalid inspection: %v", err)
	}
	if entries, err := os.ReadDir(filepath.Join(dir, ".inode", "plugins")); err != nil || len(entries) != 0 {
		t.Fatalf("inspection left a staged or installed plugin: %v, %v", entries, err)
	}
}

func TestPluginFolder(t *testing.T) {
	source := pluginFolder(t)
	p := fileProject(t, map[string]string{
		"greet.flow": "steps: {greet: {use: tiny.greet, in: {name: cat}}}\noutputs: {text: =greet.text}",
	})
	var out bytes.Buffer
	for range 2 {
		if err := p.Add(context.Background(), source, &out); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.Contains(out.String(), "tiny\t1") || !strings.Contains(out.String(), "Reads and writes its own greeting file.") {
		t.Fatalf("missing disclosure: %s", &out)
	}
	installed := p.pluginDir("tiny")
	count, err := os.ReadFile(filepath.Join(installed, "setup_count"))
	if err != nil || string(count) != "x" {
		t.Fatalf("setup must run once, in the installed folder: %q, %v", count, err)
	}
	if _, err := os.Stat(filepath.Join(source, "setup_count")); !os.IsNotExist(err) {
		t.Fatal("setup ran in the source folder")
	}
	plugins := p.Plugins()
	if len(plugins) != 1 || plugins[0].Name != "tiny" || plugins[0].Version != "1" || plugins[0].State != "installed" || filepath.IsAbs(plugins[0].Source) || filepath.Join(p.dir, plugins[0].Source) != source {
		t.Fatalf("plugin list: %+v", plugins)
	}
	var recorded []Plugin
	if err := readYAML(filepath.Join(p.dir, "plugins"), &recorded); err != nil || len(recorded) != 1 || recorded[0].Doc != "" || recorded[0].Setup != nil || len(recorded[0].Accesses) != 0 {
		t.Fatalf("shared file must contain only name, version and source: %+v, %v", recorded, err)
	}
	for _, test := range []struct {
		name   string
		inputs Values
		want   Values
	}{
		{"tiny.greet", Values{"name": "cat"}, Values{"text": "hi cat"}},
		{"greet", nil, Values{"text": "hi cat"}},
		{"map", Values{"over": []any{"a", "b"}, "do": "tiny.greet"}, Values{"result": []any{"hi a", "hi b"}}},
	} {
		run, err := p.Start(context.Background(), test.name, test.inputs)
		if err != nil || !reflect.DeepEqual(run.Outputs, test.want) {
			t.Fatalf("%s: %+v, %v; want %v", test.name, run, err, test.want)
		}
	}
	if err := p.Remove("tiny"); err != nil {
		t.Fatal(err)
	}
	if len(p.Plugins()) != 0 {
		t.Fatal("remove kept the project record")
	}
	if _, err := os.Stat(installed); !os.IsNotExist(err) {
		t.Fatalf("remove kept the installed folder: %v", err)
	}
	if report := p.Check(Definition{Name: "greet"}); !strings.Contains(Problems(report.Problems).Error(), "unknown node") {
		t.Fatalf("remove kept the node in the catalog: %+v", report)
	}
	if err := p.Remove("tiny"); err == nil {
		t.Fatal("removing an unknown plugin succeeded")
	}
}

func TestMissingPlugin(t *testing.T) {
	p := fileProject(t, map[string]string{"greet.flow": "steps: {greet: {use: tiny.greet, in: {name: cat}}}"})
	source := "../a plugin's $(touch marker)"
	if err := p.savePlugins([]Plugin{{Name: "tiny", Version: "1", Source: source}}); err != nil {
		t.Fatal(err)
	}
	p, err := Open(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	if plugins := p.Plugins(); len(plugins) != 1 || plugins[0].State == "installed" {
		t.Fatalf("missing plugin not listed: %+v", plugins)
	}
	report := p.Check(Definition{Name: "greet"})
	if len(report.Problems) != 1 || report.Problems[0].Step != "greet/greet" || report.Problems[0].Input != "use" || !strings.Contains(report.Problems[0].Message, "listed but not installed") || !strings.Contains(report.Problems[0].Message, "inode add "+source) {
		t.Fatalf("missing-plugin diagnosis: %+v", report)
	}
	if run, err := p.Start(context.Background(), "greet", nil); err == nil || run != nil {
		t.Fatalf("missing plugin started: %+v, %v", run, err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, ".inode")); !os.IsNotExist(err) {
		t.Fatal("checking a copied project installed something")
	}
	if _, err := p.Start(context.Background(), "text.upper", Values{"text": "hi"}); err != nil {
		t.Fatal(err)
	}
	if err := p.Remove("tiny"); err != nil {
		t.Fatal(err)
	}
}

func TestPluginGit(t *testing.T) {
	repo := pluginFolder(t)
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.name=iNode test", "-c", "user.email=test@example.invalid"}, args...)...)
		cmd.Dir = repo
		if data, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s, %v", args, data, err)
		}
	}
	git("init")
	git("add", ".")
	git("commit", "-m", "one")
	git("tag", "one")
	p := project(t, nil)
	head := (&url.URL{Scheme: "file", Path: repo}).String()
	inspected, err := p.InspectPlugin(t.Context(), head)
	if err != nil || !strings.HasPrefix(inspected.Revision, "git:") || len(inspected.Revision) != 44 {
		t.Fatalf("revision: %v, %v", inspected, err)
	}
	writeFiles(t, repo, map[string]string{"plugin": "name: tiny\nversion: '2'\ndoc: New version"})
	git("add", ".")
	git("commit", "-m", "two")
	writeFiles(t, repo, map[string]string{"untracked": "not installed"})
	source := (&url.URL{Scheme: "file", Path: repo, Fragment: "one"}).String()
	if err := p.Add(t.Context(), Values{"source": head, "revision": inspected.Revision}, io.Discard); err == nil || !strings.Contains(err.Error(), "inspect it again") {
		t.Fatalf("moved HEAD: %v", err)
	}
	if err := p.Add(context.Background(), Values{"source": source, "revision": inspected.Revision}, io.Discard); err != nil {
		t.Fatal(err)
	}
	plugins := p.Plugins()
	if len(plugins) != 1 || plugins[0].Version != "1" || plugins[0].Source != source || plugins[0].State != "installed" {
		t.Fatalf("git ref or source was lost: %+v", plugins)
	}
	if _, err := os.Stat(filepath.Join(p.pluginDir("tiny"), "untracked")); !os.IsNotExist(err) {
		t.Fatal("git installation copied the working tree")
	}
	run, err := p.Start(context.Background(), "tiny.greet", Values{"name": "cat"})
	if err != nil || run.Outputs["text"] != "hi cat" {
		t.Fatalf("cloned node: %+v, %v", run, err)
	}
}

func TestFailedSetupAndReinstall(t *testing.T) {
	source := pluginFolder(t)
	manifest, err := os.ReadFile(filepath.Join(source, "plugin"))
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, source, map[string]string{"plugin": strings.Replace(string(manifest), `[python3, "setup count.py"]`, "python3 fail.py", 1), "fail.py": "import sys\nsys.stderr.write('broken')\nsys.exit(1)\n"})
	p := project(t, nil)
	var out bytes.Buffer
	if err := p.Add(context.Background(), source, &out); err == nil || !strings.Contains(err.Error(), "broken") || !strings.Contains(out.String(), "Accesses:") {
		t.Fatalf("failed setup: %s, %v", &out, err)
	}
	if _, err := os.Stat(p.pluginDir("tiny")); !os.IsNotExist(err) {
		t.Fatal("failed setup left an installation")
	}
	if _, err := os.Stat(filepath.Join(p.dir, "plugins")); !os.IsNotExist(err) {
		t.Fatal("failed setup recorded the plugin")
	}
	writeFiles(t, source, map[string]string{"plugin": string(manifest)})
	if err := p.Add(context.Background(), source, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(p.pluginDir("tiny")); err != nil {
		t.Fatal(err)
	}
	p, err = Open(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, source, map[string]string{"plugin": strings.Replace(string(manifest), `version: "1"`, `version: "2"`, 1)})
	if err := p.Add(context.Background(), source, io.Discard); err != nil || p.Plugins()[0].State != "installed" || p.Plugins()[0].Version != "2" {
		t.Fatalf("explicit add did not replace the listed version: %+v, %v", p.Plugins(), err)
	}
	writeFiles(t, source, map[string]string{"plugin": string(manifest)})
	if err := p.Add(context.Background(), source, io.Discard); err != nil || p.Plugins()[0].State != "installed" {
		t.Fatalf("explicit reinstall: %v", err)
	}
}

func TestPluginNames(t *testing.T) {
	for _, name := range []string{"../elsewhere", "/elsewhere", "", "a.b"} {
		source := t.TempDir()
		writeFiles(t, source, map[string]string{"plugin": "name: '" + name + "'\nversion: '1'\ndoc: Bad"})
		p := project(t, nil)
		if err := p.Add(context.Background(), source, io.Discard); err == nil || !strings.Contains(err.Error(), "rename plugin") {
			t.Fatalf("invalid plugin name %q: %v", name, err)
		}
	}
}

func TestPluginSetupArguments(t *testing.T) {
	for _, setup := range []any{"echo hi; touch marker", "echo $(touch marker)"} {
		data, err := json.Marshal(Plugin{Name: "tiny", Version: "1", Doc: "Test setup", Setup: setup})
		if err != nil {
			t.Fatal(err)
		}
		source := t.TempDir()
		writeFiles(t, source, map[string]string{"plugin": string(data)})
		p := project(t, nil)
		if _, err := p.InspectPlugin(t.Context(), source); err == nil || !strings.Contains(err.Error(), "/plugin: setup:") || !strings.Contains(err.Error(), "argument list") {
			t.Fatalf("unsafe setup: %v", err)
		}
	}
	// Setup lists preserve the same literal characters as node arguments.
	source := pluginFolder(t)
	value := "space ' \"; $(touch marker)\n"
	data, err := json.Marshal(Plugin{Name: "tiny", Version: "1", Doc: "Test setup", Setup: []any{"python3", "setup.py", value}})
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, source, map[string]string{"plugin": string(data), "setup.py": "from pathlib import Path\nimport sys\nPath('received').write_text(sys.argv[1])\n"})
	p := project(t, nil)
	if err := p.Add(t.Context(), source, io.Discard); err != nil {
		t.Fatal(err)
	}
	received, err := os.ReadFile(filepath.Join(p.pluginDir("tiny"), "received"))
	if err != nil || string(received) != value {
		t.Fatalf("setup argument: %q, %v", received, err)
	}
	if _, err := os.Stat(filepath.Join(p.pluginDir("tiny"), "marker")); !os.IsNotExist(err) {
		t.Fatal("setup argument was executed")
	}
}

func TestProgramExamples(t *testing.T) {
	dir := t.TempDir()
	for _, folder := range []string{"nodes", "tiny_plugin"} {
		if err := os.CopyFS(filepath.Join(dir, folder), os.DirFS(filepath.Join("examples", folder))); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"count_text.flow", "plugin_greeting.flow", "plugins"} {
		data, err := os.ReadFile(filepath.Join("examples", name))
		if err != nil {
			t.Fatal(err)
		}
		writeFiles(t, dir, map[string]string{name: string(data)})
	}
	p, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Add(context.Background(), "tiny_plugin", io.Discard); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name string
		want Values
	}{
		{"count_text", Values{"count": float64(2)}}, {"plugin_greeting", Values{"text": "hi cat"}},
	} {
		run, err := p.Start(context.Background(), test.name, nil)
		if err != nil || !reflect.DeepEqual(run.Outputs, test.want) {
			t.Fatalf("%s: %+v, %v", test.name, run, err)
		}
	}
}

func TestPluginPinnedRevision(t *testing.T) {
	p := project(t, nil)
	source := pluginFolder(t)
	if err := os.Symlink("plugin", filepath.Join(source, "link")); err != nil {
		t.Fatal(err)
	}
	inspected, err := p.InspectPlugin(t.Context(), source)
	if err != nil || !strings.HasPrefix(inspected.Revision, "sha256:") || len(inspected.Revision) != 71 {
		t.Fatalf("tree: %+v %v", inspected, err)
	}
	request := Values{"source": source, "revision": inspected.Revision}
	script := filepath.Join(source, "setup count.py")
	for _, change := range []func() error{
		func() error { return os.Chmod(script, 0755) },
		func() error {
			if err := os.Remove(filepath.Join(source, "link")); err != nil {
				return err
			}
			return os.Symlink("nodes", filepath.Join(source, "link"))
		},
		func() error { return os.WriteFile(script, []byte("print(2)"), 0755) },
	} {
		if err := change(); err != nil {
			t.Fatal(err)
		}
		if err := p.Add(t.Context(), request, io.Discard); err == nil || !strings.Contains(err.Error(), "inspect it again") {
			t.Fatalf("changed source: %v", err)
		}
		updated, err := p.InspectPlugin(t.Context(), source)
		if err != nil {
			t.Fatal(err)
		}
		request["revision"] = updated.Revision
	}
	if err := p.Add(t.Context(), request, io.Discard); err != nil {
		t.Fatal(err)
	}
	commandPlugins(t)
	adapter := Values{"source": "api.yaml", "name": "svc", "address": "here"}
	draft, err := p.InspectPlugin(t.Context(), adapter)
	if err != nil || !strings.HasPrefix(draft.Revision, "manifest:sha256:") {
		t.Fatalf("draft: %v %v", draft, err)
	}
	adapter["revision"] = draft.Revision
	adapter["address"] = "away"
	if err := p.Add(t.Context(), adapter, io.Discard); err == nil || !strings.Contains(err.Error(), "inspect it again") {
		t.Fatalf("changed draft: %v", err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "svc")); !os.IsNotExist(err) {
		t.Fatal("mismatched draft left wrapper")
	}
	adapter["address"] = "here"
	if err := p.Add(t.Context(), adapter, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, ok := p.plugins[1].Adapter["revision"]; ok {
		t.Fatal("pin persisted in recipe")
	}
}

func TestPluginReplacementRollback(t *testing.T) {
	if os.Geteuid() == 0 {
		runPermissionProbe(t)
		return
	}
	p, original := generatedSpec(t)
	old := p.plugins
	registry := filepath.Join(p.dir, "plugins")
	stored, err := os.ReadFile(registry)
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.pluginDir("svc"), map[string]string{"keep": "old"})
	prepare := Adapters[0].Plugin
	var setup string
	Adapters[0].Plugin = func(dir string, input Values) (Values, []Editable, error) {
		manifest, fields, err := prepare(dir, input)
		if setup != "" {
			manifest["setup"] = []string{"python3", "-c", setup}
		}
		return manifest, fields, err
	}
	for _, test := range []struct{ name, script, want string }{
		{"setup", "raise SystemExit(1)", "setup"},
		{"readonly", `import os; os.mkdir("locked"); open("locked/payload","w").close(); os.chmod("locked",0o500); raise SystemExit(1)`, "setup"},
		{"linked", `import os; os.rename("plugin","original"); os.symlink("original","plugin")`, "manifest after"},
		{"changed", `import json; p=json.load(open("plugin")); p["doc"]="changed"; json.dump(p,open("plugin","w"))`, "manifest changed"},
		{"invalid", `open("plugin","w").write("[")`, "manifest after"},
		{"registry", "", "plugins"},
	} {
		t.Run(test.name, func(t *testing.T) {
			setup = test.script
			if test.name == "registry" {
				if err := os.Rename(registry, registry+".saved"); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(registry, 0700); err != nil {
					t.Fatal(err)
				}
			}
			for _, name := range []string{"svc", "fresh"} {
				request := Values{"source": "api.yaml", "name": name, "address": "new"}
				inspected, err := p.InspectPlugin(t.Context(), request)
				if err != nil {
					t.Fatal(err)
				}
				request["revision"] = inspected.Revision
				if err := p.Add(t.Context(), request, io.Discard); err == nil || !strings.Contains(err.Error(), test.want) {
					t.Fatalf("replacement: %v", err)
				}
			}
			if test.name == "registry" {
				if err := os.Remove(registry); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(registry+".saved", registry); err != nil {
					t.Fatal(err)
				}
			}
			if !same(p.plugins, old) {
				t.Fatal("changed live registry")
			}
			for file, want := range map[string][]byte{
				registry: stored, filepath.Join(p.dir, "svc", "plugin"): original, generatedMarkerPath(p.dir, "svc"): original,
				filepath.Join(p.pluginDir("svc"), "plugin"): original, filepath.Join(p.pluginDir("svc"), "keep"): []byte("old"),
			} {
				if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, want) {
					t.Fatalf("lost %s: %q %v", file, got, err)
				}
			}
			for _, path := range []string{p.pluginDir("fresh"), generatedMarkerPath(p.dir, "fresh"), filepath.Join(p.dir, "fresh")} {
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Fatalf("unexpected %s: %v", path, err)
				}
			}
			for _, dir := range []string{"plugins", "generated"} {
				entries, err := os.ReadDir(filepath.Join(p.dir, ".inode", dir))
				if err != nil || len(entries) != 1 || entries[0].Name() != "svc" {
					t.Fatalf("leftovers: %v, %v", entries, err)
				}
			}
		})
	}
}

func TestPluginSymlinkManifest(t *testing.T) {
	p := project(t, nil)
	dir := pluginFolder(t)
	before, err := p.InspectPlugin(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "plugin")
	external := filepath.Join(t.TempDir(), "manifest")
	if err := os.Rename(path, external); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, path); err != nil {
		t.Fatal(err)
	}
	if _, err := p.InspectPlugin(t.Context(), dir); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("inspect: %v", err)
	}
	marker := filepath.Join(p.dir, "unreviewed")
	data, err := json.Marshal(Values{"name": "tiny", "version": "1", "doc": "changed", "setup": []string{"touch", marker}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(external, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, source := range []any{dir, Values{"source": dir, "revision": before.Revision}} {
		if err := p.Add(t.Context(), source, io.Discard); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("add: %v", err)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("ran external manifest setup")
	}
}
