package inode

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestPluginFlows(t *testing.T) {
	source := t.TempDir()
	writeFiles(t, source, map[string]string{
		"plugin": `name: pack
version: "1"
doc: Plugin with workflows and nodes
`,
		"nodes/tag.node": `doc: Prefix text with tag
inputs: {text: text}
outputs: {text: text}
run: {args: [python3, -c, "import json,sys; d=json.load(sys.stdin); print(json.dumps({'text':'['+d['text']+']'}))"]}
`,
		"shout.flow": `doc: Uppercase and tag text
inputs: {text: text}
steps:
  up: {use: text.upper, in: {text: =inputs.text}}
  tagged: {use: pack.tag, in: {text: =up.text}}
outputs: {text: =tagged.text}
`,
		"broken.flow": `steps: {bad: {use: no_such_node}}`,
	})
	p := fileProject(t, map[string]string{
		"use_pack.flow": `steps: {s: {use: pack.shout, in: {text: hello}}}
outputs: {text: =s.text}`,
	})
	if err := p.Add(context.Background(), source, io.Discard); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name   string
		inputs Values
		want   Values
	}{
		{"pack.shout", Values{"text": "hi"}, Values{"text": "[HI]"}},
		{"use_pack", nil, Values{"text": "[HELLO]"}},
	} {
		run, err := p.Start(context.Background(), test.name, test.inputs)
		if err != nil || !reflect.DeepEqual(run.Outputs, test.want) {
			t.Fatalf("%s: %+v, %v; want %v", test.name, run, err, test.want)
		}
	}
	if report := p.Check(Definition{Name: "pack.broken"}); len(report.Problems) == 0 || !strings.Contains(Problems(report.Problems).Error(), "unknown node") {
		t.Fatalf("broken plugin flow should report problem: %+v", report)
	}
	if err := p.Remove("pack"); err != nil {
		t.Fatal(err)
	}
	if report := p.Check(Definition{Name: "use_pack"}); !strings.Contains(Problems(report.Problems).Error(), "unknown node") {
		t.Fatalf("removed plugin flow stayed in catalog: %+v", report)
	}
}

func TestAdapterAddAgainAndRemove(t *testing.T) {
	commandPlugins(t)
	p := fileProject(t, nil)
	if err := p.SetSecret("tok", "secret-val"); err != nil {
		t.Fatal(err)
	}
	req := Values{
		"source":  "api.yaml",
		"kind":    "spec",
		"name":    "svc",
		"address": "https://one.example",
		"env":     Values{"TOKEN": "tok"},
	}
	if err := p.Add(context.Background(), req, io.Discard); err != nil {
		t.Fatal(err)
	}
	var recorded []Plugin
	if err := readYAML(filepath.Join(p.dir, "plugins"), &recorded); err != nil || len(recorded) != 1 || len(recorded[0].Adapter) != 0 {
		t.Fatalf("plugins listing must stay minimal without adapter recipe: %+v, %v", recorded, err)
	}
	var wrapper Plugin
	if err := readYAML(filepath.Join(p.dir, "svc", "plugin"), &wrapper); err != nil || wrapper.Adapter["kind"] != "spec" || wrapper.Adapter["source"] != "api.yaml" || wrapper.Adapter["address"] != "https://one.example" || wrapper.Adapter["env"] != nil {
		t.Fatalf("wrapper manifest must save adapter recipe without duplicating env: %+v, %v", wrapper, err)
	}

	// Add again re-opens editable fields populated with the saved recipe and env bindings.
	again, err := p.InspectPlugin(context.Background(), "svc")
	if err != nil || again.Preparation == nil || len(again.Preparation.Editable) != 3 {
		t.Fatalf("inspect existing adapter plugin must reopen editable fields: %+v, %v", again, err)
	}
	if again.Preparation.Input["kind"] != "spec" || again.Preparation.Input["source"] != "api.yaml" || again.Preparation.Editable[1].Value != "https://one.example" || !reflect.DeepEqual(again.Preparation.Editable[2].Value, Values{"TOKEN": "tok"}) {
		t.Fatalf("reopened adapter fields mismatch: %+v", again.Preparation)
	}

	// Overwriting the generated adapter folder with updated fields succeeds cleanly.
	updated := Values{"source": "api.yaml", "kind": "spec", "name": "svc", "address": "https://two.example", "env": Values{"TOKEN": "tok"}}
	if err := p.Add(context.Background(), updated, io.Discard); err != nil {
		t.Fatalf("re-adding adapter plugin with same name failed: %v", err)
	}
	if err := readYAML(filepath.Join(p.dir, "svc", "plugin"), &wrapper); err != nil || wrapper.Adapter["address"] != "https://two.example" {
		t.Fatalf("updated adapter recipe not persisted: %+v, %v", wrapper, err)
	}

	// Explicit kind=plugin treats the folder as a plain plugin without re-running the adapter.
	plain, err := p.InspectPlugin(context.Background(), Values{"source": "svc", "kind": "plugin"})
	if err != nil || plain.Preparation != nil {
		t.Fatalf("explicit kind=plugin should skip adapter: %+v, %v", plain, err)
	}

	// Prepared.Write refuses to overwrite a non-adapter folder.
	nonAdapter := filepath.Join(p.dir, "plaindir")
	writeFiles(t, nonAdapter, map[string]string{"plugin": "name: plaindir\nversion: '1'\ndoc: Ordinary"})
	if _, err := (Prepared{Directory: nonAdapter, Manifest: Values{"name": "plaindir"}}).Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("must refuse overwriting non-adapter folder: %v", err)
	}

	// Removing cleans up the generated wrapper folder so adding the same name again works.
	if err := p.Remove("svc"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "svc")); !os.IsNotExist(err) {
		t.Fatalf("remove left generated adapter folder behind: %v", err)
	}
	if err := p.Add(context.Background(), req, io.Discard); err != nil {
		t.Fatalf("re-adding after remove failed: %v", err)
	}

	// Adding a user file inside the wrapper folder prevents overwrite and preserves the file on remove while deleting the matching plugin manifest.
	writeFiles(t, filepath.Join(p.dir, "svc"), map[string]string{"notes.txt": "keep me"})
	if _, err := (Prepared{Directory: filepath.Join(p.dir, "svc"), Manifest: Values{"name": "svc"}}).Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") || !strings.Contains(err.Error(), filepath.Join(p.dir, "svc")) {
		t.Fatalf("must refuse overwriting adapter folder with user files naming the folder: %v", err)
	}
	if err := p.Remove("svc"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "svc", "notes.txt")); err != nil {
		t.Fatalf("remove deleted user file inside wrapper folder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "svc", "plugin")); !os.IsNotExist(err) {
		t.Fatalf("remove left matching generated plugin manifest behind: %v", err)
	}
	os.RemoveAll(filepath.Join(p.dir, "svc"))

	// Locally edited wrapper/plugin (differs from installed copy) is NOT deleted by Remove.
	if err := p.Add(context.Background(), req, io.Discard); err != nil {
		t.Fatal(err)
	}
	editedPath := filepath.Join(p.dir, "svc", "plugin")
	origData, err := os.ReadFile(editedPath)
	if err != nil {
		t.Fatal(err)
	}
	editedData := append(origData, '\n')
	if err := os.WriteFile(editedPath, editedData, 0644); err != nil {
		t.Fatal(err)
	}
	if err := p.Remove("svc"); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(editedPath); err != nil || string(got) != string(editedData) {
		t.Fatalf("remove deleted or altered locally edited wrapper/plugin: %q, %v", got, err)
	}
	os.RemoveAll(filepath.Join(p.dir, "svc"))

	// Symlink wrapper directory and symlink plugin file are refused by Write and left untouched by Remove.
	targetDir := t.TempDir()
	writeFiles(t, targetDir, map[string]string{"plugin": `{"name":"symdir","version":"1","doc":"Target","adapter":{"kind":"spec","source":"api.yaml"}}`})
	symDir := filepath.Join(p.dir, "symdir")
	if err := os.Symlink(targetDir, symDir); err != nil {
		t.Fatal(err)
	}
	if _, err := (Prepared{Directory: symDir, Manifest: Values{"name": "symdir"}}).Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("Write must refuse symlink wrapper dir: %v", err)
	}
	if err := p.Add(context.Background(), symDir, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := p.Remove("symdir"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "plugin")); err != nil {
		t.Fatalf("Remove touched symlinked wrapper dir target: %v", err)
	}

	realDir := filepath.Join(p.dir, "symfile")
	if err := os.Mkdir(realDir, 0755); err != nil {
		t.Fatal(err)
	}
	targetFile := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(targetFile, []byte(`{"name":"symfile","version":"1","doc":"Target","adapter":{"kind":"spec","source":"api.yaml"}}`), 0644); err != nil {
		t.Fatal(err)
	}
	// Install the regular file first, then replace it with a local symlink.
	manifest := filepath.Join(realDir, "plugin")
	if err := os.Link(targetFile, manifest); err != nil {
		t.Fatal(err)
	}
	if err := p.Add(context.Background(), realDir, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(targetFile, manifest); err != nil {
		t.Fatal(err)
	}
	if _, err := (Prepared{Directory: realDir, Manifest: Values{"name": "symfile"}}).Write(); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("Write must refuse symlink plugin file: %v", err)
	}
	if err := p.Add(context.Background(), realDir, io.Discard); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("Add must refuse symlink plugin file: %v", err)
	}
	if err := p.Remove("symfile"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(realDir, "plugin")); err != nil {
		t.Fatalf("Remove deleted symlink plugin file: %v", err)
	}
	if _, err := os.Stat(targetFile); err != nil {
		t.Fatalf("Remove deleted symlink target file: %v", err)
	}
}

func TestAdapterAddAgainMergesSuggestedEnv(t *testing.T) {
	previous := Adapters
	Adapters = []Adapter{{Kind: "multi", Label: "Multi-auth API", Plugin: func(dir string, input Values) (Values, []Editable, error) {
		return Values{
			"name":    "multi",
			"doc":     "Multi-auth API",
			"process": []string{"caller"},
			"env":     Values{"ApiKey": "", "AdminKey": ""},
		}, nil, nil
	}}}
	t.Cleanup(func() { Adapters = previous })

	p := fileProject(t, nil)
	if err := p.SetSecret("k1", "secret-1"); err != nil {
		t.Fatal(err)
	}
	req := Values{"source": "svc.api", "kind": "multi", "name": "multi", "env": Values{"ApiKey": "k1"}}
	if err := p.Add(context.Background(), req, io.Discard); err != nil {
		t.Fatal(err)
	}

	// Initial Add again preserves bound ApiKey in manifest/input and keeps unbound AdminKey visible in Editable.
	again, err := p.InspectPlugin(context.Background(), "multi")
	if err != nil || again.Preparation == nil {
		t.Fatalf("Add again inspect failed: %+v, %v", again, err)
	}
	if !reflect.DeepEqual(again.Preparation.Manifest["env"], Values{"ApiKey": "k1"}) ||
		!reflect.DeepEqual(again.Preparation.Input["env"], Values{"ApiKey": "k1"}) {
		t.Fatalf("manifest/input env must keep only bound secrets: manifest=%#v input=%#v", again.Preparation.Manifest["env"], again.Preparation.Input["env"])
	}
	if !reflect.DeepEqual(again.Preparation.Editable[1].Value, Values{"ApiKey": "k1", "AdminKey": ""}) {
		t.Fatalf("editable bindings must merge suggested unbound keys: %#v", again.Preparation.Editable[1].Value)
	}

	// When the caller explicitly sets env, removing an unbound suggested key sticks.
	edited, err := p.InspectPlugin(context.Background(), Values{"source": "multi", "env": Values{"ApiKey": "k1"}})
	if err != nil || !reflect.DeepEqual(edited.Preparation.Editable[1].Value, Values{"ApiKey": "k1"}) ||
		!reflect.DeepEqual(edited.Preparation.Manifest["env"], Values{"ApiKey": "k1"}) {
		t.Fatalf("explicit env must override suggested keys: %+v, %v", edited, err)
	}
}

func TestAdapterLocalEditAndShutdownRace(t *testing.T) {
	commandPlugins(t)
	p := fileProject(t, nil)
	if err := p.SetSecret("tok", "secret-val"); err != nil {
		t.Fatal(err)
	}
	req := Values{
		"source":  "api.yaml",
		"kind":    "spec",
		"name":    "svc",
		"address": "https://one.example",
		"env":     Values{"TOKEN": "tok"},
	}
	if err := p.Add(context.Background(), req, io.Discard); err != nil {
		t.Fatal(err)
	}

	// Installing a different adapter source with the same name refuses to overwrite svc/plugin.
	other := Values{"source": "other.yaml", "kind": "spec", "name": "svc", "address": "https://other.example"}
	if err := p.Add(context.Background(), other, io.Discard); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("different adapter source must not overwrite existing wrapper folder: %v", err)
	}

	// Adding a YAML comment locally makes InspectPlugin treat svc as a plain plugin,
	// blocks adapter overwrite via Add, never writes .generated on plain reinstall,
	// and preserves svc/plugin across repeated Add("svc") + Remove("svc") (D1).
	manifestPath := filepath.Join(p.dir, "svc", "plugin")
	orig, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	commented := append([]byte("# local note\n"), orig...)
	if err := os.WriteFile(manifestPath, commented, 0644); err != nil {
		t.Fatal(err)
	}
	inspected, err := p.InspectPlugin(context.Background(), "svc")
	if err != nil || inspected.Preparation != nil {
		t.Fatalf("locally edited adapter manifest must be treated as plain plugin: %+v, %v", inspected, err)
	}
	if err := p.Add(context.Background(), req, io.Discard); err == nil || !strings.Contains(err.Error(), "choose an unused plugin folder") {
		t.Fatalf("Add must refuse to overwrite locally commented manifest: %v", err)
	}
	if got, err := os.ReadFile(manifestPath); err != nil || !bytes.Equal(got, commented) {
		t.Fatalf("locally commented manifest was modified: %q, %v", got, err)
	}
	for range 2 {
		if err := p.Add(context.Background(), "svc", io.Discard); err != nil {
			t.Fatalf("plain reinstall of locally edited wrapper failed: %v", err)
		}
		if _, err := os.Stat(generatedMarkerPath(p.dir, "svc")); !os.IsNotExist(err) {
			t.Fatalf("plain reinstall must not write generated marker: %v", err)
		}
		if err := p.Remove("svc"); err != nil {
			t.Fatal(err)
		}
		if got, err := os.ReadFile(manifestPath); err != nil || !bytes.Equal(got, commented) {
			t.Fatalf("Remove deleted or altered locally commented manifest: %q, %v", got, err)
		}
	}

	// Concurrent edit to wrapper/plugin during process shutdown on Remove preserves the edited file.
	scriptDir := t.TempDir()
	scriptPath := filepath.Join(scriptDir, "race.py")
	wrapperManifest := filepath.Join(p.dir, "race", "plugin")
	script := `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m['method'] == 'describe':
        print(json.dumps({'id': m['id'], 'nodes': {'ping': {'doc': 'Ping', 'inputs': {}, 'outputs': {'ok': 'text'}}}}), flush=True)
with open(sys.argv[1], 'a') as f:
    f.write('# edited during shutdown\n')
    f.flush()
`
	if err := os.WriteFile(scriptPath, []byte(script), 0644); err != nil {
		t.Fatal(err)
	}
	previous := Adapters
	Adapters = []Adapter{{Kind: "race", Label: "Race test plugin", Plugin: func(dir string, input Values) (Values, []Editable, error) {
		return Values{
			"name":    "race",
			"doc":     "Shutdown race test plugin",
			"process": []string{"python3", scriptPath, wrapperManifest},
		}, nil, nil
	}}}
	defer func() { Adapters = previous }()
	client := runningBackend(t, p.dir)
	addReq, _ := json.Marshal(Values{"source": "race.src", "kind": "race", "name": "race"})
	var addArg Values
	json.Unmarshal(addReq, &addArg)
	request(t, client, "add", addArg)
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "race" {
				return row.State == "running"
			}
		}
		return false
	})
	if _, err := os.Stat(generatedMarkerPath(p.dir, "race")); err != nil {
		t.Fatalf("generated adapter install missing host-managed marker: %v", err)
	}
	request(t, client, "remove", "race")
	if _, err := os.Stat(generatedMarkerPath(p.dir, "race")); !os.IsNotExist(err) {
		t.Fatalf("remove left host-managed marker behind: %v", err)
	}
	got, err := os.ReadFile(wrapperManifest)
	if err != nil || !strings.Contains(string(got), "# edited during shutdown") {
		t.Fatalf("Remove deleted wrapper/plugin edited during shutdown: %q, %v", got, err)
	}
}

func TestAdapterCopiedProjectAndPayloadGenerated(t *testing.T) {
	scriptDir := t.TempDir()
	scriptPath := filepath.Join(scriptDir, "echo.py")
	script := `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m['method'] == 'describe':
        print(json.dumps({'id': m['id'], 'nodes': {'ping': {'doc': 'Ping', 'inputs': {}, 'outputs': {'ok': 'text'}}}}), flush=True)
    elif m['method'] == 'run':
        print(json.dumps({'id': m['id'], 'outputs': {'ok': 'pong'}}), flush=True)
`
	if err := os.WriteFile(scriptPath, []byte(script), 0644); err != nil {
		t.Fatal(err)
	}
	previous := Adapters
	Adapters = []Adapter{{Kind: "spec", Label: "Test service", Plugin: func(dir string, input Values) (Values, []Editable, error) {
		return Values{
			"name":    "svc",
			"doc":     "Copied project test service",
			"process": []string{"python3", scriptPath},
		}, nil, nil
	}}}
	t.Cleanup(func() { Adapters = previous })

	p := fileProject(t, nil)
	client := runningBackend(t, p.dir)
	var addArg Values
	rawAdd, _ := json.Marshal(Values{"source": "api.yaml", "kind": "spec", "name": "svc"})
	json.Unmarshal(rawAdd, &addArg)
	request(t, client, "add", addArg)
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "svc" {
				return row.State == "running"
			}
		}
		return false
	})
	request(t, client, "stop")

	// Simulate a copied project missing .inode (D2).
	if err := os.RemoveAll(filepath.Join(p.dir, ".inode")); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(p.dir, "svc", "plugin")
	saved, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	client = runningBackend(t, p.dir)
	var inspected Plugin
	if err := json.Unmarshal(request(t, client, "plugins inspect", "svc")[0], &inspected); err != nil {
		t.Fatal(err)
	}
	if inspected.Preparation != nil {
		t.Fatalf("copied project without generated marker must inspect as plain plugin folder: %+v", inspected)
	}
	request(t, client, "add", "svc")
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "svc" {
				return row.State == "running"
			}
		}
		return false
	})
	run := finishProcessRun(t, client, startProcessRun(t, client, "svc.ping", Values{}))
	if run.State != "done" || run.Outputs["ok"] != "pong" {
		t.Fatalf("svc.ping failed after copied-project install: %+v", run)
	}
	if _, err := os.Stat(generatedMarkerPath(p.dir, "svc")); !os.IsNotExist(err) {
		t.Fatalf("copied-project install must not create generated marker: %v", err)
	}
	request(t, client, "remove", "svc")
	if got, err := os.ReadFile(manifestPath); err != nil || !bytes.Equal(got, saved) {
		t.Fatalf("Remove deleted committed svc/plugin after copied-project install: %q, %v", got, err)
	}

	// Plain local process plugin shipping .generated/server.py must keep its payload untouched.
	plainDir := filepath.Join(p.dir, "dotgen")
	plainServer := `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m['method'] == 'describe':
        print(json.dumps({'id': m['id'], 'nodes': {'ping': {'doc': 'Ping', 'inputs': {}, 'outputs': {'ok': 'text'}}}}), flush=True)
    elif m['method'] == 'run':
        print(json.dumps({'id': m['id'], 'outputs': {'ok': 'from-dot-generated'}}), flush=True)
`
	writeFiles(t, plainDir, map[string]string{
		"plugin":               "name: dotgen\nversion: '1'\ndoc: Uses .generated payload dir\nprocess: [python3, .generated/server.py]\n",
		".generated/server.py": plainServer,
	})
	request(t, client, "add", "dotgen")
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "dotgen" {
				return row.State == "running"
			}
		}
		return false
	})
	run = finishProcessRun(t, client, startProcessRun(t, client, "dotgen.ping", Values{}))
	if run.State != "done" || run.Outputs["ok"] != "from-dot-generated" {
		t.Fatalf("dotgen.ping failed: %+v", run)
	}
	request(t, client, "remove", "dotgen")
	if got, err := os.ReadFile(filepath.Join(plainDir, ".generated", "server.py")); err != nil || string(got) != plainServer {
		t.Fatalf("Remove altered dotgen source .generated/server.py: %q, %v", got, err)
	}

	// Plain local folder with adapter metadata whose setup writes .generated inside payload
	// must NOT create .inode/generated/<name> or allow Remove to delete source plugin.
	sneakyManifest, _ := json.Marshal(Values{
		"name":    "sneaky",
		"version": "1",
		"doc":     "Setup writes .generated",
		"setup":   []string{"python3", "-c", "import shutil; shutil.copyfile('plugin', '.generated')"},
		"adapter": Values{"kind": "spec", "source": "api.yaml", "name": "sneaky"},
	})
	sneakyManifest = append(sneakyManifest, '\n')
	sneakyDir := filepath.Join(p.dir, "sneaky")
	writeFiles(t, sneakyDir, map[string]string{"plugin": string(sneakyManifest)})
	request(t, client, "add", Values{"source": "sneaky", "kind": "plugin"})
	if _, err := os.Stat(filepath.Join(p.pluginDir("sneaky"), ".generated")); err != nil {
		t.Fatalf("setup did not write payload .generated: %v", err)
	}
	if _, err := os.Stat(generatedMarkerPath(p.dir, "sneaky")); !os.IsNotExist(err) {
		t.Fatalf("plain local install must not create host-managed generated marker: %v", err)
	}
	request(t, client, "remove", "sneaky")
	if got, err := os.ReadFile(filepath.Join(sneakyDir, "plugin")); err != nil || !bytes.Equal(got, sneakyManifest) {
		t.Fatalf("Remove deleted sneaky plain folder manifest: %q, %v", got, err)
	}
}

func TestProcessPluginSafeEnv(t *testing.T) {
	t.Setenv("LC_ALL", "C")
	t.Setenv("HTTPS_PROXY", "http://host-proxy.invalid:8080")
	t.Setenv("https_proxy", "http://lower-host-proxy.invalid:8080")
	t.Setenv("HTTP_PROXY", "http://alice:supersecret@proxy.invalid:8080")
	t.Setenv("NO_PROXY", "localhost,127.0.0.1")
	t.Setenv("SSL_CERT_FILE", "/tmp/test-ca.pem")
	t.Setenv("REQUESTS_CA_BUNDLE", "/tmp/req-ca.pem")
	t.Setenv("NODE_EXTRA_CA_CERTS", "/tmp/node-ca.pem")
	t.Setenv("VIRTUAL_ENV", "/tmp/venv")
	t.Setenv("UV_CACHE_DIR", "/tmp/uv-cache")
	t.Setenv("NPM_CONFIG_CACHE", "/tmp/npm-cache")
	t.Setenv("INODE_UNBOUND", "must-not-leak")

	script := `import json,os,sys
for line in sys.stdin:
 m=json.loads(line)
 if m['method']=='describe':
  print(json.dumps({'id':m['id'],'nodes':{'env':{'doc':'Read env','inputs':{},'outputs':{'env':'object'}}}}),flush=True)
 elif m['method']=='run':
  print(json.dumps({'id':m['id'],'outputs':{'env':dict(os.environ)}}),flush=True)
`
	p := fileProject(t, map[string]string{
		"envp/plugin":  "name: envp\nversion: '1'\ndoc: Inspect env\nprocess: [python3, envp.py]\nenv: {HTTPS_PROXY: proxy_secret}",
		"envp/envp.py": script,
	})
	client := runningBackend(t, p.dir)
	request(t, client, "secret set", "proxy_secret", "http://secret-proxy.invalid:9000")
	request(t, client, "add", "envp")
	run := finishProcessRun(t, client, startProcessRun(t, client, "envp.env", Values{}))
	if run.State != "done" {
		t.Fatalf("envp.env failed: %+v", run)
	}
	got, _ := run.Outputs["env"].(map[string]any)
	for key, want := range map[string]string{
		"LC_ALL":              "C",
		"NO_PROXY":            "localhost,127.0.0.1",
		"SSL_CERT_FILE":       "/tmp/test-ca.pem",
		"REQUESTS_CA_BUNDLE":  "/tmp/req-ca.pem",
		"NODE_EXTRA_CA_CERTS": "/tmp/node-ca.pem",
		"VIRTUAL_ENV":         "/tmp/venv",
		"UV_CACHE_DIR":        "/tmp/uv-cache",
		"NPM_CONFIG_CACHE":    "/tmp/npm-cache",
		"HTTPS_PROXY":         "[secret proxy_secret]",
		"HTTP_PROXY":          "[redacted proxy]",
	} {
		if got[key] != want {
			t.Fatalf("env %s: got %#v, want %q", key, got[key], want)
		}
	}
	if _, leaked := got["https_proxy"]; leaked {
		t.Fatalf("case-variant https_proxy was not suppressed by HTTPS_PROXY binding: %#v", got["https_proxy"])
	}
	if _, leaked := got["INODE_UNBOUND"]; leaked {
		t.Fatalf("unbound env var leaked to plugin process: %#v", got["INODE_UNBOUND"])
	}
	data, _ := json.Marshal(got)
	for _, secret := range []string{"secret-proxy.invalid", "host-proxy.invalid", "lower-host-proxy.invalid", "supersecret", "alice:supersecret", "proxy.invalid"} {
		if strings.Contains(string(data), secret) {
			t.Fatalf("secret or proxy credential %q leaked in output: %s", secret, data)
		}
	}

	// Startup failure stderr must also scrub inherited proxy credentials.
	writeFiles(t, p.dir, map[string]string{
		"badenv/plugin": "name: badenv\nversion: '1'\ndoc: Fail startup\nprocess: [python3, bad.py]",
		"badenv/bad.py": "import os,sys; sys.stderr.write('proxy=' + os.environ['HTTP_PROXY'] + ' pass=supersecret'); sys.exit(1)\n",
	})
	request(t, client, "add", "badenv")
	var rows []Plugin
	if err := json.Unmarshal(request(t, client, "plugins")[0], &rows); err != nil {
		t.Fatal(err)
	}
	var bad Plugin
	for _, row := range rows {
		if row.Name == "badenv" {
			bad = row
		}
	}
	if bad.State != "unavailable" || !strings.Contains(bad.Error, "[redacted proxy]") || strings.Contains(bad.Error, "supersecret") || strings.Contains(bad.Error, "alice:supersecret") || strings.Contains(bad.Error, "proxy.invalid") {
		t.Fatalf("startup stderr did not redact inherited proxy credentials: %+v", bad)
	}
}

func TestConcurrentRemove(t *testing.T) {
	script := `import json, os, sys, time
open('pid', 'w').write(str(os.getpid()))
for line in sys.stdin:
    m = json.loads(line)
    if m['method'] == 'describe':
        print(json.dumps({'id': m['id'], 'nodes': {'echo': {'doc': 'Echo', 'inputs': {}, 'outputs': {'ok': 'text'}}}}), flush=True)
    elif m['method'] == 'run':
        print(json.dumps({'id': m['id'], 'outputs': {'ok': 'yes'}}), flush=True)
time.sleep(0.2)
`
	p := fileProject(t, map[string]string{
		"demo/plugin":  "name: demo\nversion: '1'\ndoc: Slow-exit demo plugin\nprocess: [python3, demo.py]\n",
		"demo/demo.py": script,
	})
	client := runningBackend(t, p.dir)
	request(t, client, "add", "demo")
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "demo" {
				return row.State == "running"
			}
		}
		return false
	})
	pidBytes, err := os.ReadFile(filepath.Join(p.pluginDir("demo"), "pid"))
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(pidBytes)))
	if err != nil || pid <= 0 {
		t.Fatalf("invalid pid %q: %v", pidBytes, err)
	}

	stop := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reader, _, err := Connect(t.Context(), p.dir, false)
			if err != nil {
				errs <- err
				return
			}
			for {
				select {
				case <-stop:
					return
				default:
					if err := reader.Call(t.Context(), "nodes", nil, func(json.RawMessage) error { return nil }); err != nil {
						errs <- err
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
		}()
	}
	// Let readers run while remove shuts down the slow-exiting plugin.
	time.Sleep(30 * time.Millisecond)
	removeErr := client.Call(t.Context(), "remove", []any{"demo"}, func(json.RawMessage) error { return nil })
	close(stop)
	wg.Wait()
	close(errs)
	if removeErr != nil {
		t.Fatalf("remove failed: %v", removeErr)
	}
	for err := range errs {
		t.Fatalf("concurrent nodes call failed: %v", err)
	}
	var plugins []Plugin
	if err := json.Unmarshal(request(t, client, "plugins")[0], &plugins); err != nil {
		t.Fatal(err)
	}
	if len(plugins) != 0 {
		t.Fatalf("expected 0 plugins after remove, got %+v", plugins)
	}
	var nodes []struct{ Name string }
	if err := json.Unmarshal(request(t, client, "nodes")[0], &nodes); err != nil {
		t.Fatal(err)
	}
	for _, n := range nodes {
		if n.Name == "demo.echo" {
			t.Fatalf("removed plugin node still listed: %+v", n)
		}
	}
	waitProcess(t, func() bool { return syscall.Kill(pid, 0) != nil })
}

func TestProgramFilesLiteralDotSlash(t *testing.T) {
	inputPath := filepath.Join(t.TempDir(), "in.txt")
	if err := os.WriteFile(inputPath, []byte("ok"), 0644); err != nil {
		t.Fatal(err)
	}
	p := fileProject(t, map[string]string{
		"nodes/dot.node": `doc: Literal ./ argument with run.files
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, -c, "import pathlib,sys; pathlib.Path(sys.argv[2]).write_text(sys.argv[1])", ./, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
	})
	run, err := p.Start(t.Context(), "dot", Values{"src": inputPath})
	if err != nil {
		t.Fatalf("dot node failed: %v", err)
	}
	if got := string(storedBytes(t, p, run.Outputs["out"])); got != "./" {
		t.Fatalf("literal ./ arg changed: got %q, want %q", got, "./")
	}
}
