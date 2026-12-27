package inode

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestWorkflowRemove(t *testing.T) {
	for _, content := range []string{"outputs: {text: ok}", "["} {
		p := project(t, map[string]string{
			"target": content,
			"other":  "steps: {s: {use: text.upper, in: {text: target}}}",
		})
		client := runningBackend(t, p.dir)
		v := p.nodes["target"].Version
		check := func(basedOn, kind string) {
			t.Helper()
			err := client.Call(t.Context(), "workflow remove", []any{"target", basedOn}, nil)
			if issue, ok := err.(*CallError); !ok || issue.Kind != kind {
				t.Fatalf("version %q: got %v, want %s", basedOn, err, kind)
			}
		}
		check("", "conflict")
		check("stale", "conflict")
		request(t, client, "workflow remove", "target.flow", v)
		if _, err := os.Stat(filepath.Join(p.dir, "target.flow")); !os.IsNotExist(err) {
			t.Fatalf("target still present: %v", err)
		}
		check(v, "conflict")
		check("", "not_found")
	}
}

func TestWorkflowRemoveExactFilename(t *testing.T) {
	const content = "outputs: {text: ok}"
	for remove, keep := range map[string]string{"x.flow": "x.flow.flow", "x.flow.flow": "x.flow", "x": "x.flow.flow"} {
		t.Run(remove, func(t *testing.T) {
			p := project(t, map[string]string{"x": content, "x.flow": content})
			b := &backend{triggers: &triggerService{}}
			if err := b.removeWorkflow(p, remove, version([]byte(content))); err != nil {
				t.Fatal(err)
			}
			if data, err := os.ReadFile(filepath.Join(p.dir, keep)); err != nil || string(data) != content {
				t.Fatalf("changed %s: %q, %v", keep, data, err)
			}
			if _, err := os.Stat(filepath.Join(p.dir, strings.TrimSuffix(remove, ".flow")+".flow")); !os.IsNotExist(err) {
				t.Fatalf("did not remove %s: %v", remove, err)
			}
		})
	}
}

func TestWorkflowRemoveAndTriggerSaveRecheckVersion(t *testing.T) {
	for _, path := range []string{"target.flow", "triggers/clock.flow"} {
		for _, change := range []string{"edit", "remove", "symlink"} {
			t.Run(path+"/"+change, func(t *testing.T) {
				const original = "steps: {}"
				const external = "doc: external"
				p := fileProject(t, map[string]string{path: original, "copy": original})
				b := &backend{triggers: &triggerService{}}
				file := filepath.Join(p.dir, path)
				b.beforeDefinitionChange = func() {
					if change == "edit" {
						writeFiles(t, p.dir, map[string]string{path: external})
						return
					}
					if err := os.Remove(file); err != nil {
						t.Fatal(err)
					}
					if change == "symlink" {
						if err := os.Symlink(filepath.Join(p.dir, "copy"), file); err != nil {
							t.Fatal(err)
						}
					}
				}
				v := version([]byte(original))
				var err error
				if path == "target.flow" {
					err = b.removeWorkflow(p, path, v)
				} else {
					flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "hi"})
					_, err = b.saveTrigger(p, "clock", v, flow)
				}
				if err == nil || errorReply(err).Kind != "conflict" {
					t.Fatalf("expected conflict, got %v", err)
				}
				switch change {
				case "edit":
					if data, err := os.ReadFile(file); err != nil || string(data) != external {
						t.Fatalf("lost external edit: %q, %v", data, err)
					}
				case "remove":
					if _, err := os.Lstat(file); !os.IsNotExist(err) {
						t.Fatalf("recreated file: %v", err)
					}
				case "symlink":
					if _, err := os.Readlink(file); err != nil {
						t.Fatal(err)
					}
				}
			})
		}
	}
}

func TestWorkflowRemoveUnknownSignature(t *testing.T) {
	for _, step := range []string{
		"{use: helper, in: {do: {use: target}}}",
		"{use: pack.runner, in: {do: target}}",
		"{use: text.upper, in: {do: target}}",
		"{use: retry, in: {do: {use: helper, in: {do: target}}}}",
	} {
		for path, body := range map[string]string{
			"other.flow":          "steps: {one: " + step + "}",
			"triggers/clock.flow": "steps: {event: {use: schedule.every, in: {interval: 60}}, run: " + step + "}",
		} {
			p := fileProject(t, map[string]string{"target.flow": "outputs: {text: ok}", path: body})
			b := &backend{triggers: &triggerService{}}
			err := b.removeWorkflow(p, "target", p.nodes["target"].Version)
			if err == nil || !strings.Contains(err.Error(), "cannot verify references") {
				t.Fatalf("%s %s: %v", path, step, err)
			}
		}
	}
}

func TestWorkflowRemoveRestoredQueueSignature(t *testing.T) {
	const wrapper = "inputs: {do: node() gives text}\nsteps: {s: {use: choose, in: {if: true, then: =inputs.do, else: =inputs.do}}}"
	p := project(t, map[string]string{"target": "outputs: {text: hi}", "wrapper": wrapper})
	b := &backend{ctx: t.Context(), dir: p.dir, active: map[string]*activeRun{}, runs: map[string]Record{}}
	if err := b.openTriggers(p, nil); err != nil {
		t.Fatal(err)
	}
	flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "wrapper", Values{"do": "target"})
	name, err := b.addTrigger(p, flow)
	if err != nil {
		t.Fatal(err)
	}
	plan, tree, err := p.triggerPlan(name, &flow)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.triggers.accept(t.Context(), p, name, plan, tree, Values{"time": "now"}, nil); err != nil {
		t.Fatal(err)
	}
	rows, err := b.triggerList(p)
	if err != nil || len(rows) != 1 || rows[0].Waiting != 1 {
		t.Fatalf("trigger: %+v, %v", rows, err)
	}
	other := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "new"})
	if _, err := b.saveTrigger(p, name, rows[0].Version, other); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(p.dir, "wrapper.flow")); err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, p.dir)
	waitTrigger(t, client, name, func(row Trigger) bool { return row.Waiting == 1 })
	remove := func() error {
		return client.Call(t.Context(), "workflow remove", []any{"target", p.nodes["target"].Version}, nil)
	}
	if err := remove(); err == nil || !strings.Contains(err.Error(), "cannot verify") {
		t.Fatalf("missing wrapper: %v", err)
	}
	writeFiles(t, p.dir, map[string]string{"wrapper.flow": wrapper})
	if err := remove(); err == nil || !strings.Contains(err.Error(), "used by waiting run") {
		t.Fatalf("restored wrapper: %v", err)
	}
	head, _ := b.triggers.nextEvent(name)
	if err := os.Remove(p.runFile(head.ID)); err != nil {
		t.Fatal(err)
	}
	if err := remove(); err == nil || !strings.Contains(err.Error(), "cannot verify") {
		t.Fatalf("missing queued record: %v", err)
	}
	request(t, client, "trigger clear", name)
	if err := remove(); err != nil {
		t.Fatal(err)
	}
}

func TestWorkflowRemoveOnlyRoot(t *testing.T) {
	const content = "outputs: {text: ok}"
	p := fileProject(t, map[string]string{
		"nodes/local.node":   "doc: Test\nrun: [echo]",
		"local.flow":         content,
		"text.upper.flow":    content,
		"nodes/program.node": "doc: Test\nrun: [echo]",
		"pack/plugin":        "name: pack\ndoc: Test\nversion: '1'",
		"pack/inside.flow":   content,
		"source":             content,
	})
	if err := p.Add(t.Context(), "pack", io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("source", filepath.Join(p.dir, "link.flow")); err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, p.dir)
	for _, name := range []string{"local", "text.upper", "text.words", "program", "pack.inside", "pack/inside", "link", "../source", ""} {
		if err := client.Call(t.Context(), "workflow remove", []any{name, version([]byte(content))}, nil); err == nil {
			t.Fatalf("removed %q", name)
		}
	}
	for _, file := range []string{"link.flow", "local.flow", "text.upper.flow", "nodes/program.node", "pack/inside.flow"} {
		if _, err := os.Lstat(filepath.Join(p.dir, file)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestWorkflowRemoveReferences(t *testing.T) {
	for _, test := range []struct{ name, file, definition, reason string }{
		{"step", "other.flow", "steps: {s: {use: target.flow}}", "other"},
		{"inline", "other.flow", "steps: {s: {use: {steps: {i: {use: target}}}}}", "other"},
		{"box", "other.flow", "steps: {s: {use: retry, in: {times: 1, do: target.flow}}}", "other"},
		{"capture", "other.flow", "steps: {s: {use: retry, in: {times: 1, do: {use: map, in: {do: {use: target}}}}}}", "other"},
		{"workflow default", "other.flow", "inputs: {v: {type: list of node() gives text, default: [target]}}", "other"},
		{"program default", "nodes/other.node", "doc: Test\ninputs: {v: {type: node() gives text, default: {use: target.flow}}}\nrun: [echo]", "other"},
		{"trigger", "triggers/clock.flow", "steps: {event: {use: schedule.every, in: {interval: 60}}, run: {use: target.flow, after: [event]}}", "clock"},
		{"broken trigger", "triggers/clock.flow", "[", "clock"},
		{"broken flow", "other.flow", "[", "other"},
		{"broken program", "nodes/other.node", "[", "other"},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := fileProject(t, map[string]string{"target.flow": "outputs: {text: ok}", test.file: test.definition})
			client := runningBackend(t, p.dir)
			reject := func() {
				t.Helper()
				err := client.Call(t.Context(), "workflow remove", []any{"target", p.nodes["target"].Version}, nil)
				if err == nil || !strings.Contains(err.Error(), test.reason) || strings.Contains(err.Error(), "cannot verify") != strings.HasPrefix(test.name, "broken") {
					t.Fatalf("remove despite %s: %v", test.name, err)
				}
			}
			reject()
			if test.name == "trigger" {
				request(t, client, "trigger on", "clock")
				reject()
				writeFiles(t, p.dir, map[string]string{test.file: strings.Replace(test.definition, "target.flow", "text.upper, in: {text: hi}", 1)})
				reject() // The listener still holds its original plan.
				request(t, client, "trigger off", "clock")
			}
			if err := os.Remove(filepath.Join(p.dir, test.file)); err != nil {
				t.Fatal(err)
			}
			request(t, client, "workflow remove", "target", p.nodes["target"].Version)
		})
	}
}

func TestWorkflowRemoveWaitingTrigger(t *testing.T) {
	p := project(t, map[string]string{"target": "outputs: {text: hi}"})
	b := &backend{dir: p.dir, ctx: t.Context(), active: map[string]*activeRun{}, runs: map[string]Record{}}
	if err := b.openTriggers(p, nil); err != nil {
		t.Fatal(err)
	}
	for _, flow := range []Workflow{
		triggerFlow("schedule.every", Values{"interval": 60.0}, "target", nil),
		triggerFlow("schedule.every", Values{"interval": 60.0}, "retry", Values{"times": 1.0, "do": "target.flow"}),
	} {
		plan, tree, err := p.triggerPlan("clock", &flow)
		if err != nil {
			t.Fatal(err)
		}
		if err := b.triggers.accept(t.Context(), p, "clock", plan, tree, Values{"time": "now"}, nil); err != nil {
			t.Fatal(err)
		}
		if err := b.removeWorkflow(p, "target", p.nodes["target"].Version); err == nil || !strings.Contains(err.Error(), "waiting run") {
			t.Fatalf("queued target: %v", err)
		}
		if err := b.clearTrigger(p, "clock"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestWorkflowRemoveActiveAndPending(t *testing.T) {
	p := project(t, map[string]string{
		"target": "steps: {wait: {use: schedule.every, in: {interval: 600}}}",
		"outer":  "steps: {inner: {use: target.flow}}",
	})
	waiting := newRun(Definition{Workflow: p.nodes["outer"].Workflow}, nil, "queued")
	waiting.Trigger = "clock"
	if err := p.save(waiting, true); err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, p.dir)
	v := p.nodes["target"].Version
	reject := func(id string) {
		t.Helper()
		err := client.Call(t.Context(), "workflow remove", []any{"target", v}, nil)
		if err == nil || !strings.Contains(err.Error(), id) {
			t.Fatalf("expected run %q to block removal: %v", id, err)
		}
	}
	writeFiles(t, p.dir, map[string]string{"outer.flow": "steps: {}"})
	reject(waiting.ID)
	request(t, client, "trigger clear", "clock")
	writeFiles(t, p.dir, map[string]string{"outer.flow": "steps: {inner: {use: target.flow}}"})
	outer := startProcessRun(t, client, "outer", nil)
	writeFiles(t, p.dir, map[string]string{"outer.flow": "steps: {}"})
	reject(outer)
	request(t, client, "runs stop", outer)
	finishProcessRun(t, client, outer)
	direct := startProcessRun(t, client, "target", nil)
	reject(direct)
	request(t, client, "runs stop", direct)
	finishProcessRun(t, client, direct)
	request(t, client, "workflow remove", "target", v)
}

func TestSaveWorkflow(t *testing.T) {
	p := fileProject(t, map[string]string{"tiny.flow": "outputs: {text: hi}"})
	client := runningBackend(t, p.dir)
	var original Node
	json.Unmarshal(request(t, client, "show", "tiny")[0], &original)
	if original.Version == "" {
		t.Fatal("show did not return a version")
	}
	flow := Values{"outputs": Values{"text": "bye"}, "view": Values{"positions": Values{"step:a": Values{"x": 2, "y": 3}}, "other": "kept"}}
	var saved Node
	json.Unmarshal(request(t, client, "save", "tiny", original.Version, flow)[0], &saved)
	if saved.Version == original.Version || saved.Workflow.Outputs["text"] != "bye" {
		t.Fatalf("saved: %+v", saved)
	}
	if !strings.Contains(string(request(t, client, "show", "tiny")[0]), `"other":"kept"`) {
		t.Fatal("view was not preserved")
	}
	path := filepath.Join(p.dir, "tiny.flow")
	before, _ := os.ReadFile(path)
	for _, test := range []struct {
		name, version string
		flow          any
	}{
		{"tiny", original.Version, flow},
		{"tiny", saved.Version, Values{"inputs": Values{"x": "unknown type"}}},
		{"tiny", saved.Version, Values{"steps": Values{"a": Values{"use": "text.upper", "extra": true}}}},
		{"tiny", saved.Version, Values{"unknown": true}},
		{"../outside", "", flow},
		{"text.upper", "", flow},
	} {
		if err := client.Call(t.Context(), "save", []any{test.name, test.version, test.flow}, func(json.RawMessage) error { return nil }); err == nil {
			t.Fatalf("save accepted: %+v", test)
		}
		after, _ := os.ReadFile(path)
		if !bytes.Equal(before, after) {
			t.Fatal("rejected save changed the file")
		}
	}
	if _, err := os.Stat(filepath.Join(p.dir, "text.upper.flow")); !os.IsNotExist(err) {
		t.Fatal("rejected name created a second node definition")
	}
	// A half-built workflow is parseable, can be reopened, and is checked as a value.
	invalid := Values{"steps": Values{"a": Values{"use": "absent"}}, "outputs": Values{}}
	json.Unmarshal(request(t, client, "save", "new", "", invalid)[0], &saved)
	if saved.Workflow.Steps["a"].Use.Name != "absent" {
		t.Fatal("half-built workflow was not saved")
	}
	request(t, client, "show", "new")
	var report CheckReport
	json.Unmarshal(request(t, client, "check", invalid)[0], &report)
	if len(report.Problems) == 0 || report.Problems[0].Step != "(inline)/a" {
		t.Fatalf("draft check: %+v", report)
	}
	writeFiles(t, p.dir, map[string]string{"new.flow": "outputs: {text: edited outside}"})
	if err := client.Call(t.Context(), "save", []any{"new", saved.Version, invalid}, func(json.RawMessage) error { return nil }); err == nil {
		t.Fatal("save ignored an external edit")
	}
	// Starting a draft uses the same checked snapshot, including its view.
	var id string
	json.Unmarshal(request(t, client, "run", flow, Values{}, "", "")[0], &id)
	var run Record
	frames := request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Outputs["text"] != "bye" || run.Workflow.View == nil {
		t.Fatalf("draft run: %+v", run)
	}
}

func TestSaveNameExists(t *testing.T) {
	p := fileProject(t, map[string]string{"upper.flow": "outputs: {text: hi}"})
	client := runningBackend(t, p.dir)
	path := filepath.Join(p.dir, "upper.flow")
	before, _ := os.ReadFile(path)
	for _, test := range []struct{ name, version, message string }{
		{"upper", "", `node "upper" already exists; choose another name`},
		{"upper.flow", "", `node "upper" already exists; choose another name`},
		{"text.upper", "", `node "text.upper" already exists; choose another name`},
		{"upper", "old-version", `workflow "upper" changed on disk; open it again before saving`},
	} {
		err := client.Call(t.Context(), "save", []any{test.name, test.version, Values{"outputs": Values{"text": "replacement"}}}, func(json.RawMessage) error { return nil })
		if err == nil || err.Error() != test.message {
			t.Fatalf("save %q with version %q: %v; want %s", test.name, test.version, err, test.message)
		}
		after, _ := os.ReadFile(path)
		if !bytes.Equal(before, after) {
			t.Fatal("rejected save changed the file")
		}
	}
}

func TestSaveExample(t *testing.T) {
	files := map[string]string{}
	for _, name := range []string{"upper.flow", "greeting.flow"} {
		data, err := os.ReadFile(filepath.Join("examples", name))
		if err != nil {
			t.Fatal(err)
		}
		files[name] = string(data)
	}
	p := fileProject(t, files)
	client := runningBackend(t, p.dir)
	var before, after Node
	json.Unmarshal(request(t, client, "show", "greeting")[0], &before)
	request(t, client, "save", "greeting", before.Version, before.Workflow)
	json.Unmarshal(request(t, client, "show", "greeting")[0], &after)
	if !reflect.DeepEqual(before.Workflow, after.Workflow) {
		t.Fatalf("save changed the workflow: %+v -> %+v", before.Workflow, after.Workflow)
	}
	data, _ := os.ReadFile(filepath.Join(p.dir, "greeting.flow"))
	if !strings.Contains(string(data), "name: text") {
		t.Fatalf("a type-only input must use the short form: %s", data)
	}
	request(t, client, "save", "default", "", Values{"inputs": Values{"n": Values{"type": "number", "default": 0}}, "outputs": Values{"n": "=inputs.n"}})
	data, _ = os.ReadFile(filepath.Join(p.dir, "default.flow"))
	if !strings.Contains(string(data), "type: number") || !strings.Contains(string(data), "default: 0") {
		t.Fatalf("a default must keep the long form: %s", data)
	}
}

func TestPortDescriptionStructure(t *testing.T) {
	p := project(t, map[string]string{"tiny": `inputs: {words: list of text}
steps: {m: {use: map, in: {over: =inputs.words, do: text.upper}}}
outputs: {words: =m.result}`})
	client := runningBackend(t, p.dir)
	var nodes []Values
	json.Unmarshal(request(t, client, "nodes")[0], &nodes)
	for _, node := range nodes {
		if node["name"] == "map" {
			got, err := selectPath(node, []string{"inputs", "do", "kind"})
			if err != nil || got != "node" {
				t.Fatalf("catalog port structure: %v, %v", got, err)
			}
		}
	}
	for _, test := range []struct {
		operation string
		args      []any
		path      []string
		want      string
	}{
		{"show", []any{"map"}, []string{"inputs", "do", "kind"}, "node"},
		{"show", []any{"tiny"}, []string{"workflow", "inputs", "words", "item", "kind"}, "text"},
		{"check", []any{"tiny"}, []string{"nodes", `["steps","m"]`, "outputs", "result", "item", "kind"}, "text"},
	} {
		var value Values
		json.Unmarshal(request(t, client, test.operation, test.args...)[0], &value)
		got, err := selectPath(value, test.path)
		if err != nil || got != test.want {
			t.Fatalf("%v: %v, %v", test.path, got, err)
		}
	}
	var value Values
	json.Unmarshal(request(t, client, "show", "tiny")[0], &value)
	request(t, client, "save", "tiny", value["version"], value["workflow"])
	data, _ := os.ReadFile(filepath.Join(p.dir, "tiny.flow"))
	if strings.Contains(string(data), "kind:") || !strings.Contains(string(data), "list of text") {
		t.Fatalf("display structure leaked into workflow syntax: %s", data)
	}
	request(t, client, "save", "literal", "", Values{"outputs": Values{"value": Values{"kind": "kept"}}})
	data, _ = os.ReadFile(filepath.Join(p.dir, "literal.flow"))
	if !strings.Contains(string(data), "kind: kept") {
		t.Fatalf("literal data was mistaken for description metadata: %s", data)
	}
	var ports Ports
	if err := decode([]byte(`{"x":{"type":"object{token: secret, words: list of text}","kind":"ignored"}}`), &ports); err != nil {
		t.Fatal(err)
	}
	data, _ = json.Marshal(ports)
	json.Unmarshal(data, &value)
	got, err := selectPath(value, []string{"x", "fields", "token", "kind"})
	if err != nil || got != "secret" || ports["x"].Type.Name != "object" {
		t.Fatalf("the declared type must be the only source: %s, %v", data, err)
	}
}

func TestFrontend(t *testing.T) {
	client := runningBackend(t, t.TempDir())
	for _, test := range []struct {
		credential, origin, host string
		status                   int
	}{
		{"", "", client.Address, 200}, {client.Credential, "", client.Address, 200},
		{"", "http://elsewhere.invalid", client.Address, 403}, {"", "", "elsewhere.invalid", 403},
	} {
		req, _ := http.NewRequest("GET", "http://"+client.Address+"/", nil)
		req.Host = test.host
		req.Header.Set("Origin", test.origin)
		if test.credential != "" {
			req.Header.Set("Authorization", "Bearer "+test.credential)
		}
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != test.status {
			t.Fatalf("frontend reach %+v: %s", test, response.Status)
		}
		if test.status != http.StatusOK {
			continue
		}
		if !strings.Contains(string(body), `<div id="root">`) || strings.Contains(string(body), "__OPERATIONS__") {
			t.Fatalf("frontend: %s, %s", response.Status, body)
		}
		for name := range Operations {
			if !strings.Contains(string(body), `"`+name+`"`) {
				t.Fatalf("page did not get operation %q", name)
			}
		}
	}
	response, err := http.Head("http://" + client.Address + "/")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("page HEAD without credential: %s", response.Status)
	}
	// Public assets do not make operations public.
	response, err = http.Post("http://"+client.Address+"/", "application/json", strings.NewReader(`["nodes"]`))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("operation without credential: %s", response.Status)
	}
	files, _ := os.ReadDir("web/dist/assets")
	for _, file := range files {
		response, err := http.Get("http://" + client.Address + "/assets/" + file.Name())
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("asset %s: %s", file.Name(), response.Status)
		}
	}
}

func TestCanvasRunNames(t *testing.T) {
	p := project(t, map[string]string{"base": "outputs: {text: old}"})
	client := runningBackend(t, p.dir)
	// A run's label must not make a draft's reference to the saved base recursive.
	draft := Values{"steps": Values{"read": Values{"use": "base"}}, "outputs": Values{"text": "=read.text"}}
	for _, name := range []string{"base", ""} {
		var id string
		json.Unmarshal(request(t, client, "run", draft, Values{}, name, "")[0], &id)
		frames := request(t, client, "runs follow", id)
		var run Record
		json.Unmarshal(frames[len(frames)-1], &run)
		want := name
		if want == "" {
			want = "Unsaved workflow"
		}
		if run.Node != want || !run.Unsaved || run.State != "done" || run.Outputs["text"] != "old" || run.Steps["read"].Node != "base" {
			t.Fatalf("run: %+v", run)
		}
		var rows []Record
		json.Unmarshal(request(t, client, "runs")[0], &rows)
		if rows[0].Node != want {
			t.Fatalf("listing: %+v", rows)
		}
	}
}

func TestRunAgain(t *testing.T) {
	original := "inputs: {text: text}\noutputs: {text: =inputs.text}"
	p := fileProject(t, map[string]string{"word.flow": original})
	client := runningBackend(t, p.dir)
	read := func(id string) Record {
		t.Helper()
		frames := request(t, client, "runs follow", id)
		var record Record
		if err := json.Unmarshal(frames[len(frames)-1], &record); err != nil {
			t.Fatal(err)
		}
		return record
	}
	for _, unsaved := range []bool{false, true} {
		writeFiles(t, p.dir, map[string]string{"word.flow": original})
		var definition any = "word"
		if unsaved {
			definition = p.nodes["word"].Workflow
		}
		var id, next string
		json.Unmarshal(request(t, client, "run", definition, Values{"text": "hi"}, "word", "")[0], &id)
		first := read(id)
		writeFiles(t, p.dir, map[string]string{"word.flow": "inputs: {text: text}\nsteps: {u: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =u.text}"})
		json.Unmarshal(request(t, client, "runs again", id)[0], &next)
		again := read(next)
		want := "HI"
		if unsaved {
			want = "hi"
		}
		if again.ID == first.ID || again.Node != "word" || again.Unsaved != unsaved || again.State != "done" || again.Inputs["text"] != "hi" || again.Outputs["text"] != want {
			t.Fatalf("again: %+v", again)
		}
		if err := os.Remove(filepath.Join(p.dir, "word.flow")); err != nil {
			t.Fatal(err)
		}
		if unsaved {
			json.Unmarshal(request(t, client, "runs again", id)[0], &next)
			if run := read(next); run.Outputs["text"] != "hi" || !run.Unsaved {
				t.Fatalf("unsaved snapshot after removal: %+v", run)
			}
		} else if err := client.Call(t.Context(), "runs again", []any{id}, func(json.RawMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "unknown node") {
			t.Fatalf("deleted saved workflow: %v", err)
		}
	}
}

func TestSaveBrokenNodeRepair(t *testing.T) {
	p := fileProject(t, map[string]string{
		"bad.flow": "steps: [", "nodes/badnode.node": "run: [", "text.upper.flow": "steps: [",
	})
	if err := os.Symlink("missing", filepath.Join(p.dir, "unreadable.flow")); err != nil {
		t.Fatal(err)
	}
	p = reload(t, p)
	if err := p.loadFlows(p.dir, "plugin."); err != nil {
		t.Fatal(err)
	}
	nodes := map[string]Node{}
	for _, node := range p.Nodes() {
		nodes[node.Name] = node
	}
	flow := json.RawMessage(`{"steps":{},"outputs":{"text":"ok"}}`)
	for _, name := range []string{"bad", "badnode", "text.upper", "unreadable", "plugin.bad"} {
		n := nodes[name]
		if n.Problem == "" || strings.Contains(n.Problem, p.dir) || (n.Version != "") != (name == "bad") {
			t.Fatalf("broken %s: %+v", name, n)
		}
		if name != "bad" {
			if _, err := p.Save(name, "wrong", flow); err == nil || err != n.problem {
				t.Fatalf("unsafe replacement %s: %v", name, err)
			}
		}
	}
	if !strings.HasPrefix(nodes["bad"].Problem, "bad.flow:") || !strings.HasPrefix(nodes["badnode"].Problem, "nodes/badnode.node:") {
		t.Fatal(nodes)
	}
	for basedOn, kind := range map[string]string{"": "exists", "wrong": "conflict"} {
		if _, err := p.Save("bad", basedOn, flow); err == nil || errorReply(err).Kind != kind {
			t.Fatalf("wanted %s, got %v", kind, err)
		}
	}
	fixed, err := p.Save("bad", nodes["bad"].Version, flow)
	if err != nil || fixed.Problem != "" || fixed.Workflow == nil || fixed.Version == nodes["bad"].Version {
		t.Fatalf("repair: %+v, %v", fixed, err)
	}
}
