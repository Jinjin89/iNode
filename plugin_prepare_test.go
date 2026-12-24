package inode

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode"
)

func generatedMarkerPath(dir, name string) string {
	return filepath.Join(dir, ".inode", "generated", name)
}

func (p Prepared) markerPath() string {
	return generatedMarkerPath(filepath.Dir(p.Directory), filepath.Base(p.Directory))
}

func commandPlugins(t *testing.T) {
	t.Helper()
	previous := Adapters
	Adapters = []Adapter{{Kind: "spec", Label: "Service description", Plugin: func(dir string, input Values) (Values, []Editable, error) {
		source := input["source"].(string)
		if !strings.HasSuffix(source, ".yaml") {
			if input["kind"] != nil {
				return nil, nil, fmt.Errorf("supply a .yaml description")
			}
			return nil, nil, nil
		}
		address, _ := input["address"].(string)
		return Values{"name": source, "doc": "Calls from " + source, "process": []string{"caller", source, address}, "env": Values{"TOKEN": ""}}, []Editable{{Name: "address", Label: "Address", Kind: "text", Value: address}}, nil
	}}, {Kind: "command", Label: "Tool server command", Plugin: func(dir string, input Values) (Values, []Editable, error) {
		source := input["source"].(string)
		if input["kind"] == nil && !strings.ContainsFunc(source, unicode.IsSpace) {
			return nil, nil, nil
		}
		args, err := SplitCommand(source)
		if err != nil {
			return nil, nil, err
		}
		return Values{"name": args[0], "doc": "Tools from " + args[0], "process": append([]string{"bridge", "--"}, args...)}, nil, nil
	}}}
	t.Cleanup(func() { Adapters = previous })
}

func TestAdapterSources(t *testing.T) {
	commandPlugins(t)
	dir := t.TempDir()
	for _, source := range []string{"api.yaml", "my api.yaml"} {
		draft, err := prepareSource(dir, source)
		if err != nil || draft.Input["kind"] != "spec" || len(draft.Editable) != 3 || draft.Editable[1].Name != "address" || draft.Manifest["env"] != nil || !reflect.DeepEqual(draft.Editable[2].Value, Values{"TOKEN": ""}) {
			t.Fatalf("the first adapter certain of a source drafts it, with its own field and suggested bindings: %+v, %v", draft, err)
		}
	}
	edited, err := prepareSource(dir, Values{"source": "api.yaml", "kind": "spec", "address": "=here", "env": Values{"TOKEN": "stored"}})
	if err != nil || edited.Manifest["name"] != "api-yaml" || !reflect.DeepEqual(edited.Manifest["process"], []string{"caller", "api.yaml", "==here"}) || !reflect.DeepEqual(edited.Manifest["env"], Values{"TOKEN": "stored"}) {
		t.Fatalf("edited adapter field: %+v, %v", edited, err)
	}
	unsure, err := prepareSource(dir, "word")
	if err != nil || unsure.Manifest != nil || !reflect.DeepEqual(unsure.Editable[0].Choices, map[string]string{"plugin": "Plugin folder or git URL", "spec": "Service description", "command": "Tool server command"}) {
		t.Fatalf("a source no adapter is certain of must ask: %+v, %v", unsure, err)
	}
	if plugin, err := prepareSource(dir, Values{"source": "api.yaml", "kind": "plugin"}); err != nil || len(plugin.Editable) != 0 {
		t.Fatalf("a chosen plugin is not offered to adapters: %+v, %v", plugin, err)
	}
	for _, source := range []string{"git@host:api.yaml", "ssh://host/api.yaml", "file:///api.yaml", "https://host/api.yaml#v1.git"} {
		if address, err := prepareSource(dir, source); err != nil || len(address.Editable) != 0 {
			t.Fatalf("a source that reads as a git address is not offered to adapters: %+v, %v", address, err)
		}
	}
	if _, err := prepareSource(dir, Values{"source": "word", "kind": "spec"}); err == nil || !strings.Contains(err.Error(), "supply a .yaml") {
		t.Fatalf("the chosen adapter must explain: %v", err)
	}
	if _, err := prepareSource(dir, Values{"source": "word", "kind": "other"}); err == nil || !strings.Contains(err.Error(), "listed source types") {
		t.Fatalf("unknown kind: %v", err)
	}
}

func TestCommandPreparation(t *testing.T) {
	commandPlugins(t)
	dir := t.TempDir()
	home := filepath.Join(dir, "a home")
	t.Setenv("HOME", home)
	for _, test := range []struct {
		line    string
		want    []string
		problem string
	}{
		{`python3 "a server.py" '' 'a;b' ~/docs`, []string{"python3", "a server.py", "", "a;b", filepath.Join(home, "docs")}, ""},
		{`tool a\ b "a'b"`, []string{"tool", "a b", "a'b"}, ""},
		{`tool x | other`, nil, "shell operators"},
		{`tool "$(touch marker)"`, nil, "substitution"},
		{`tool 'unfinished`, nil, "quoted word"},
	} {
		args, err := SplitCommand(test.line)
		if test.problem != "" {
			if err == nil || !strings.Contains(err.Error(), test.problem) {
				t.Fatalf("%s: %v", test.line, err)
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(args, test.want) {
			t.Fatalf("%s: %q, %v", test.line, args, err)
		}
	}
	draft, err := prepareSource(dir, `my.runner -y @tools/server-filesystem ~/docs`)
	if err != nil || draft.Manifest["name"] != "my-runner" || draft.Directory != filepath.Join(dir, "my-runner") {
		t.Fatalf("draft: %+v, %v", draft, err)
	}
	if _, err := os.Stat(draft.Directory); !os.IsNotExist(err) {
		t.Fatal("inspection materialized a plugin")
	}
	args := draft.Manifest["process"].([]string)
	if args[0] != "bridge" || args[1] != "--" || args[len(args)-1] != filepath.Join(home, "docs") {
		t.Fatalf("argv: %q", args)
	}
	bare, err := prepareSource(dir, "filesystem")
	if err != nil || len(bare.Editable[0].Choices) != 3 || bare.Manifest != nil {
		t.Fatalf("bare source must ask: %+v, %v", bare, err)
	}
	for _, source := range []string{"https://example.invalid/tools", "ssh://host/tools.git#main", "git@host:tools", "file:///tmp/repo"} {
		prepared, err := prepareSource(dir, source)
		if err != nil || len(prepared.Editable) != 0 || prepared.Input["source"] != source {
			t.Fatalf("git source: %+v, %v", prepared, err)
		}
	}
	for _, source := range []string{"tool https://example.invalid", "tool\thttps://example.invalid", "tool repository.git"} {
		prepared, err := prepareSource(dir, source)
		if err != nil || prepared.Manifest == nil {
			t.Fatalf("command arguments must not classify the whole source: %+v, %v", prepared, err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "a folder"), 0755); err != nil {
		t.Fatal(err)
	}
	overlap, err := prepareSource(dir, "a folder")
	if err != nil || overlap.Manifest != nil || overlap.Input["source"] != filepath.Join(dir, "a folder") {
		t.Fatalf("existing folder must stay a plugin: %+v, %v", overlap, err)
	}
	explicit, err := prepareSource(dir, Values{"source": "a folder", "kind": "plugin"})
	if err != nil || explicit.Manifest != nil || explicit.Input["source"] != filepath.Join(dir, "a folder") {
		t.Fatalf("explicit folder: %+v, %v", explicit, err)
	}
	choice, err := prepareSource(dir, Values{"source": "server", "kind": "command", "name": "edited", "env": Values{"API_KEY": "stored"}})
	if err != nil || choice.Manifest["name"] != "edited" {
		t.Fatalf("edited: %+v, %v", choice, err)
	}
	folder, err := choice.Write()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(folder, "plugin"))
	if err != nil || !json.Valid(data) || !strings.Contains(string(data), "stored") {
		t.Fatalf("manifest: %s, %v", data, err)
	}
	if _, err := choice.Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("expected unused-folder refusal before install, got %v", err)
	}
	if err := os.MkdirAll(choice.WorkingDir, 0755); err != nil {
		t.Fatal(err)
	}
	// Having only WorkingDir/plugin or WorkingDir/.generated (without .inode/generated/<name>) must still refuse overwrite.
	if err := os.WriteFile(filepath.Join(choice.WorkingDir, "plugin"), data, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(choice.WorkingDir, ".generated"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := choice.Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("expected unused-folder refusal without host-managed marker, got %v", err)
	}
	marker := choice.markerPath()
	if err := os.MkdirAll(filepath.Dir(marker), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(marker, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := choice.Write(); err != nil {
		t.Fatalf("overwriting installed generated adapter folder failed: %v", err)
	}
	data, err = os.ReadFile(filepath.Join(folder, "plugin"))
	if err != nil || !json.Valid(data) || !strings.Contains(string(data), "stored") {
		t.Fatalf("manifest after overwrite: %s, %v", data, err)
	}
	if err := os.WriteFile(filepath.Join(folder, "notes.txt"), []byte("keep"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := choice.Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("expected unused-folder refusal for non-adapter folder, got %v", err)
	}
}

func TestSharedQuotedCommands(t *testing.T) {
	home := filepath.Join(t.TempDir(), "a home")
	t.Setenv("HOME", home)
	line := `python3 'probe.py' '' 'two words' ~/docs 'a;b'`
	want := []any{"python3", "probe.py", "", "two words", filepath.Join(home, "docs"), "a;b"}
	for _, key := range []string{"setup", "process"} {
		plugin := Plugin{Name: "quoted", Version: "1"}
		if key == "setup" {
			plugin.Setup = line
		} else {
			plugin.Process = line
		}
		if err := plugin.validate(); err != nil {
			t.Fatal(err)
		}
		value := plugin.Process
		if key == "setup" {
			value = plugin.Setup
		}
		args, err := argumentList(value, key)
		if err != nil || !reflect.DeepEqual(args, want) {
			t.Fatalf("%s: %q, %v", key, args, err)
		}
	}
	p := describedProgram(t, Values{"run": line, "outputs": Values{"args": "list of text"}}, "import json,sys\njson.dump({'args':sys.argv[1:]},sys.stdout)\n")
	run, err := p.Start(t.Context(), "probe", nil)
	if err != nil || !reflect.DeepEqual(run.Outputs["args"], want[2:]) {
		t.Fatalf("quoted node execution: %+v, %v", run, err)
	}
}

func TestAdapterSameRecipeByKindAndStarterEscape(t *testing.T) {
	commandPlugins(t)
	dir := t.TempDir()
	// "./server arg" wrapper must refuse overwrite by bare "server arg".
	dotSlash, err := prepareSource(dir, Values{"source": "./server arg", "kind": "command", "name": "srv"})
	if err != nil {
		t.Fatal(err)
	}
	_, written, err := dotSlash.write()
	if err != nil {
		t.Fatal(err)
	}
	marker := dotSlash.markerPath()
	if err := os.MkdirAll(filepath.Dir(marker), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(marker, written, 0600); err != nil {
		t.Fatal(err)
	}
	bare, err := prepareSource(dir, Values{"source": "server arg", "kind": "command", "name": "srv"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bare.Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("expected ./server arg wrapper to refuse overwrite by server arg, got %v", err)
	}
	// Re-inspecting an adapter whose source was ./starter:api.yaml keeps the escaped local source.
	spec, err := prepareSource(dir, Values{"source": "./starter:api.yaml", "kind": "spec", "name": "local_spec"})
	if err != nil {
		t.Fatal(err)
	}
	_, specBytes, err := spec.write()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(spec.markerPath(), specBytes, 0600); err != nil {
		t.Fatal(err)
	}
	reinspected, err := prepareSource(dir, "local_spec")
	if err != nil || reinspected.Input["source"] != "./starter:api.yaml" || reinspected.Input["kind"] != "spec" {
		t.Fatalf("re-inspect ./starter:api.yaml lost escape: %+v, %v", reinspected, err)
	}
	if EscapeLocalSource("~", false) != "./~" || EscapeLocalSource("~/a", false) != "./~/a" || EscapeLocalSource("starter:x", false) != "./starter:x" || EscapeLocalSource("[demo]", false) != "./[demo]" || EscapeLocalSource(`{"x":1}`, false) != `./{"x":1}` || EscapeLocalSource("server", true) != "./server" || EscapeLocalSource("server", false) != "server" || EscapeLocalSource(".", true) != "." {
		t.Fatal("EscapeLocalSource contract mismatch")
	}
}

func TestAdapterLegacyAbsCommandAndCommandTextUnicode(t *testing.T) {
	commandPlugins(t)
	dir := t.TempDir()
	absSource := filepath.Join(dir, "server") + " --demo"
	legacy, err := prepareSource(dir, Values{"source": absSource, "kind": "command", "name": "leg"})
	if err != nil {
		t.Fatal(err)
	}
	_, written, err := legacy.write()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(legacy.markerPath()), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy.markerPath(), written, 0600); err != nil {
		t.Fatal(err)
	}
	// Re-adding with portable ./server --demo matches legacy /abs/dir/server --demo.
	rel, err := prepareSource(dir, Values{"source": "./server --demo", "kind": "command", "name": "leg"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rel.Write(); err != nil {
		t.Fatalf("expected legacy absolute command wrapper to accept ./server --demo: %v", err)
	}
	// Re-adding with PATH server --demo must still be rejected.
	pathCmd, err := prepareSource(dir, Values{"source": "server --demo", "kind": "command", "name": "leg"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pathCmd.Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("expected legacy absolute command wrapper to reject PATH server --demo, got %v", err)
	}

	// CommandText -> SplitCommand round-trips NBSP (U+00A0), quotes, and empty string.
	args := []any{"./my\u00a0server", "arg\u00a01", "quote's", ""}
	got, err := SplitCommand(CommandText(args))
	want := []string{"./my\u00a0server", "arg\u00a01", "quote's", ""}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("CommandText round-trip failed: text=%q got=%#v want=%#v err=%v", CommandText(args), got, want, err)
	}
}

func TestSameAdapterSourceBackslashOnUnix(t *testing.T) {
	if os.PathSeparator != '/' {
		t.Skip("Unix path separator test")
	}
	dir := t.TempDir()
	// Quote so SplitCommand preserves a literal backslash in argv[0].
	bare := `'my\tool'`
	rel := `'./my\tool'`
	abs := "'" + filepath.Join(dir, `my\tool`) + "'"
	if sameAdapterSource(dir, "command", bare, rel) {
		t.Fatal("expected bare my\\tool (PATH) != ./my\\tool (local) on Unix")
	}
	if sameAdapterSource(dir, "command", bare, abs) {
		t.Fatal("expected bare my\\tool (PATH) != /abs/dir/my\\tool on Unix")
	}
	if !sameAdapterSource(dir, "command", rel, abs) {
		t.Fatal("expected ./my\\tool == /abs/dir/my\\tool on Unix")
	}
}

func TestPreserveGeneratedMarkerOnPluginReinstall(t *testing.T) {
	commandPlugins(t)
	p := fileProject(t, nil)
	addSpec := func() {
		t.Helper()
		if err := p.Add(t.Context(), Values{"source": "api.yaml", "kind": "spec", "name": "edited"}, io.Discard); err != nil {
			t.Fatal(err)
		}
	}
	marker := generatedMarkerPath(p.dir, "edited")
	wrapper := filepath.Join(p.dir, "edited", "plugin")

	// Reinstalling an unmodified wrapper with kind: "plugin" preserves the marker.
	addSpec()
	wantMarker, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Add(t.Context(), Values{"source": "edited", "kind": "plugin"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	gotMarker, err := os.ReadFile(marker)
	if err != nil || !bytes.Equal(gotMarker, wantMarker) {
		t.Fatalf("expected marker preserved after unmodified kind=plugin reinstall: err=%v", err)
	}
	inspected, err := p.InspectPlugin(t.Context(), "edited")
	if err != nil || inspected.Preparation == nil || inspected.Preparation.Input["kind"] != "spec" {
		t.Fatalf("expected InspectPlugin(edited) to reopen adapter form: %+v, %v", inspected, err)
	}
	if err := p.Remove("edited"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "edited")); !os.IsNotExist(err) {
		t.Fatalf("expected Remove(edited) to remove unmodified wrapper folder: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("expected Remove(edited) to remove marker: %v", err)
	}

	// Reinstalling from another directory must NOT preserve the marker.
	addSpec()
	writeFiles(t, p.dir, map[string]string{"other/plugin": string(wantMarker)})
	if err := p.Add(t.Context(), Values{"source": "other", "kind": "plugin"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("marker must not be preserved when reinstalling from another folder: %v", err)
	}

	// Reinstalling after editing <name>/plugin must NOT preserve the marker.
	if err := p.Remove("edited"); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(p.dir, "edited")); err != nil {
		t.Fatal(err)
	}
	addSpec()
	if err := os.WriteFile(wrapper, append(bytes.Clone(wantMarker), '\n'), 0644); err != nil {
		t.Fatal(err)
	}
	if err := p.Add(t.Context(), Values{"source": "edited", "kind": "plugin"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("marker must not be preserved after local edit to wrapper manifest: %v", err)
	}
}

func generatedSpec(t *testing.T) (*Project, []byte) {
	t.Helper()
	commandPlugins(t)
	p := fileProject(t, nil)
	if err := p.Add(t.Context(), Values{"source": "api.yaml", "kind": "spec", "name": "svc"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(generatedMarkerPath(p.dir, "svc"))
	if err != nil {
		t.Fatal(err)
	}
	return p, data
}

func TestGeneratedMarkerRejectsSymlinksAndHardLinks(t *testing.T) {
	for _, alias := range []string{"symlink marker", "hardlink marker", "linked backup", "symlink generated dir"} {
		t.Run(alias, func(t *testing.T) {
			p, data := generatedSpec(t)
			wrapper := filepath.Join(p.dir, "svc", "plugin")
			marker := generatedMarkerPath(p.dir, "svc")
			edited := "# my edits\n" + string(data)
			writeFiles(t, p.dir, map[string]string{"svc/plugin": edited})
			if err := os.Remove(marker); err != nil {
				t.Fatal(err)
			}
			var err error
			switch alias {
			case "symlink marker":
				err = os.Symlink("../../svc/plugin", marker)
			case "hardlink marker":
				err = os.Link(wrapper, marker)
			case "linked backup":
				writeFiles(t, p.dir, map[string]string{"backup": edited})
				err = os.Link(filepath.Join(p.dir, "backup"), marker)
			case "symlink generated dir":
				outside := t.TempDir()
				writeFiles(t, outside, map[string]string{"svc": edited})
				if err := os.Remove(filepath.Dir(marker)); err != nil {
					t.Fatal(err)
				}
				err = os.Symlink(outside, filepath.Dir(marker))
			}
			if err != nil {
				t.Fatal(err)
			}
			if got, err := p.InspectPlugin(t.Context(), "svc"); err != nil || got.Preparation != nil {
				t.Fatalf("aliased marker reopened adapter form: %+v, %v", got, err)
			}
			if err := p.Add(t.Context(), Values{"source": "api.yaml", "kind": "spec", "name": "svc"}, io.Discard); err == nil {
				t.Fatal("aliased marker authorized adapter overwrite")
			}
			if alias != "linked backup" {
				if err := p.Add(t.Context(), Values{"source": "svc", "kind": "plugin"}, io.Discard); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Lstat(marker); alias != "symlink generated dir" && !os.IsNotExist(err) {
					t.Fatalf("reinstall promoted aliased marker: %v", err)
				}
			}
			if err := p.Remove("svc"); err != nil {
				t.Fatal(err)
			}
			if got, err := os.ReadFile(wrapper); err != nil || string(got) != edited {
				t.Fatalf("edited wrapper lost: %q, %v", got, err)
			}
			if alias == "symlink generated dir" {
				if got, err := os.ReadFile(marker); err != nil || string(got) != edited {
					t.Fatalf("changed external marker: %q, %v", got, err)
				}
			}
		})
	}
}

func TestGeneratedMarkerWriteAndRemove(t *testing.T) {
	for _, parent := range []string{".inode", ".inode/generated"} {
		t.Run(parent, func(t *testing.T) {
			dir, outside := t.TempDir(), t.TempDir()
			if err := writeGeneratedMarker(dir, "svc", []byte("keep")); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, parent)
			if err := os.Rename(path, filepath.Join(outside, "moved")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(outside, "moved"), path); err != nil {
				t.Fatal(err)
			}
			if err := writeGeneratedMarker(dir, "svc", []byte("replace")); err == nil {
				t.Fatal("marker write followed a symlink")
			}
			if err := removeGeneratedMarker(dir, "svc"); err != nil {
				t.Fatal(err)
			}
			if got, err := os.ReadFile(generatedMarkerPath(dir, "svc")); err != nil || string(got) != "keep" {
				t.Fatalf("external marker changed: %q, %v", got, err)
			}
		})
	}
}

func TestLinkedPrivateFolderRefusesPluginChanges(t *testing.T) {
	p, original := generatedSpec(t)
	private := filepath.Join(p.dir, ".inode")
	moved := filepath.Join(t.TempDir(), "private")
	if err := os.Rename(private, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(moved, private); err != nil {
		t.Fatal(err)
	}
	refused := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), ".inode is a symbolic link") {
			t.Fatalf("expected an explanation of the linked folder, got %v", err)
		}
	}
	_, err := p.InspectPlugin(t.Context(), "svc")
	refused(err)
	refused(p.Add(t.Context(), Values{"source": "api.yaml", "kind": "spec", "name": "newsvc"}, io.Discard))
	refused(p.Remove("svc"))
	if _, err := os.Lstat(filepath.Join(p.dir, "newsvc")); !os.IsNotExist(err) {
		t.Fatal("refused install left a wrapper")
	}
	for _, path := range []string{filepath.Join(p.dir, "svc", "plugin"), filepath.Join(moved, "generated", "svc"), filepath.Join(moved, "plugins", "svc", "plugin")} {
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, original) {
			t.Fatalf("changed %q on refusal: %v", path, err)
		}
	}
}

func TestAdapterMarkerBelongsToOneFolder(t *testing.T) {
	p, data := generatedSpec(t)
	for _, folder := range []string{"copy", "nested/svc"} {
		writeFiles(t, p.dir, map[string]string{folder + "/plugin": string(data)})
		if got, err := p.InspectPlugin(t.Context(), folder); err != nil || got.Preparation != nil {
			t.Errorf("copied folder %q reopened svc: %+v, %v", folder, got, err)
		}
	}
	// A matching pair moved from another name cannot authorize replacement.
	writeFiles(t, p.dir, map[string]string{"other/plugin": string(data), ".inode/generated/other": string(data)})
	req := Values{"source": "api.yaml", "kind": "spec", "name": "other"}
	if err := p.Add(t.Context(), req, io.Discard); err == nil {
		t.Fatal("overwrote a different wrapper")
	}
}

func TestPluginStoreAliasKeepsWrapper(t *testing.T) {
	for _, op := range []string{"reinstall", "remove"} {
		t.Run(op, func(t *testing.T) {
			p, data := generatedSpec(t)
			wrapper := filepath.Join(p.dir, "svc", "plugin")
			edited := "# local\n" + string(data)
			writeFiles(t, p.dir, map[string]string{"svc/plugin": edited, "svc/notes": "keep"})
			if err := os.Rename(p.pluginDir(""), p.pluginDir("")+".old"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("..", p.pluginDir("")); err != nil {
				t.Fatal(err)
			}
			var err error
			if op == "remove" {
				err = p.Remove("svc")
			} else {
				err = p.Add(t.Context(), Values{"kind": "plugin", "source": "svc"}, io.Discard)
			}
			if err == nil {
				t.Error("accepted a symlink to the project as the installed plugin store")
			}
			if got, err := os.ReadFile(wrapper); err != nil || string(got) != edited {
				t.Fatalf("edited wrapper lost: %v", err)
			}
		})
	}
}

func TestAdapterSourceWithSymlinkParent(t *testing.T) {
	p, original := generatedSpec(t)
	outside := t.TempDir()
	writeFiles(t, outside, map[string]string{"child/note": "keep", "svc/plugin": string(original)})
	if err := os.Symlink(filepath.Join(outside, "child"), filepath.Join(p.dir, "link")); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.dir, map[string]string{"api.yaml": "local"})
	writeFiles(t, outside, map[string]string{"api.yaml": "outside"})
	other := p.dir + "/link/../api.yaml"
	if err := p.Add(t.Context(), Values{"source": other, "kind": "spec", "name": "svc"}, io.Discard); err == nil {
		t.Fatal("a different spec with the same cleaned path overwrote svc")
	}
	source := p.dir + "/link/../svc"
	if got, err := p.InspectPlugin(t.Context(), source); err != nil || got.Preparation != nil {
		t.Errorf("another folder reopened the project wrapper: %+v, %v", got, err)
	}
	if err := p.Add(t.Context(), Values{"source": source, "kind": "plugin"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := p.Remove("svc"); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(p.dir, "svc", "plugin")); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("unrelated project wrapper lost: %v", err)
	}
}
