package inode

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const fromFlow = `inputs: {tag: {type: text, default: hi}}
steps:
  a: {use: count, in: {prefix: =inputs.tag}}
  b: {use: number.add, in: {a: =a.value, b: 1}}
  c: {use: number.add, in: {a: =b.value, b: 1}}
  branch: {use: file.write, in: {path: branch, text: hi}}
outputs: {value: =c.value, branch: =branch.path}
`

func fromProject(t *testing.T) *Project {
	t.Helper()
	return fileProject(t, map[string]string{
		"chain.flow": fromFlow,
		"nodes/count.node": `doc: Count calls
inputs: {prefix: text}
outputs: {value: number}
run: python3 count.py`,
		"nodes/count.py": `import json, pathlib, sys
json.load(sys.stdin)
counter = pathlib.Path("counter")
with counter.open("a") as output:
    output.write("x\n")
json.dump({"value": len(counter.read_text().splitlines())}, sys.stdout)
`,
	})
}

func reload(t *testing.T, p *Project) *Project {
	t.Helper()
	next, err := Open(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	return next
}

func TestStepDoc(t *testing.T) {
	p := project(t, nil)
	saved, err := p.Save("notes", "", json.RawMessage(`{
		"steps": {
			"a": {"doc": "Normalize the title", "use": "text.upper", "in": {"text": "hi"}},
			"b": {"doc": "", "use": "text.upper", "in": {"text": "=a.text"}}
		},
		"outputs": {"text": "=b.text"}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(p.dir, "notes.flow"))
	if err != nil || strings.Count(string(data), "doc:") != 1 {
		t.Fatalf("expected only the non-empty note in YAML: %s, %v", data, err)
	}
	p = reload(t, p)
	use := Definition{Name: "notes"}
	if problems := p.Check(use).Problems; len(problems) != 0 {
		t.Fatal(problems)
	}
	run, err := p.Start(t.Context(), use.Name, nil)
	if err != nil || run.Outputs["text"] != "HI" {
		t.Fatalf("run: %+v, %v", run, err)
	}
	extracted, err := p.Extract(use, []string{"a"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for stage, flow := range map[string]*Workflow{
		"saved": saved.Workflow, "loaded": p.nodes[use.Name].Workflow, "run": run.Workflow, "extracted": &extracted.Inner,
	} {
		if note := flow.Steps["a"].Doc; note != "Normalize the title" {
			t.Errorf("%s step note: %q", stage, note)
		}
	}
}

func TestRunFromStepDocs(t *testing.T) {
	const flow = `{
		"steps": {
			"a": {"doc": "old", "use": "retry", "in": {"times": 1, "do": {"doc": "old", "use": {
				"steps": {"up": {"doc": "old", "use": "text.upper", "in": {"text": "hi"}}},
				"outputs": {"text": "=up.text"}
			}}}},
			"b": {"use": "text.upper", "in": {"text": "=a.result"}}
		},
		"outputs": {"text": "=b.text"}
	}`
	p := project(t, nil)
	saved, err := p.Save("notes", "", json.RawMessage(flow))
	if err != nil {
		t.Fatal(err)
	}
	run, err := p.Start(t.Context(), "notes", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Save("notes", saved.Version, json.RawMessage(strings.ReplaceAll(flow, "old", "new"))); err != nil {
		t.Fatal(err)
	}
	preview, err := p.From(run, "b")
	if err != nil || len(preview.Workflow.Steps) != 1 || preview.Inputs["copy1"] != "HI" {
		t.Fatalf("step notes prevented upstream reuse: %+v, %v", preview, err)
	}
}

func TestRunFromHere(t *testing.T) {
	p := fromProject(t)
	client := runningBackend(t, p.dir)
	var first string
	json.Unmarshal(request(t, client, "run", "chain", Values{}, "", "")[0], &first)
	request(t, client, "runs follow", first)
	writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(fromFlow, "a: =a.value, b: 1", "a: =a.value, b: 10", 1)})
	var preview RunFrom
	json.Unmarshal(request(t, client, "runs from", first, "b", false)[0], &preview)
	if !reflect.DeepEqual(keys(preview.Workflow.Steps), []string{"b", "c"}) || !reflect.DeepEqual(preview.Inputs, Values{"copy1": float64(1), "copy2": "branch"}) || !reflect.DeepEqual(preview.Source.Inputs, map[string][]string{"copy1": {"a", "value"}, "copy2": {"branch", "path"}}) || len(preview.Workflow.Outputs) != 2 {
		t.Fatalf("preview: %+v", preview)
	}
	if runs, _ := p.Runs(); len(runs) != 1 {
		t.Fatal("preview started a run")
	}
	var id string
	json.Unmarshal(request(t, client, "runs from", first, "b", true)[0], &id)
	frames := request(t, client, "runs follow", id)
	var run Record
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Node != "chain from b" || !run.Unsaved || run.Trigger != "" || !reflect.DeepEqual(run.Outputs, Values{"value": float64(12), "branch": "branch"}) || len(run.Steps) != 2 || run.Source.Run != first || run.Source.Step != "b" || !reflect.DeepEqual(run.Inputs, preview.Inputs) {
		t.Fatalf("partial run: %+v", run)
	}
	for _, name := range []string{"nodes/counter", "branch"} {
		text, err := os.ReadFile(filepath.Join(p.dir, name))
		want := "hi"
		if name == "nodes/counter" {
			want = "x\n"
		}
		if err != nil || string(text) != want {
			t.Fatalf("upstream or other branch ran again: %s: %q, %v", name, text, err)
		}
	}
	var again string
	json.Unmarshal(request(t, client, "runs again", id)[0], &again)
	frames = request(t, client, "runs follow", again)
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Source.Run != first || run.Outputs["value"] != float64(12) {
		t.Fatalf("run again lost copied inputs/provenance: %+v", run)
	}
	// Start recomputes the preview; a later upstream edit must be refused.
	writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(fromFlow, "prefix: =inputs.tag", "prefix: bye", 1)})
	if err := client.Call(t.Context(), "runs from", []any{first, "b", true}, func(json.RawMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "filled-in inputs changed") {
		t.Fatalf("start trusted an old preview: %v", err)
	}
}

func TestRunFromIgnoresUnneededProblems(t *testing.T) {
	p := project(t, map[string]string{"x": `steps:
  a: {use: length, in: {token: demo_token}}
  b: {use: number.add, in: {a: =a.value, b: 1}}
  branch: {use: text.upper, in: {text: hi}}
outputs: {value: =b.value}`})
	p.nodes["length"] = Node{Name: "length", Inputs: Ports{"token": {Type: typ("secret")}}, Outputs: Ports{"value": {Type: numberType}}, run: func(_ context.Context, in Values, _ Call) (Values, error) {
		return Values{"value": len(in["token"].(string))}, nil
	}}
	if err := p.SetSecret("demo_token", "abc"); err != nil {
		t.Fatal(err)
	}
	run, err := p.Start(t.Context(), "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.RemoveSecret("demo_token"); err != nil {
		t.Fatal(err)
	}
	flow := *p.nodes["x"].Workflow
	flow.Steps = maps.Clone(flow.Steps)
	flow.Steps["branch"] = Step{Use: Definition{Name: "absent"}}
	node := p.nodes["x"]
	node.Workflow = &flow
	p.nodes["x"] = node
	preview, err := p.From(run, "b")
	if err != nil || len(preview.Workflow.Steps) != 1 || preview.Inputs["copy1"] != float64(3) {
		t.Fatalf("unexecuted branches/upstream secrets were checked as if rerun: %+v, %v", preview, err)
	}
}

func TestRunFromViewsAndLiteralData(t *testing.T) {
	for _, test := range []struct{ name, before, after string }{
		{"inline", `steps:
  a: {use: retry, in: {times: 1, do: {use: {view: {x: 1}, steps: {}, outputs: {text: hi}}}}}
  b: {use: text.upper, in: {text: =a.result}}
outputs: {text: =b.text}`, "x: 2"},
		{"default box", `inputs:
  f: {type: node() gives text, default: {use: {view: {x: 1}, steps: {}, outputs: {text: hi}}}}
steps:
  a: {use: choose, in: {if: true, then: =inputs.f, else: =inputs.f}}
  b: {use: text.upper, in: {text: =a.result}}
outputs: {text: =b.text}`, "x: 2"},
		{"literal", `steps:
  a: {use: data.value, in: {value: {view: {x: 1}}}}
  b: {use: data.value, in: {value: =a.value}}
outputs: {value: =b.value}`, "x: 2"},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := project(t, map[string]string{"x": test.before})
			run, err := p.Start(t.Context(), "x", nil)
			if err != nil {
				t.Fatal(err)
			}
			writeFiles(t, p.dir, map[string]string{"x.flow": strings.Replace(test.before, "x: 1", test.after, 1) + "\nview: {x: 2}\n"})
			p = reload(t, p)
			_, err = p.From(run, "b")
			if (err != nil) != (test.name == "literal") {
				t.Fatalf("workflow views must be ignored and literal data compared: %v", err)
			}
		})
	}
}

func TestRunFromRefusals(t *testing.T) {
	for _, test := range []struct {
		name, step, message string
		change              func(*testing.T, *Project, *Record)
	}{
		{"not completed", "b", "completed step", func(t *testing.T, p *Project, record *Record) {
			record.Steps["a"].State = "interrupted"
			if err := p.save(record, false); err != nil {
				t.Fatal(err)
			}
		}},
		{"after crossing", "b", "after crosses", func(t *testing.T, p *Project, _ *Record) {
			writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(fromFlow, "b: 1}}", "b: 1}, after: [a]}", 1)})
		}},
		{"arguments", "b", "filled-in inputs changed", func(t *testing.T, p *Project, _ *Record) {
			writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(fromFlow, "prefix: =inputs.tag", "prefix: bye", 1)})
		}},
		{"use", "b", "upstream use", func(t *testing.T, p *Project, _ *Record) {
			description, err := os.ReadFile(filepath.Join(p.dir, "nodes/count.node"))
			if err != nil {
				t.Fatal(err)
			}
			writeFiles(t, p.dir, map[string]string{"nodes/other.node": string(description), "chain.flow": strings.Replace(fromFlow, "use: count", "use: other", 1)})
		}},
		{"filled values", "b", "filled-in inputs changed", func(t *testing.T, p *Project, _ *Record) {
			writeFiles(t, p.dir, map[string]string{"nodes/count.node": "doc: Count calls\ninputs: {prefix: text, suffix: {type: text, default: bye}}\noutputs: {value: number}\nrun: python3 count.py"})
		}},
		{"new ancestor", "b", "upstream use", func(t *testing.T, p *Project, _ *Record) {
			flow := strings.Replace(fromFlow, "prefix: =inputs.tag}}", "prefix: =inputs.tag}, after: [prep]}", 1)
			writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(flow, "steps:\n", "steps:\n  prep: {use: data.value, in: {value: hi}}\n", 1)})
		}},
		{"output branch changed", "b", "filled-in inputs changed", func(t *testing.T, p *Project, _ *Record) {
			writeFiles(t, p.dir, map[string]string{"chain.flow": strings.Replace(fromFlow, "path: branch, text: hi", "path: branch, text: bye", 1)})
		}},
		{"output branch unfinished", "b", "completed step", func(t *testing.T, p *Project, record *Record) {
			record.Steps["branch"].State = "waiting"
			if err := p.save(record, false); err != nil {
				t.Fatal(err)
			}
		}},
		{"iteration", "b/1", "top-level step", func(*testing.T, *Project, *Record) {}},
		{"removed", "b", "removed or renamed", func(t *testing.T, p *Project, _ *Record) {
			writeFiles(t, p.dir, map[string]string{"chain.flow": strings.ReplaceAll(strings.ReplaceAll(fromFlow, "  b:", "  renamed:"), "=b.value", "=renamed.value")})
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := fromProject(t)
			run, err := p.Start(t.Context(), "chain", nil)
			if err != nil {
				t.Fatal(err)
			}
			test.change(t, p, run)
			p = reload(t, p)
			_, err = p.From(run, test.step)
			if err == nil || !strings.Contains(err.Error(), test.message) || !strings.Contains(err.Error(), `step "chain`) {
				t.Fatalf("want %s; got %v", test.message, err)
			}
		})
	}
}

func TestRunFromNestedWorkflows(t *testing.T) {
	for _, boxed := range []bool{false, true} {
		p := project(t, map[string]string{
			"inner": "steps: {up: {use: text.upper, in: {text: hi}}}\noutputs: {text: =up.text}",
			"outer": "steps: {a: {use: inner}, b: {use: text.upper, in: {text: =a.text}}}\noutputs: {text: =b.text}",
		})
		if boxed {
			writeFiles(t, p.dir, map[string]string{"outer.flow": "steps: {a: {use: retry, in: {times: 1, do: inner}}, b: {use: text.upper, in: {text: =a.result}}}\noutputs: {text: =b.text}"})
			p = reload(t, p)
		}
		run, err := p.Start(t.Context(), "outer", nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.From(run, "b"); err != nil {
			t.Fatal(err)
		}
		writeFiles(t, p.dir, map[string]string{"inner.flow": "steps: {up: {use: text.upper, in: {text: bye}}}\noutputs: {text: =up.text}"})
		p = reload(t, p)
		if _, err := p.From(run, "b"); err == nil || !strings.Contains(err.Error(), "nested workflow changed") {
			t.Fatalf("nested workflow change ignored (boxed=%v): %v", boxed, err)
		}
	}
}

func TestRunFromCopiesReferencesWithoutEnteringBoxScope(t *testing.T) {
	p := project(t, map[string]string{"x": `inputs: {prefix: {type: text, default: yo}}
steps:
  a: {use: text.upper, in: {text: hi}}
  b:
    use: map
    in:
      over: [=a.text]
      do:
        use:
          inputs: {prefix: text, text: text}
          steps: {join: {use: text.join, in: {parts: [=inputs.prefix, =inputs.text]}}}
          outputs: {text: =join.text}
        in: {prefix: =inputs.prefix}
  c: {use: data.value, in: {value: {words: =b.result, other: =a.text}}}
outputs: {value: =c.value}`})
	run, err := p.Start(t.Context(), "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	past, _ := p.ShowRun(run.ID)
	current, _, report := p.prepare(Definition{Name: "x"}, past.Inputs)
	before, _ := json.Marshal([]any{past, current})
	preview, err := p.buildFrom(past, current, report, "b")
	after, _ := json.Marshal([]any{past, current})
	if err != nil || string(before) != string(after) {
		t.Fatalf("builder changed its arguments: %v", err)
	}
	e, err := p.begin(newRun(Definition{Workflow: preview.Workflow}, preview.Inputs, "partial"))
	if err == nil {
		err = e.run(context.Background())
	}
	if err != nil || !reflect.DeepEqual(e.root.Outputs, run.Outputs) || len(preview.Inputs) != 2 || len(preview.Source.Inputs) != 2 {
		t.Fatalf("references/box scope: %+v, %v", e.root, err)
	}
}

func TestRunFromUnsavedTriggerAndCodeBoundary(t *testing.T) {
	p := fromProject(t)
	e, err := p.begin(newRun(Definition{Workflow: p.nodes["chain"].Workflow}, nil, "draft"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.dir, map[string]string{"chain.flow": "steps: {bad: {use: absent}}", "nodes/count.py": "raise Exception('changed code')"})
	p = reload(t, p)
	preview, err := p.From(e.root, "b")
	if err != nil || preview.Inputs["copy1"] != float64(1) {
		t.Fatalf("unsaved snapshot or code-change boundary: %+v, %v", preview, err)
	}
	e.root.Unsaved, e.root.Node, e.root.Trigger = false, "chain", "daily-1"
	writeFiles(t, p.dir, map[string]string{"chain.flow": fromFlow})
	if err := p.save(e.root, false); err != nil {
		t.Fatal(err)
	}
	p = reload(t, p)
	if _, err := p.From(e.root, "b"); err != nil {
		t.Fatalf("trigger-started run refused: %v", err)
	}
}

func TestRunFromEquivalentInputs(t *testing.T) {
	for _, replacement := range []string{
		strings.Replace(fromFlow, "default: hi", "default: bye", 1),
		strings.Replace(fromFlow, "prefix: =inputs.tag", "prefix: hi", 1),
	} {
		p := fromProject(t)
		run, err := p.Start(t.Context(), "chain", nil)
		if err != nil {
			t.Fatal(err)
		}
		writeFiles(t, p.dir, map[string]string{"chain.flow": replacement})
		if _, err := reload(t, p).From(run, "b"); err != nil {
			t.Fatalf("the received values did not change: %v", err)
		}
	}
}

func TestRunFromCapturedDependencyWithProblem(t *testing.T) {
	flow := `steps:
  a: {use: text.upper, in: {text: hi}}
  b: {use: retry, in: {times: 1, do: {use: text.join, in: {parts: [=a.text]}}}}
outputs: {text: =a.text}`
	p := project(t, map[string]string{"x": flow})
	run, err := p.Start(t.Context(), "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.dir, map[string]string{"x.flow": strings.Replace(flow, "use: text.join", "use: absent", 1)})
	p = reload(t, p)
	current, _, report := p.prepare(Definition{Name: "x"}, nil)
	if len(report.Problems) == 0 || !current.plan.deps["b"]["a"] {
		t.Fatalf("a reported captured reference must remain a dependency: %+v", report)
	}
	if _, err := p.From(run, "a"); err == nil || !strings.Contains(err.Error(), `unknown node "absent"`) {
		t.Fatalf("broken downstream box was omitted: %v", err)
	}
}

func TestRunFromGenericWorkflowSnapshots(t *testing.T) {
	for _, test := range []struct{ use, output string }{
		{"{use: identity, in: {value: 1}}", "value"},
		{"{use: map, in: {over: [1], do: identity}}", "result"},
		{"{use: inline}", "value"},
	} {
		p := project(t, map[string]string{
			"identity": "inputs: {value: T}\nsteps: {}\noutputs: {value: =inputs.value}",
			"inline":   "steps: {one: {use: {inputs: {x: T}, steps: {}, outputs: {value: =inputs.x}}, in: {x: 1}}}\noutputs: {value: =one.value}",
			"x":        "steps: {a: " + test.use + ", b: {use: data.value, in: {value: =a." + test.output + "}}}\noutputs: {value: =b.value}",
		})
		run, err := p.Start(t.Context(), "x", nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.From(run, "b"); err != nil {
			t.Fatalf("unchanged generic workflow (%s): %v", test.use, err)
		}
	}
}

func TestRunFromInlineBoxDefaultChange(t *testing.T) {
	flow := `steps:
  a: {use: map, in: {over: [], do: {use: {inputs: {item: text, x: {type: text, default: hi}}, steps: {}, outputs: {text: =inputs.x}}}}}
  b: {use: data.value, in: {value: =a.result}}
outputs: {value: =b.value}`
	p := project(t, map[string]string{"x": flow})
	run, err := p.Start(t.Context(), "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.dir, map[string]string{"x.flow": strings.Replace(flow, "default: hi", "default: bye", 1)})
	if _, err := reload(t, p).From(run, "b"); err == nil || !strings.Contains(err.Error(), "filled-in inputs changed") {
		t.Fatalf("the filled box's input declaration changed: %v", err)
	}
}

func TestRunFromNestedProgramDefaultBoundary(t *testing.T) {
	p := project(t, map[string]string{
		"inner":  "steps: {up: {use: text.upper}}\noutputs: {text: =up.text}",
		"middle": "steps: {one: {use: inner}}\noutputs: {text: =one.text}",
		"outer":  "steps: {a: {use: middle}, b: {use: text.upper, in: {text: =a.text}}}\noutputs: {text: =b.text}",
	})
	node := p.nodes["text.upper"]
	node.Inputs["text"] = Port{Type: textType, Default: "hi"}
	p.nodes["text.upper"] = node
	run, err := p.Start(t.Context(), "outer", nil)
	if err != nil {
		t.Fatal(err)
	}
	node.Inputs["text"] = Port{Type: textType, Default: "bye"}
	p.nodes["text.upper"] = node
	if _, err := p.From(run, "b"); err != nil {
		t.Fatalf("a nested program's default is outside the snapshot comparison: %v", err)
	}
}

func TestRunFromNestedWorkflowDefaults(t *testing.T) {
	for _, test := range []struct {
		name, before, after, supplied string
		allow                         bool
	}{
		{"omitted", "text, default: hi", "text, default: bye", "", false},
		{"ambiguous", "text, default: hi", "text, default: bye", ", in: {v: hi}", false},
		{"explicit", "text, default: hi", "text, default: bye", ", in: {v: other}", true},
		{"doc", "text, default: hi", "text, default: hi", "", true},
		{"box", "node() gives text, default: one", "node() gives text, default: two", "", false},
		{"same box", "node() gives text, default: one", "node() gives text, default: {use: one}", "", true},
		{"added", "", "text, default: hi", "", false},
		{"removed", "text, default: hi", "", "", false},
		{"file", "file, default: one.flow", "file, default: two.flow", "", false},
		{"same file", "file, default: one.flow", "file, default: one.flow", "", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			inner := func(port string) string {
				input := ""
				if port != "" {
					input = "inputs: {v: {type: " + port + "}}\n"
				}
				return input + "steps: {}\noutputs: {text: ok}"
			}
			p := project(t, map[string]string{
				"one": "steps: {}\noutputs: {text: one}", "two": "steps: {}\noutputs: {text: two}",
				"inner":  inner(test.before),
				"middle": "steps: {one: {use: inner" + test.supplied + "}}\noutputs: {text: =one.text}",
				"outer":  "steps: {a: {use: middle}, b: {use: text.upper, in: {text: =a.text}}}\noutputs: {text: =b.text}",
			})
			run, err := p.Start(t.Context(), "outer", nil)
			if err != nil {
				t.Fatal(err)
			}
			run, err = p.ShowRun(run.ID)
			if err != nil {
				t.Fatal(err)
			}
			writeFiles(t, p.dir, map[string]string{"inner.flow": "doc: Updated\n" + inner(test.after)})
			_, err = reload(t, p).From(run, "b")
			if (err == nil) != test.allow || err != nil && !strings.Contains(err.Error(), "upstream nested workflow changed") {
				t.Fatalf("reuse allowed %v, got %v", test.allow, err)
			}
		})
	}
}

func TestRunFromNestedInlineDefaults(t *testing.T) {
	for name, step := range map[string]string{
		"step": "{use: {inputs: {v: {type: text, default: hi}}, steps: {}, outputs: {result: =inputs.v}}}",
		"box":  "{use: retry, in: {times: 1, do: {use: {inputs: {v: {type: text, default: hi}}, steps: {}, outputs: {text: =inputs.v}}}}}",
	} {
		t.Run(name, func(t *testing.T) {
			middle := "steps: {a: " + step + "}\noutputs: {result: =a.result}"
			p := project(t, map[string]string{"middle": middle, "outer": "steps: {a: {use: middle}, finish: {use: text.upper, in: {text: =a.result}}}\noutputs: {result: =finish.text}"})
			r, err := p.Start(t.Context(), "outer", nil)
			if err != nil {
				t.Fatal(err)
			}
			writeFiles(t, p.dir, map[string]string{"middle.flow": strings.Replace(middle, "default: hi", "default: bye", 1)})
			p = reload(t, p)
			r, err = p.ShowRun(r.ID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := p.From(r, "finish"); err == nil || !strings.Contains(err.Error(), "upstream nested workflow changed") {
				t.Fatalf("stale reuse: %v", err)
			}
		})
	}
}

func TestRunFromFileFingerprints(t *testing.T) {
	const inner = "inputs: {item: text, v: {type: file, default: input.txt}}\nsteps: {}\noutputs: {result: =inputs.v}"
	const callable = "inputs: {v: {type: file, default: input.txt}}\nsteps: {}\noutputs: {text: ok}"
	const defaultBox = "inputs: {fn: {type: node() gives text, default: inner}}\n"
	const save = "{use: file.save, in: {file: input.txt, path: out.txt}}"
	const docs = "inputs: {docs: list of file}\nsteps: {}\noutputs: {result: ok}"
	const object = "inputs: {doc: 'object{source: file}'}\nsteps: {}\noutputs: {result: ok}"
	const echo = "doc: Echo a file\ninputs: {source: {type: file, default: input.txt}}\noutputs: {source: file}\nno_outside_effect: true\nrun: cat"
	middle := func(step, output string) string {
		return "steps: {m: " + step + "}\noutputs: {result: =m." + output + "}"
	}
	retry := func(box string) string {
		return "{use: retry, in: {times: 1, do: " + box + "}}"
	}
	for _, test := range []struct{ name, supplier, body, child string }{
		{"direct", "{use: inner, in: {item: x}}", "", inner},
		{"inline default", "{use: {inputs: {v: {type: file, default: input.txt}}, steps: {}, outputs: {result: =inputs.v}}}", "", ""},
		{"nested", "", middle("{use: inner, in: {item: x}}", "result"), inner},
		{"explicit", "", middle("{use: inner, in: {item: x, v: input.txt}}", "result"), inner},
		{"box", "", middle("{use: map, in: {over: [x], do: inner}}", "result"), inner},
		{"box with suffix", "", middle("{use: map, in: {over: [x], do: inner.flow}}", "result"), inner},
		{"unused box", "", middle("{use: map, in: {over: [], do: inner}}", "result"), inner},
		{"box default", "", defaultBox + middle("{use: choose, in: {if: true, then: =inputs.fn, else: =inputs.fn}}", "result"), callable},
		{"unused box default", "", defaultBox + "steps: {}\noutputs: {result: ok}", callable},
		{"list of default boxes", "", "inputs: {fns: {type: list of node() gives text, default: [inner]}}\nsteps: {}\noutputs: {result: ok}", callable},
		{"save", "", middle(save, "path"), ""},
		{"boxed save", "{use: choose, in: {if: true, then: " + save + ", else: " + save + "}}", "", ""},
		{"program default", "", middle("{use: echo}", "source"), ""},
		{"boxed program default", retry("echo"), "", ""},
		{"boxed program file", retry("{use: echo, in: {source: input.txt}}"), "", ""},
		{"list", "", middle("{use: inner, in: {docs: [input.txt]}}", "result"), docs},
		{"mixed list", "", "inputs: {extra: {type: file, default: extra.txt}}\n" + middle("{use: inner, in: {docs: [input.txt, =inputs.extra]}}", "result"), docs},
		{"boxed list", retry("{use: inner, in: {docs: [input.txt]}}"), "", docs},
		{"object", "", middle("{use: inner, in: {doc: {source: input.txt}}}", "result"), object},
		{"boxed object", retry("{use: inner, in: {doc: {source: input.txt}}}"), "", object},
		{"escaped box", retry("{use: echo, in: {source: '==odd.txt'}}"), "", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			supplier := test.supplier
			if supplier == "" {
				supplier = "{use: middle}"
			}
			input := "input.txt"
			if test.name == "escaped box" {
				input = "=odd.txt"
			}
			files := map[string]string{
				input: "original", "extra.txt": "extra", "nodes/echo.node": echo,
				"outer.flow": "steps: {a: " + supplier + ", b: {use: data.value, in: {value: =a.result}}}\noutputs: {result: =b.value}",
			}
			if test.body != "" {
				files["middle.flow"] = test.body
			}
			if test.child != "" {
				files["inner.flow"] = test.child
			}
			p := fileProject(t, files)
			run, err := p.Start(t.Context(), "outer", nil)
			if err != nil {
				t.Fatal(err)
			}
			blobs := func() []string {
				entries, err := os.ReadDir(filepath.Join(p.dir, ".inode", "files"))
				if err != nil {
					t.Fatal(err)
				}
				var names []string
				for _, entry := range entries {
					names = append(names, entry.Name())
				}
				return names
			}
			before := blobs()
			if len(before) == 0 {
				t.Fatal("no files pinned during admission")
			}
			for _, changed := range []bool{false, true} {
				if changed {
					writeFiles(t, p.dir, map[string]string{input: "modified"})
				}
				p = reload(t, p)
				stored, err := p.ShowRun(run.ID)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := p.From(stored, "b"); (err != nil) != changed {
					t.Fatalf("changed %v: %v", changed, err)
				}
				if after := blobs(); !reflect.DeepEqual(before, after) {
					t.Fatalf("preview changed blobs: %v -> %v", before, after)
				}
			}
		})
	}
}

func TestRunFromGenericStaticInputs(t *testing.T) {
	const inner = `inputs: {v: T}
steps:
  one: {use: {inputs: {u: T, label: {type: text, default: hi}}, steps: {}, outputs: {result: =inputs.u}}, in: {u: =inputs.v}}
outputs: {result: =one.result}`
	for _, test := range []struct{ name, step, want string }{
		{"retry capture", "{use: retry, in: {times: 1, do: {use: inner, in: {v: 1}}}}", "number"},
		{"map", "{use: map, in: {over: [1], do: inner}}", "any"},
		{"nested map", "{use: map, in: {over: [[1]], do: {use: map, in: {do: inner}}}}", "any"},
		{"any reference", "{use: inner, in: {v: =inputs.v}}", "any"},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := project(t, map[string]string{
				"inner": inner,
				"outer": "inputs: {v: any}\nsteps: {a: " + test.step + ", b: {use: data.value, in: {value: =a.result}}}\noutputs: {value: =b.value}",
			})
			run, err := p.Start(t.Context(), "outer", Values{"v": 1})
			if err != nil {
				t.Fatal(err)
			}
			p = reload(t, p)
			stored, err := p.ShowRun(run.ID)
			if err != nil {
				t.Fatal(err)
			}
			call := stored.Steps["a"]
			for call.Steps["1"] != nil {
				call = call.Steps["1"]
			}
			v := call.Workflow.Inputs["v"].Type.Name
			u := call.Workflow.Steps["one"].Use.Workflow.Inputs["u"].Type.Name
			if v != test.want || u != test.want {
				t.Fatalf("recorded types v=%s u=%s, want both %s", v, u, test.want)
			}
			if _, err := p.From(stored, "b"); err != nil {
				t.Fatalf("unchanged generic workflow: %v", err)
			}
			writeFiles(t, p.dir, map[string]string{"inner.flow": strings.Replace(inner, "default: hi", "default: bye", 1)})
			if _, err := reload(t, p).From(stored, "b"); err == nil || !strings.Contains(err.Error(), "upstream nested workflow changed") {
				t.Fatalf("changed inline default: %v", err)
			}
		})
	}
}
