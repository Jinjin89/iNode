package inode

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestWorkflowReuseNotFalseCycle(t *testing.T) {
	for _, flow := range []string{
		`steps:
  m: {use: upper, in: {text: Hello}}
  a: {use: upper, in: {text: =m.text}}
outputs: {text: =a.text}`,
		`steps:
  a: {use: upper, in: {text: =m.text}}
  m: {use: upper, in: {text: Hello}}
outputs: {text: =a.text}`,
		`steps:
  a: {use: upper, in: {text: =z.text}}
  z: {use: upper, in: {text: Hello}}
outputs: {text: =a.text}`,
		`steps:
  z: {use: upper, in: {text: =a.text}}
  a: {use: upper, in: {text: Hello}}
outputs: {text: =z.text}`,
	} {
		p := project(t, map[string]string{
			"upper": `inputs: {text: text}
steps: {u: {use: text.upper, in: {text: =inputs.text}}}
outputs: {text: =u.text}`,
			"x": flow,
		})
		if report := p.Check(Definition{Name: "x"}); len(report.Problems) != 0 {
			t.Fatalf("false cycle: %+v", report)
		}
		run, err := p.Start(t.Context(), "x", nil)
		if err != nil || run.Outputs["text"] != "HELLO" {
			t.Fatalf("run: %+v, %v", run, err)
		}
	}
	for _, test := range []struct {
		name  string
		flows map[string]string
		entry string
	}{
		{"direct", map[string]string{"a": `steps: {s: {use: a}}`}, "a"},
		{"mutual", map[string]string{"a": `steps: {s: {use: b}}`, "b": `steps: {s: {use: a}}`}, "a"},
		{"saved box", map[string]string{"x": `steps: {a: {use: map, in: {over: [hi], do: x}}}`}, "x"},
		{"default self", map[string]string{"a": `inputs: {f: {type: node() gives text, default: a}}
steps: {}
outputs: {text: hi}`}, "a"},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := project(t, test.flows)
			report := p.Check(Definition{Name: test.entry})
			if !strings.Contains(Problems(report.Problems).Error(), "calls itself") {
				t.Fatalf("expected cycle error, got %+v", report)
			}
		})
	}
}

func TestMultiPortBoxes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, "ok-body")
	}))
	defer server.Close()

	p := project(t, map[string]string{
		"get": `steps:
  r: {use: retry, in: {times: 2, do: {use: http.get, in: {url: "` + server.URL + `"}}}}
outputs: {status: =r.result.status, body: =r.result.body}`,
		"add_all": `steps:
  s: {use: map, in: {over: [{a: 1, b: 2}, {a: 3, b: 4}], do: number.add}}
outputs: {sums: =s.result}`,
		"bad_out": `steps:
  r: {use: retry, in: {times: 1, do: {use: {steps: {u: {use: data.value, in: {value: wrong}}}, outputs: {a: =u.value, b: hi}}}}}
outputs: {res: =r.result}`,
	})
	if report := p.Check(Definition{Name: "get"}); len(report.Problems) != 0 {
		t.Fatalf("check get: %+v", report)
	}
	run, err := p.Start(t.Context(), "get", nil)
	if err != nil || !reflect.DeepEqual(run.Outputs, Values{"status": float64(200), "body": "ok-body"}) {
		t.Fatalf("retry multi-output: %+v, %v", run, err)
	}
	node, err := p.Describe("get")
	if err != nil || node.Outputs["status"].Type.Name != "number" || node.Outputs["body"].Type.Name != "text" {
		t.Fatalf("inferred multi-output: %+v, %v", node, err)
	}
	if report := p.Check(Definition{Name: "add_all"}); len(report.Problems) != 0 {
		t.Fatalf("check add_all: %+v", report)
	}
	run, err = p.Start(t.Context(), "add_all", nil)
	if err != nil || !reflect.DeepEqual(run.Outputs["sums"], []any{float64(3), float64(7)}) {
		t.Fatalf("map multi-input: %+v, %v", run, err)
	}
	node, err = p.Describe("add_all")
	if err != nil || node.Outputs["sums"].Type.String() != "list of number" {
		t.Fatalf("inferred multi-input map: %+v, %v", node, err)
	}

	// Verify multi-output contract validation rejects mismatched unchecked output.
	p.nodes["expect_obj"] = Node{Name: "expect_obj", Inputs: Ports{"do": {Type: typ("node() gives object{a: number, b: text}")}}, Outputs: Ports{"out": {Type: anyType}},
		run: func(ctx context.Context, in Values, call Call) (Values, error) {
			val, err := call(ctx, in["do"].(*Step), nil)
			return Values{"out": val}, err
		},
	}
	p.nodes["check_multi"] = Node{Name: "check_multi", Workflow: &Workflow{
		Steps: map[string]Step{"c": {Use: Definition{Name: "expect_obj"}, In: Values{"do": Values{"use": Values{"steps": Values{"v": Values{"use": "data.value", "in": Values{"value": "wrong"}}}, "outputs": Values{"a": "=v.value", "b": "hi"}}}}}},
	}}
	if _, err := p.Start(t.Context(), "check_multi", nil); err == nil || !strings.Contains(err.Error(), "needs number, got text") {
		t.Fatalf("multi-output contract did not fail: %v", err)
	}

	// Verify 0-input box is rejected on ordinary node(any), accepted on acceptZeroInput ports,
	// and multi-input validation records child.Inputs cleanly on failure.
	p.nodes["call_any"] = Node{Name: "call_any", Inputs: Ports{"f": {Type: typ("node(any) gives any")}}, Outputs: Ports{"out": {Type: anyType}},
		run: func(ctx context.Context, in Values, call Call) (Values, error) {
			val, err := call(ctx, in["f"].(*Step), Values{"a": float64(2), "b": float64(5)})
			return Values{"out": val}, err
		},
	}
	p.nodes["call_any_zero"] = Node{Name: "call_any_zero", Inputs: Ports{"f": {Type: typ("node(any) gives any"), acceptZeroInput: true}}, Outputs: Ports{"out": {Type: anyType}},
		run: func(ctx context.Context, in Values, call Call) (Values, error) {
			val, err := call(ctx, in["f"].(*Step), nil)
			return Values{"out": val}, err
		},
	}
	p.nodes["call_any_missing"] = Node{Name: "call_any_missing", Inputs: Ports{"f": {Type: typ("node(any) gives any")}}, Outputs: Ports{"out": {Type: anyType}},
		run: func(ctx context.Context, in Values, call Call) (Values, error) {
			val, err := call(ctx, in["f"].(*Step), Values{"a": float64(2)})
			return Values{"out": val}, err
		},
	}
	p2 := project(t, map[string]string{
		"zero": `steps: {c: {use: call_any_zero, in: {f: {use: text.upper, in: {text: ok}}}}}
outputs: {out: =c.out}`,
		"zero_ordinary": `steps: {c: {use: call_any, in: {f: {use: text.upper, in: {text: ok}}}}}
outputs: {out: =c.out}`,
		"zero_forwarded": `inputs: {f: node(any) gives text}
steps: {c: {use: call_any_zero, in: {f: =inputs.f}}}`,
		"zero_call": `inputs: {f: node() gives text}
steps: {c: {use: call_any_zero, in: {f: =inputs.f}}}`,
		"zero_bad_out": `steps: {c: {use: call_zero_text, in: {f: {use: number.add, in: {a: 1, b: 2}}}}}`,
		"multi": `steps: {c: {use: call_any, in: {f: number.add}}}
outputs: {out: =c.out}`,
		"missing": `steps: {c: {use: call_any_missing, in: {f: number.add}}}
outputs: {out: =c.out}`,
		"zero_forwarded_start": `inputs: {f: node(any) gives text}
steps: {m: {use: map, in: {over: [hi], do: =inputs.f}}}
outputs: {out: =m.result}`,
	})
	p2.nodes["call_zero_text"] = Node{Name: "call_zero_text", Inputs: Ports{"f": {Type: typ("node(any) gives text"), acceptZeroInput: true}}, Outputs: Ports{"out": {Type: textType}}}
	for _, name := range []string{"call_any", "call_any_zero", "call_any_missing"} {
		p2.nodes[name] = p.nodes[name]
	}
	if run, err := p2.Start(t.Context(), "zero", nil); err != nil || run.Outputs["out"] != "OK" {
		t.Fatalf("0-input acceptZeroInput node(any): %+v, %v", run, err)
	}
	if report := p2.Check(Definition{Name: "zero_ordinary"}); !strings.Contains(Problems(report.Problems).Error(), "leave one input open") {
		t.Fatalf("ordinary node(any) accepted 0-input box: %+v", report)
	}
	if report := p2.Check(Definition{Name: "zero_bad_out"}); !strings.Contains(Problems(report.Problems).Error(), "needs text, got number") {
		t.Fatalf("acceptZeroInput did not check output type: %+v", report)
	}
	if _, err := p2.Start(t.Context(), "zero_forwarded_start", Values{"f": Values{"use": "text.upper", "in": Values{"text": "fixed"}}}); err == nil || !strings.Contains(err.Error(), "leave one input open") {
		t.Fatalf("forwarded node(any) accepted 0-input box: %v", err)
	}
	if run, err := p2.Start(t.Context(), "multi", nil); err != nil || run.Outputs["out"] != float64(7) {
		t.Fatalf("multi-input node(any): %+v, %v", run, err)
	}
	if run, err := p2.Start(t.Context(), "missing", nil); err == nil || !strings.Contains(err.Error(), "missing") || run == nil || run.Steps["c"].Steps["1"].Inputs["a"] != float64(2) {
		t.Fatalf("missing field in multi-input node(any): %+v, %v", run, err)
	}
	// Calling a 0-input step when contract still has "open input" fails unconditionally.
	upperPlan, _ := p2.check("text.upper")
	forced := &Step{Use: Definition{Name: "text.upper"}, In: Values{"text": "ok"}, plan: upperPlan, contract: &Type{Name: "node", Fields: map[string]Type{"open input": anyType, "output": textType}}}
	p2.nodes["force_zero"] = Node{Name: "force_zero", Outputs: Ports{"out": {Type: anyType}},
		run: func(ctx context.Context, _ Values, call Call) (Values, error) {
			val, err := call(ctx, forced, nil)
			return Values{"out": val}, err
		},
	}
	if _, err := p2.Start(t.Context(), "force_zero", nil); err == nil || !strings.Contains(err.Error(), "takes no open inputs") {
		t.Fatalf("0-input call with open input contract succeeded: %v", err)
	}
	// Packed output with space in field name falls back to unshaped object and round-trips through JSON, Save, and reopen.
	writeFiles(t, p2.dir, map[string]string{
		"nodes/spaced.node": "doc: Return a field with a space.\noutputs: {\"first name\": text, age: number}\nrun: python3 spaced.py\n",
		"nodes/spaced.py":   "import json\nprint(json.dumps({'first name': 'Ada', 'age': 36}))\n",
	})
	if err := p2.load(); err != nil {
		t.Fatal(err)
	}
	spacedFlow := Workflow{Steps: map[string]Step{"r": {Use: Definition{Name: "choose"}, In: Values{"if": true, "then": "spaced", "else": "spaced"}}}, Outputs: Values{"res": "=r.result"}}
	raw, _ := json.Marshal(spacedFlow)
	saved, err := p2.Save("spaced_saved", "", raw)
	if err != nil {
		t.Fatalf("save spaced workflow: %v", err)
	}
	if saved.Outputs["res"].Type.String() != "object" {
		t.Fatalf("expected unshaped object for space-containing field name, got %s", saved.Outputs["res"].Type)
	}
	var roundtrip Type
	if err := roundtrip.UnmarshalText([]byte(saved.Outputs["res"].Type.String())); err != nil || roundtrip.String() != "object" {
		t.Fatalf("roundtrip type: %v, %q", err, roundtrip)
	}
	reopened, err := Open(p2.dir)
	if err != nil {
		t.Fatalf("reopen spaced workflow: %v", err)
	}
	if run, err := reopened.Start(t.Context(), "spaced_saved", nil); err != nil || !reflect.DeepEqual(run.Outputs["res"], Values{"first name": "Ada", "age": float64(36)}) {
		t.Fatalf("reopened spaced workflow run: %+v, %v", run, err)
	}
}

func TestRunPart(t *testing.T) {
	inHandle := "%5B%22inputs%22%5D"
	aHandle := encodeStepHandle("a")
	bHandle := encodeStepHandle("b")
	brokenHandle := encodeStepHandle("broken")
	p := project(t, map[string]string{
		"demo": `inputs:
  prefix: text
  unused: {type: text, optional: true}
steps:
  prep: {use: text.upper, in: {text: ready}}
  a: {use: text.upper, in: {text: =inputs.prefix}, after: [prep]}
  b:
    use: map
    in:
      over: [hi, yo]
      do:
        use:
          inputs: {prefix: text, word: text}
          steps: {j: {use: text.join, in: {parts: [=inputs.prefix, =inputs.word]}}}
          outputs: {text: =j.text}
        in: {prefix: =a.text}
  broken: {use: absent}
outputs: {out: =broken.missing}
view:
  positions:
    "` + inHandle + `": {x: 0, y: 0}
    "` + aHandle + `": {x: 200, y: 100}
    "` + bHandle + `": {x: 400, y: 100}
    "` + brokenHandle + `": {x: 800, y: 100}
    "bad": "nope"`,
	})
	part, err := p.RunPart(Definition{Name: "demo"}, "b")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(keys(part.Inputs), []string{"prefix"}) || !reflect.DeepEqual(keys(part.Steps), []string{"a", "b", "prep"}) || !reflect.DeepEqual(part.Outputs, Values{"result": "=b.result"}) {
		t.Fatalf("unexpected partial workflow: %+v", part)
	}
	partPos := part.View.(Values)["positions"].(Values)
	if !reflect.DeepEqual(partPos[inHandle], Values{"x": float64(0), "y": float64(0)}) || !reflect.DeepEqual(partPos[aHandle], Values{"x": float64(200), "y": float64(100)}) || partPos[brokenHandle] != nil || partPos["bad"] != nil {
		t.Fatalf("unexpected part.View positions: %+v", partPos)
	}
	if _, err := p.RunPart(Definition{Name: "demo"}, "missing"); err == nil || !strings.Contains(err.Error(), "unknown step") {
		t.Fatalf("expected unknown step error: %v", err)
	}
	if _, err := p.RunPart(Definition{Name: "text.upper"}, "a"); err == nil || !strings.Contains(err.Error(), "not a workflow") {
		t.Fatalf("expected not a workflow error: %v", err)
	}
	if _, err := p.RunPart(Definition{Name: "demo"}, "broken"); err == nil || !strings.Contains(err.Error(), `step "demo/broken"`) || strings.Contains(err.Error(), "(inline)") {
		t.Fatalf("expected named broken closure error: %v", err)
	}

	// HTTP "run part" operation: saved keeps Unsaved=false, Node="demo", Step="b", filters valid unused inputs, rejects unknown inputs.
	client := runningBackend(t, p.dir)
	if err := client.Call(t.Context(), "run part", []any{"demo", "b", Values{"prefix": "yo", "bogus": "x"}, "", ""}, func(json.RawMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "unknown port") {
		t.Fatalf("expected unknown port error for bogus input: %v", err)
	}
	var id string
	json.Unmarshal(request(t, client, "run part", "demo", "b", Values{"prefix": "yo", "unused": "ignored"}, "", "")[0], &id)
	frames := request(t, client, "runs follow", id)
	var run Record
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Node != "demo" || run.Step != "b" || run.Unsaved || run.Source != nil || !reflect.DeepEqual(run.Outputs["result"], []any{"YO hi", "YO yo"}) || run.Steps["prep"].State != "done" {
		t.Fatalf("http run part saved: %+v", run)
	}
	// Editing demo.flow and calling runs again re-derives the saved part run against the current file.
	writeFiles(t, p.dir, map[string]string{"demo.flow": strings.Replace(
		`inputs:
  prefix: text
  unused: {type: text, optional: true}
steps:
  prep: {use: text.upper, in: {text: ready}}
  a: {use: text.upper, in: {text: =inputs.prefix}, after: [prep]}
  b: {use: text.join, in: {parts: [=a.text, "v2"]}}
  broken: {use: absent}
outputs: {out: =broken.missing}`, "ready", "ready2", 1)})
	var againID string
	json.Unmarshal(request(t, client, "runs again", id)[0], &againID)
	frames = request(t, client, "runs follow", againID)
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Node != "demo" || run.Step != "b" || run.Unsaved || run.Outputs["text"] != "YO v2" {
		t.Fatalf("runs again on saved part run did not re-derive current workflow: %+v", run)
	}
	inline := Workflow{
		Inputs: Ports{"word": {Type: textType}, "unused": {Type: textType}},
		Steps: map[string]Step{
			"up":     {Use: Definition{Name: "text.upper"}, In: Values{"text": "=inputs.word"}},
			"broken": {Use: Definition{Name: "absent"}},
		},
	}
	json.Unmarshal(request(t, client, "run part", inline, "up", Values{"word": "hi"}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Node != "Unsaved workflow" || run.Step != "up" || !run.Unsaved || run.Source != nil || run.Outputs["text"] != "HI" {
		t.Fatalf("http run part inline: %+v", run)
	}
}

func TestExtract(t *testing.T) {
	// 1-step extract with explicit literal input (NO default on inner!) and leaf outputs.
	p := project(t, map[string]string{
		"one": `steps:
  fetch: {use: text.upper, in: {text: hello}}
view:
  positions:
    step:fetch: {x: 100, y: 200}
  other: kept`,
	})
	res, err := p.Extract(Definition{Name: "one"}, []string{"fetch"}, []string{"fetch.text"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if inPort, ok := res.Inner.Inputs["text"]; !ok || inPort.Type.Name != "text" || inPort.Default != nil {
		t.Fatalf("inner input must be open with no default: %+v", res.Inner.Inputs)
	}
	if res.Inner.Steps["fetch"].In["text"] != "=inputs.text" || res.Workflow.Steps[res.Name].In["text"] != "hello" {
		t.Fatalf("literal input not preserved on outer caller: %+v / %+v", res.Inner, res.Workflow.Steps[res.Name])
	}
	if !reflect.DeepEqual(res.Inner.Outputs, Values{"text": "=fetch.text"}) {
		t.Fatalf("leaf output missing: %+v", res.Inner.Outputs)
	}
	if view, ok := res.Inner.View.(Values); !ok || !reflect.DeepEqual(view["positions"], Values{"step:fetch": Values{"x": float64(0), "y": float64(0)}}) {
		t.Fatalf("inner view positions: %+v", res.Inner.View)
	}
	if view, ok := res.Workflow.View.(map[string]any); !ok || view["other"] != "kept" || !reflect.DeepEqual(view["positions"], Values{"step:" + res.Name: Values{"x": float64(100), "y": float64(200)}}) {
		t.Fatalf("outer view positions: %+v", res.Workflow.View)
	}

	// 2-step extract with crossing refs, nested path, after edges, and unrelated broken sibling.
	p = project(t, map[string]string{
		"two": `steps:
  prep: {use: text.upper, in: {text: prep}}
  src: {use: data.value, in: {value: {user: {name: alice}}}}
  a: {use: text.upper, in: {text: =src.value.user.name}, after: [prep]}
  b: {use: text.join, in: {parts: [=a.text, "done"]}}
  c: {use: text.upper, in: {text: =b.text}, after: [b]}
  broken: {use: absent}
outputs: {out: =c.text}`,
		"nested": `steps:
  a: {use: wrap}
  b: {use: text.upper, in: {text: =a.reply.user.name}}
outputs: {name: =b.text}`,
	})
	p.nodes["wrap"] = Node{Name: "wrap", Outputs: Ports{"reply": {Type: typ("object{user: object{name: text}}")}},
		run: func(_ context.Context, _ Values, _ Call) (Values, error) {
			return Values{"reply": Values{"user": Values{"name": "alice"}}}, nil
		},
	}
	res, err = p.Extract(Definition{Name: "two"}, []string{"a", "b"}, nil, nil)
	if err != nil {
		t.Fatalf("extract with broken sibling failed: %v", err)
	}
	if !reflect.DeepEqual(res.Workflow.Steps[res.Name].After, []string{"prep"}) || !reflect.DeepEqual(res.Workflow.Steps["c"].After, []string{res.Name}) {
		t.Fatalf("after edges not rewritten: %+v / %+v", res.Workflow.Steps[res.Name], res.Workflow.Steps["c"])
	}
	if res.Workflow.Steps["c"].In["text"] != "="+res.Name+".text" {
		t.Fatalf("consumer ref not rewritten: %+v", res.Workflow.Steps["c"])
	}
	res, err = p.Extract(Definition{Name: "nested"}, []string{"a"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Workflow.Steps["b"].In["text"] != "="+res.Name+".reply.user.name" || !reflect.DeepEqual(res.Inner.Outputs, Values{"reply": "=a.reply"}) {
		t.Fatalf("nested path ref not preserved: %+v / %+v", res.Workflow.Steps["b"], res.Inner.Outputs)
	}
	run, err := p.Start(t.Context(), "nested", nil)
	if err != nil || run.Outputs["name"] != "ALICE" {
		t.Fatalf("original workflow mutated or broken: %+v, %v", run, err)
	}
	// Run extracted outer workflow via unsaved begin/run.
	e, err := p.begin(newRun(Definition{Workflow: &res.Workflow}, nil, "extracted"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil || e.root.Outputs["name"] != "ALICE" {
		t.Fatalf("extracted workflow failed: %+v, %v", e.root, err)
	}

	// Cycle detection: extracting a and c when a -> b -> c.
	p = project(t, map[string]string{
		"cyc": `steps:
  a: {use: text.upper, in: {text: hi}}
  b: {use: text.upper, in: {text: =a.text}}
  c: {use: text.upper, in: {text: =b.text}}`,
	})
	if _, err := p.Extract(Definition{Name: "cyc"}, []string{"a", "c"}, nil, nil); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected cycle error, got %v", err)
	}

	// HTTP "extract" operation.
	p = project(t, map[string]string{
		"http_ex": `steps:
  a: {use: text.upper, in: {text: hi}}
  b: {use: text.upper, in: {text: =a.text}}
outputs: {text: =b.text}`,
	})
	client := runningBackend(t, p.dir)
	var httpRes ExtractResult
	if err := json.Unmarshal(request(t, client, "extract", "http_ex", []string{"a"}, []string{"a.text"}, nil)[0], &httpRes); err != nil {
		t.Fatal(err)
	}
	if httpRes.Name == "" || httpRes.Inner.Inputs["text"].Default != nil || httpRes.Workflow.Steps[httpRes.Name].In["text"] != "hi" {
		t.Fatalf("http extract: %+v", httpRes)
	}

	// Explicit input referencing an inner step is rejected cleanly.
	if _, err := p.Extract(Definition{Name: "http_ex"}, []string{"a", "b"}, []string{"b.text"}, nil); err == nil || !strings.Contains(err.Error(), "inner step") {
		t.Fatalf("expected inner step refusal, got %v", err)
	}

	// Real frontend encodeURIComponent(JSON.stringify(["steps", id])) view.positions keys.
	keyA, keyB, keyC := encodeStepHandle("a"), encodeStepHandle("b"), encodeStepHandle("c")
	if keyA != "%5B%22steps%22%2C%22a%22%5D" {
		t.Fatalf("unexpected encoded step handle: %q", keyA)
	}
	p = project(t, map[string]string{
		"fe_view": `steps:
  a: {use: text.upper, in: {text: hi}}
  b: {use: text.upper, in: {text: =a.text}}
  c: {use: text.upper, in: {text: =b.text}}
view:
  positions:
    "` + keyA + `": {x: 100, y: 200}
    "` + keyB + `": {x: 300, y: 400}
    "` + keyC + `": {x: 600, y: 300}`,
	})
	res, err = p.Extract(Definition{Name: "fe_view"}, []string{"a", "b"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	innerView := res.Inner.View.(Values)["positions"].(Values)
	outerView := res.Workflow.View.(map[string]any)["positions"].(Values)
	if !reflect.DeepEqual(innerView[keyA], Values{"x": float64(0), "y": float64(0)}) ||
		!reflect.DeepEqual(innerView[keyB], Values{"x": float64(200), "y": float64(200)}) {
		t.Fatalf("frontend inner view positions: %+v", innerView)
	}
	wantOuterKey := encodeStepHandle(res.Name)
	if !reflect.DeepEqual(outerView[wantOuterKey], Values{"x": float64(200), "y": float64(300)}) ||
		!reflect.DeepEqual(outerView[keyC], map[string]any{"x": float64(600), "y": float64(300)}) {
		t.Fatalf("frontend outer view positions (%q): %+v", wantOuterKey, outerView)
	}
	if _, leaked := outerView[keyA]; leaked {
		t.Fatalf("extracted step handle remained in outer view: %+v", outerView)
	}

	// Dangling =group.text and after: [group] must never be hijacked by the new extracted step name.
	p = project(t, map[string]string{
		"dangle": `steps:
  a: {use: text.upper, in: {text: hi}}
  d1: {use: text.upper, in: {text: =group.text}}
  d2: {use: text.upper, in: {text: hi}, after: [group]}`,
	})
	res, err = p.Extract(Definition{Name: "dangle"}, []string{"a"}, nil, nil)
	if err != nil {
		t.Fatalf("extract with dangling group refs failed: %v", err)
	}
	if res.Name == "group" {
		t.Fatalf("extract hijacked dangling reference name %q", res.Name)
	}

	// Broken unexposed inner step is rejected; optional unset input errors cleanly; defaulted input keeps Default on inner.
	p = project(t, map[string]string{
		"incomplete": `steps: {a: {use: text.upper}}`,
		"opt_in":     `steps: {r: {use: http.request, in: {url: "https://example.invalid"}}}`,
		"def_in":     `steps: {j: {use: text.join, in: {parts: [a, b]}}}`,
	})
	if _, err := p.Extract(Definition{Name: "incomplete"}, []string{"a"}, nil, nil); err == nil || !strings.Contains(err.Error(), "required port is missing") {
		t.Fatalf("expected broken unexposed inner step rejection, got %v", err)
	}
	if _, err := p.Extract(Definition{Name: "opt_in"}, []string{"r"}, []string{"r.headers"}, nil); err == nil || !strings.Contains(err.Error(), "optional and unset") {
		t.Fatalf("expected optional unset error, got %v", err)
	}
	res, err = p.Extract(Definition{Name: "def_in"}, []string{"j"}, []string{"j.separator"}, nil)
	if err != nil {
		t.Fatalf("extract defaulted input failed: %v", err)
	}
	if res.Inner.Inputs["separator"].Default != " " || res.Workflow.Steps[res.Name].In != nil {
		t.Fatalf("default should remain on inner.Inputs: inner=%+v outer=%+v", res.Inner.Inputs, res.Workflow.Steps[res.Name])
	}

	// Mixed valid and malformed view.positions must not panic or mutate original.
	origPosA := map[string]any{"x": float64(10), "y": float64(20)}
	origPosB := map[string]any{"x": float64(30), "y": float64(40)}
	mixed := Workflow{
		Steps: map[string]Step{
			"a": {Use: Definition{Name: "text.upper"}, In: Values{"text": "hi"}},
			"b": {Use: Definition{Name: "text.upper"}, In: Values{"text": "=a.text"}},
		},
		View: map[string]any{
			"positions": map[string]any{
				"step:a": origPosA,
				"step:b": origPosB,
				"bad1":   "not-a-map",
				"bad2":   map[string]any{"x": "nope", "y": float64(1)},
			},
		},
	}
	res, err = p.Extract(Definition{Workflow: &mixed}, []string{"a"}, nil, nil)
	if err != nil {
		t.Fatalf("mixed view extract failed: %v", err)
	}
	if origPosA["x"] != float64(10) || origPosA["y"] != float64(20) {
		t.Fatalf("splitView mutated original view position: %+v", origPosA)
	}
	if res.Inner.View.(Values)["positions"].(Values)["step:a"].(Values)["x"] != float64(0) {
		t.Fatalf("inner view position not shifted: %+v", res.Inner.View)
	}

	// Save rejects dotted names and read-only plugin workflow names without creating a file.
	p = project(t, map[string]string{})
	p.nodes["plugflow"] = Node{Name: "plugflow", Workflow: &Workflow{Outputs: Values{"text": "hi"}}, Version: ""}
	for _, badName := range []string{"a.b", "a=b", "a b", "plugflow"} {
		if _, err := p.Save(badName, "", json.RawMessage(`{"steps":{},"outputs":{"text":"hi"}}`)); err == nil {
			t.Fatalf("Save accepted invalid/plugin name %q", badName)
		}
		if _, err := os.Stat(filepath.Join(p.dir, badName+".flow")); !os.IsNotExist(err) {
			t.Fatalf("Save created file for rejected name %q", badName)
		}
	}
	if err := os.MkdirAll(filepath.Join(p.dir, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p.dir, "sub", "read.flow"), []byte("outputs: {text: hi}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := p.loadFlows(filepath.Join(p.dir, "sub"), "sub."); err != nil {
		t.Fatal(err)
	}
	if p.nodes["sub.read"].Version != "" {
		t.Fatalf("plugin workflow must have empty Version, got %q", p.nodes["sub.read"].Version)
	}
}

func TestMixedPortFileAndSecret(t *testing.T) {
	p := fileProject(t, map[string]string{
		"sample.txt": "hello-file",
		"nodes/mixed.node": `doc: Mix spaced, file, and secret inputs.
inputs:
  "display name": text
  doc: file
  token: secret
outputs:
  text: text
run:
  args: [python3, /dev/null]
  files: {in.txt: =inputs.doc}
  env: {TOK: =inputs.token}
  stdout: text
`,
	})
	script := filepath.Join(p.dir, "nodes", "mixed.py")
	writeFiles(t, p.dir, map[string]string{
		"nodes/mixed.py":   "import os, pathlib\nprint(pathlib.Path('in.txt').read_text() + ':' + os.environ['TOK'])\n",
		"nodes/mixed.node": "doc: Mix spaced, file, and secret inputs.\ninputs:\n  \"display name\": text\n  doc: file\n  token: secret\noutputs:\n  text: text\nrun:\n  args: [python3, " + script + "]\n  files: {in.txt: =inputs.doc}\n  env: {TOK: =inputs.token}\n  stdout: text\n",
	})
	if err := p.load(); err != nil {
		t.Fatal(err)
	}
	if err := p.SetSecret("tok", "super-secret-value"); err != nil {
		t.Fatal(err)
	}
	run, err := p.Start(t.Context(), "mixed", Values{"display name": "Ada", "doc": "sample.txt", "token": "tok"})
	if err != nil {
		t.Fatalf("mixed port run failed: %v", err)
	}
	got, _ := run.Outputs["text"].(string)
	if !strings.Contains(got, "hello-file:") || strings.Contains(got, "super-secret-value") {
		t.Fatalf("expected staged file contents and redacted secret, got %q", got)
	}
}

func TestUnicodeSpacedPackedOutput(t *testing.T) {
	p := fileProject(t, map[string]string{
		"nodes/nbsp.node": "doc: Output key with NBSP.\noutputs: {\"first\u00a0name\": text, age: number}\nrun: python3 nbsp.py\n",
		"nodes/nbsp.py":   "import json\nprint(json.dumps({'first\\u00a0name': 'Grace', 'age': 85}))\n",
		"outer.flow":      "steps:\n  r: {use: choose, in: {if: true, then: nbsp, else: nbsp}}\noutputs: {res: =r.result}\n",
	})
	desc, err := p.Describe("outer")
	if err != nil {
		t.Fatal(err)
	}
	if got := desc.Outputs["res"].Type.String(); got != "object" {
		t.Fatalf("expected unshaped object for U+00A0 key, got %q", got)
	}
	text, err := desc.Outputs["res"].Type.MarshalText()
	if err != nil || string(text) != "object" {
		t.Fatalf("MarshalText: %q, %v", text, err)
	}
	res, err := p.Extract(Definition{Name: "outer"}, []string{"r"}, nil, nil)
	if err != nil {
		t.Fatalf("extract U+00A0 workflow: %v", err)
	}
	raw, _ := json.Marshal(res.Workflow)
	if _, err := p.Save("nbsp_saved", "", raw); err != nil {
		t.Fatalf("save extracted U+00A0 workflow: %v", err)
	}
	reopened, err := Open(p.dir)
	if err != nil {
		t.Fatalf("reopen U+00A0 workflow: %v", err)
	}
	run, err := reopened.Start(t.Context(), "nbsp_saved", nil)
	if err != nil || !reflect.DeepEqual(run.Outputs["res"], Values{"first\u00a0name": "Grace", "age": float64(85)}) {
		t.Fatalf("reopened U+00A0 run: %+v, %v", run, err)
	}
}

func TestRunPartVersionAndRootDiagnostics(t *testing.T) {
	v1 := "steps:\n  a: {use: text.upper, in: {text: one}}\n  b: {use: text.join, in: {parts: [=a.text, two]}}\noutputs: {out: =b.text}\n"
	p := fileProject(t, map[string]string{
		"ver.flow":      v1,
		"bad_in.flow":   "inputs: {doc: file}\nsteps:\n  r: {use: file.save, in: {file: =inputs.doc, path: out.txt}}\noutputs: {path: =r.path}\n",
		"bad_step.flow": "inputs: {x: text}\nsteps:\n  z: {use: absent}\n  b: {use: text.upper, in: {text: =z.out}}\n",
	})
	client := runningBackend(t, p.dir)
	var before Node
	json.Unmarshal(request(t, client, "show", "ver")[0], &before)
	v2 := "steps:\n  w: {use: file.write, in: {path: marker.txt, text: wrote}}\n  a: {use: text.upper, in: {text: one}, after: [w]}\n  b: {use: text.join, in: {parts: [=a.text, two]}}\noutputs: {out: =b.text}\n"
	writeFiles(t, p.dir, map[string]string{"ver.flow": v2})
	if err := client.Call(t.Context(), "run part", []any{"ver", "b", Values{}, "", before.Version}, func(json.RawMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "changed on disk") {
		t.Fatalf("expected stale version rejection, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "marker.txt")); !os.IsNotExist(err) {
		t.Fatal("stale run part wrote marker.txt")
	}
	var after Node
	json.Unmarshal(request(t, client, "show", "ver")[0], &after)
	var id string
	json.Unmarshal(request(t, client, "run part", "ver", "b", Values{}, "", after.Version)[0], &id)
	frames := request(t, client, "runs follow", id)
	var run Record
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Unsaved || run.Node != "ver" || run.Step != "b" || run.Outputs["text"] != "ONE two" {
		t.Fatalf("current-version run part: %+v", run)
	}
	var againID string
	json.Unmarshal(request(t, client, "runs again", id)[0], &againID)
	frames = request(t, client, "runs follow", againID)
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" || run.Unsaved || run.Node != "ver" || run.Step != "b" {
		t.Fatalf("runs again after versioned run part: %+v", run)
	}

	// Root startup input errors omit step "(inline)", while broken upstream steps use saved workflow name.
	err := client.Call(t.Context(), "run part", []any{"bad_in", "r", Values{"doc": "missing-file.txt"}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.HasPrefix(err.Error(), `input "doc":`) || strings.Contains(err.Error(), "(inline)") {
		t.Fatalf("expected root input diagnostic without (inline), got %v", err)
	}
	err = client.Call(t.Context(), "run part", []any{"bad_step", "b", Values{"x": "hi"}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.Contains(err.Error(), `step "bad_step/z"`) || strings.Contains(err.Error(), "(inline)") {
		t.Fatalf("expected named upstream step error, got %v", err)
	}
}

func TestSaveExistingDottedAndSpaced(t *testing.T) {
	p := fileProject(t, map[string]string{
		"sales.v1.flow":     "outputs: {text: v1}\n",
		"daily report.flow": "outputs: {text: r1}\n",
	})
	for _, name := range []string{"sales.v1", "daily report"} {
		orig, err := p.Describe(name)
		if err != nil {
			t.Fatal(err)
		}
		updated, err := p.Save(name, orig.Version, json.RawMessage(`{"steps":{},"outputs":{"text":"updated"}}`))
		if err != nil || updated.Workflow.Outputs["text"] != "updated" {
			t.Fatalf("save existing %q failed: %+v, %v", name, updated, err)
		}
		if _, err := p.Save(name, "", json.RawMessage(`{"steps":{},"outputs":{"text":"dup"}}`)); err == nil || !strings.Contains(err.Error(), "already exists") {
			t.Fatalf("overwrite without basedOn %q: %v", name, err)
		}
	}
	for _, badName := range []string{"foo.bar", "my flow", "my\u00a0flow"} {
		if _, err := p.Save(badName, "", json.RawMessage(`{"steps":{},"outputs":{"text":"x"}}`)); err == nil || !strings.Contains(err.Error(), "whitespace") {
			t.Fatalf("new invalid name %q: %v", badName, err)
		}
		if _, err := os.Stat(filepath.Join(p.dir, badName+".flow")); !os.IsNotExist(err) {
			t.Fatalf("file created for %q", badName)
		}
	}
	p.nodes["pack.shout"] = Node{Name: "pack.shout", Workflow: &Workflow{Outputs: Values{"text": "hi"}}, Version: ""}
	for _, taken := range []string{"pack.shout", "text.upper"} {
		if _, err := p.Save(taken, "", json.RawMessage(`{"steps":{},"outputs":{"text":"x"}}`)); err == nil || !strings.Contains(err.Error(), "already exists") {
			t.Fatalf("colliding name %q: %v", taken, err)
		}
	}
}

func TestToolForwardingAndScopedExtract(t *testing.T) {
	p := project(t, map[string]string{
		"flow": `steps:
  a:
    use: agent
    in:
      goal: test
      model: script
      tools:
        - {use: text.upper, in: {text: fixed}}
        - text.words
      max: 3
outputs: {answer: =a.result}`,
		"typed_ref": `inputs: {ts: "list of node() gives text"}
steps:
  a: {use: agent, in: {goal: test, model: script, tools: =inputs.ts, max: 1}}
outputs: {answer: =a.result}`,
		"unary_guard": `inputs: {f: node(any) gives text}
steps:
  a: {use: {inputs: {f: node(any) gives text}, steps: {}, outputs: {f: =inputs.f}}, in: {f: {use: text.upper, in: {text: fixed}}}}`,
		"partial_consumer": `steps:
  ok: {use: text.upper, in: {text: hi}}
  writer: {use: file.write, in: {text: =ok.text}}`,
	})
	turn := 0
	scriptModel := Node{Name: "script", Doc: "Scripted model.", Inputs: Ports{"request": {Type: typ("object")}}, Outputs: Ports{"reply": {Type: typ("object{text: text, calls: list of object}")}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			turn++
			if turn == 1 {
				return Values{"reply": Values{"text": "", "calls": []any{
					Values{"id": "c1", "name": "text_upper", "input": Values{}},
					Values{"id": "c2", "name": "text_words", "input": Values{"text": "one two"}},
				}}}, nil
			}
			msgs := in["request"].(Values)["messages"].([]any)
			return Values{"reply": Values{"text": msgs[2].(Values)["text"].(string) + "|" + msgs[3].(Values)["text"].(string), "calls": []any{}}}, nil
		},
	}
	p.nodes["script"] = scriptModel
	if report := p.Check(Definition{Name: "typed_ref"}); len(report.Problems) != 0 {
		t.Fatalf("typed list of node() gives text rejected by agent.tools: %+v", report)
	}
	if report := p.Check(Definition{Name: "unary_guard"}); !strings.Contains(Problems(report.Problems).Error(), "leave one input open") {
		t.Fatalf("ordinary unary node(any) accepted 0-input node: %+v", report)
	}
	res, err := p.Extract(Definition{Name: "flow"}, []string{"a"}, []string{"a.tools"}, nil)
	if err != nil {
		t.Fatalf("extract agent with a.tools failed: %v", err)
	}
	// Run inline extracted wrapper with mixed [0-input, 1-input] tools.
	e, err := p.begin(newRun(Definition{Workflow: &res.Workflow}, nil, "ex_agent"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil || e.root.Outputs["answer"] != `"FIXED"|2` {
		t.Fatalf("inline extracted agent wrapper: %+v, %v", e.root, err)
	}
	// Save extracted wrapper to .flow, reload, and verify both mixed tools and typed list of node() gives text pass.
	writeFiles(t, p.dir, map[string]string{
		"nodes/script.node": "doc: Scripted model.\ninputs: {request: object}\noutputs: {reply: \"object{text: text, calls: list of object}\"}\nrun: python3 script.py\n",
		"nodes/script.py":   "import json, sys\nreq = json.load(sys.stdin)['request']\nif len(req['messages']) == 1:\n  json.dump({'reply': {'text': '', 'calls': [{'id':'c1','name':'text_upper','input':{}}, {'id':'c2','name':'text_words','input':{'text':'one two'}}]}}, sys.stdout)\nelse:\n  m = req['messages']\n  json.dump({'reply': {'text': m[2]['text'] + '|' + m[3]['text'], 'calls': []}}, sys.stdout)\n",
	})
	rawInner, _ := json.Marshal(res.Inner)
	if _, err := p.Save("wrapped_agent", "", rawInner); err != nil {
		t.Fatalf("save wrapped_agent: %v", err)
	}
	reloaded, err := Open(p.dir)
	if err != nil {
		t.Fatal(err)
	}
	outer := res.Workflow
	outerStep := outer.Steps[res.Name]
	outerStep.Use = Definition{Name: "wrapped_agent"}
	outer.Steps[res.Name] = outerStep
	e, err = reloaded.begin(newRun(Definition{Workflow: &outer}, nil, "saved_ex_agent"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil || e.root.Outputs["answer"] != `"FIXED"|2` {
		t.Fatalf("saved extracted agent wrapper: %+v, %v", e.root, err)
	}
	typedWrapper := Definition{Workflow: &Workflow{
		Inputs: Ports{"ts": {Type: typ("list of node() gives text")}},
		Steps:  map[string]Step{"w": {Use: Definition{Name: "wrapped_agent"}, In: Values{"tools": "=inputs.ts"}}},
	}}
	if report := reloaded.Check(typedWrapper); len(report.Problems) != 0 {
		t.Fatalf("saved wrapped_agent rejected typed list of node() gives text: %+v", report)
	}

	// Finding I: untouched missing writer.path does not veto extracting ok; incomplete {x: 0} view entry does not panic.
	res, err = p.Extract(Definition{Name: "partial_consumer"}, []string{"ok"}, nil, nil)
	if err != nil {
		t.Fatalf("extract ok with missing writer.path failed: %v", err)
	}
	incomplete := Workflow{
		Steps: map[string]Step{
			"a": {Use: Definition{Name: "text.upper"}, In: Values{"text": "hi"}},
			"b": {Use: Definition{Name: "text.upper"}, In: Values{"text": "=a.text"}},
		},
		View: map[string]any{
			"positions": map[string]any{
				"step:a": map[string]any{"x": float64(0)},
				"step:b": map[string]any{"x": float64(50), "y": float64(60)},
			},
		},
	}
	res, err = p.Extract(Definition{Workflow: &incomplete}, []string{"a", "b"}, nil, nil)
	if err != nil {
		t.Fatalf("incomplete view coordinate extract failed: %v", err)
	}
	if !reflect.DeepEqual(res.Inner.View.(Values)["positions"], Values{"step:b": Values{"x": float64(0), "y": float64(0)}}) {
		t.Fatalf("unexpected inner view positions: %+v", res.Inner.View)
	}
}

func TestZeroInputInlineCycleAndPassiveConsumer(t *testing.T) {
	// F1: saved (inline).flow calling use: "(inline)" must report cycle without stack overflow.
	p := fileProject(t, map[string]string{
		"(inline).flow": "inputs: {tools: \"list of node(any) gives any\"}\nsteps:\n  again: {use: \"(inline)\", in: {tools: =inputs.tools}}\n",
	})
	report := p.Check(Definition{Name: "(inline)"})
	if !strings.Contains(Problems(report.Problems).Error(), "calls itself") {
		t.Fatalf("expected cycle error for (inline).flow, got %+v", report)
	}

	// F2: tools fed to both agent.tools and list.length keeps acceptZeroInput; strict map rejects 0-input box.
	p = fileProject(t, map[string]string{
		"nodes/script.node": "doc: Scripted model.\ninputs: {request: object}\noutputs: {reply: \"object{text: text, calls: list of object}\"}\nrun: python3 script.py\n",
		"nodes/script.py":   "import json, sys\nreq = json.load(sys.stdin)['request']\nif len(req['messages']) == 1:\n  json.dump({'reply': {'text': '', 'calls': [{'id':'c1','name':'text_upper','input':{}}, {'id':'c2','name':'text_words','input':{'text':'one two'}}]}}, sys.stdout)\nelse:\n  m = req['messages']\n  json.dump({'reply': {'text': m[2]['text'] + '|' + m[3]['text'], 'calls': []}}, sys.stdout)\n",
		"combo.flow": `inputs: {tools: "list of node(any) gives any"}
steps:
  count: {use: list.length, in: {items: =inputs.tools}}
  a: {use: agent, in: {goal: test, model: script, tools: =inputs.tools, max: 3}}
outputs: {answer: =a.result, count: =count.count}`,
		"caller.flow": `steps:
  c:
    use: combo
    in:
      tools:
        - {use: text.upper, in: {text: fixed}}
        - text.words
outputs: {answer: =c.answer, count: =c.count}`,
		"strict.flow": `inputs: {f: node(any) gives text}
steps:
  m: {use: map, in: {over: [hi], do: =inputs.f}}`,
		"strict_caller.flow": `steps:
  s: {use: strict, in: {f: {use: text.upper, in: {text: fixed}}}}`,
	})
	run, err := p.Start(t.Context(), "caller", nil)
	if err != nil || run.Outputs["answer"] != `"FIXED"|2` || run.Outputs["count"] != float64(2) {
		t.Fatalf("full run combo: %+v, %v", run, err)
	}
	client := runningBackend(t, p.dir)
	var id string
	json.Unmarshal(request(t, client, "run part", "caller", "c", Values{}, "", "")[0], &id)
	frames := request(t, client, "runs follow", id)
	var partRun Record
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["answer"] != `"FIXED"|2` || partRun.Outputs["count"] != float64(2) {
		t.Fatalf("run part combo: %+v", partRun)
	}
	// Round 4 #3: slicing combo directly to count (list.length) keeps tools accepting 0-input boxed nodes.
	toolsArg := []any{Values{"use": "text.upper", "in": Values{"text": "fixed"}}, "text.words"}
	json.Unmarshal(request(t, client, "run part", "combo", "count", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["count"] != float64(2) {
		t.Fatalf("combo --to count with mixed tools: %+v", partRun)
	}
	// Extracted counter sub-workflow (and list of any counter workflow) preserves passive safety for full and partial runs.
	exCount, err := p.Extract(Definition{Name: "combo"}, []string{"count"}, []string{"count.items"}, nil)
	if err != nil {
		t.Fatalf("extract count from combo: %v", err)
	}
	rawCountWF, _ := json.Marshal(exCount.Inner)
	if _, err := p.Save("count_wf", "", rawCountWF); err != nil {
		t.Fatalf("save count_wf: %v", err)
	}
	writeFiles(t, p.dir, map[string]string{
		"count_any.flow": "inputs: {items: \"list of any\"}\nsteps:\n  count: {use: list.length, in: {items: =inputs.items}}\noutputs: {count: =count.count}\n",
		"combo_wf.flow": `inputs: {tools: "list of node(any) gives any"}
steps:
  count_wf: {use: count_wf, in: {items: =inputs.tools}}
  count_any: {use: count_any, in: {items: =inputs.tools}}
  a: {use: agent, in: {goal: test, model: script, tools: =inputs.tools, max: 3}}
outputs: {answer: =a.result, count: =count_wf.count, count_any: =count_any.count}`,
	})
	json.Unmarshal(request(t, client, "run part", "combo_wf", "count_wf", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["count"] != float64(2) {
		t.Fatalf("combo_wf --to count_wf: %+v", partRun)
	}
	json.Unmarshal(request(t, client, "run part", "combo_wf", "count_any", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["count"] != float64(2) {
		t.Fatalf("combo_wf --to count_any: %+v", partRun)
	}
	json.Unmarshal(request(t, client, "run", "combo_wf", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["answer"] != `"FIXED"|2` || partRun.Outputs["count"] != float64(2) || partRun.Outputs["count_any"] != float64(2) {
		t.Fatalf("full run combo_wf: %+v", partRun)
	}
	if report := p.Check(Definition{Name: "strict_caller"}); !strings.Contains(Problems(report.Problems).Error(), "leave one input open") {
		t.Fatalf("strict map accepted 0-input box: %+v", report)
	}
	// Round 5 Finding C: passive child declaring strict typed node input must NOT advertise childZero.
	writeFiles(t, p.dir, map[string]string{
		"count_strict.flow": "inputs: {items: \"list of node(text) gives text\"}\nsteps:\n  c: {use: list.length, in: {items: =inputs.items}}\noutputs: {count: =c.count}\n",
		"strict_parent.flow": `inputs: {tools: "list of node(any) gives any"}
steps:
  cs: {use: count_strict, in: {items: =inputs.tools}}
  a: {use: agent, in: {goal: test, model: script, tools: =inputs.tools, max: 3}}
outputs: {count: =cs.count, answer: =a.result}`,
		"strict_parent_bad.flow": `steps:
  s: {use: strict_parent, in: {tools: [{use: text.upper, in: {text: fixed}}]}}`,
		"strict_parent_ok.flow": `steps:
  s: {use: strict_parent, in: {tools: [text.upper]}}`,
		// Round 5 Finding D: indexed passive read (=inputs.tools.0) marks tools usedSafe for full & partial runs.
		"preview_combo.flow": `inputs: {tools: "list of node(any) gives any"}
steps:
  preview: {use: json.format, in: {value: =inputs.tools.0}}
  a: {use: agent, in: {goal: test, model: script, tools: =inputs.tools, max: 3}}
outputs: {text: =preview.text, answer: =a.result}`,
	})
	if err := p.load(); err != nil {
		t.Fatal(err)
	}
	if report := p.Check(Definition{Name: "strict_parent_bad"}); !strings.Contains(Problems(report.Problems).Error(), "leave one input open") {
		t.Fatalf("strict_parent_bad accepted 0-input tool: %+v", report)
	}
	if _, err := p.Start(t.Context(), "strict_parent_bad", nil); err == nil || !strings.Contains(err.Error(), "leave one input open") {
		t.Fatalf("strict_parent_bad started with 0-input tool: %v", err)
	}
	if report := p.Check(Definition{Name: "strict_parent_ok"}); len(report.Problems) != 0 {
		t.Fatalf("strict_parent_ok rejected open text.upper: %+v", report)
	}
	json.Unmarshal(request(t, client, "run part", "preview_combo", "preview", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["text"] == "" {
		t.Fatalf("preview_combo --to preview: %+v", partRun)
	}
	wantPreview := partRun.Outputs["text"]
	json.Unmarshal(request(t, client, "run", "preview_combo", Values{"tools": toolsArg}, "", "")[0], &id)
	frames = request(t, client, "runs follow", id)
	json.Unmarshal(frames[len(frames)-1], &partRun)
	if partRun.State != "done" || partRun.Outputs["answer"] != `"FIXED"|2` || partRun.Outputs["text"] != wantPreview {
		t.Fatalf("full run preview_combo: %+v", partRun)
	}
	// Round 6 Finding E: extracting preview preserves indexed =inputs.tools.0 passive safety for full and sliced runs.
	exPreview, err := p.Extract(Definition{Name: "preview_combo"}, []string{"preview"}, nil, nil)
	if err != nil {
		t.Fatalf("extract preview from preview_combo: %v", err)
	}
	e, err := p.begin(newRun(Definition{Workflow: &exPreview.Workflow}, Values{"tools": toolsArg}, "ex_preview"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil {
		t.Fatalf("extracted preview_combo full run: %v", err)
	}
	if e.root.Outputs["answer"] != `"FIXED"|2` || e.root.Outputs["text"] != wantPreview {
		t.Fatalf("extracted preview_combo full run: %+v", e.root)
	}
	sliced, err := p.RunPart(Definition{Workflow: &exPreview.Workflow}, exPreview.Name)
	if err != nil {
		t.Fatalf("RunPart on extracted preview_combo: %v", err)
	}
	e, err = p.begin(newRun(Definition{Workflow: sliced}, Values{"tools": toolsArg}, "ex_preview_part"))
	if err == nil {
		err = e.run(t.Context())
	}
	if err != nil {
		t.Fatalf("extracted preview_combo sliced run: %v", err)
	}
	if e.root.Outputs["text"] != wantPreview {
		t.Fatalf("extracted preview_combo sliced run: %+v", e.root)
	}
}

func TestSaveGuardsAndOptionalRejection(t *testing.T) {
	p := fileProject(t, map[string]string{
		"broken.flow":        "steps: [\n",
		"unknown_field.flow": "bogus: true\nsteps: {}\n",
		"dup.flow":           "outputs: {text: hi}\n",
		"nodes/dup.node":     "doc: Duplicate\noutputs: {text: text}\nrun: cat\n",
		"opt.flow":           "inputs: {x: {type: text, optional: true}}\noutputs: {x: =inputs.x}\n",
	})
	byName := map[string]Node{}
	for _, node := range p.Nodes() {
		byName[node.Name] = node
	}
	// Only readable malformed root workflows expose a repair version. All require protection against blind replacement.
	for _, name := range []string{"broken", "unknown_field", "dup"} {
		node := byName[name]
		if node.Workflow != nil || node.Problem == "" || (node.Version == "") != (name == "dup") {
			t.Fatalf("%s has incorrect repair metadata: %+v", name, node)
		}
		path := filepath.Join(p.dir, name+".flow")
		before, _ := os.ReadFile(path)
		if _, err := p.Save(name, "", json.RawMessage(`{"steps":{},"outputs":{"text":"new"}}`)); err == nil {
			t.Fatalf("Save overwrote failed/duplicate node %q", name)
		}
		after, _ := os.ReadFile(path)
		if string(before) != string(after) {
			t.Fatalf("Save mutated %s", path)
		}
	}
	// K2: decoded opt.flow stays editable, Save rejects optional: true without touching disk, then corrected Save succeeds.
	optNode := byName["opt"]
	if optNode.Workflow == nil || optNode.Version == "" {
		t.Fatalf("decoded opt.flow should keep Workflow and Version: %+v", optNode)
	}
	optPath := filepath.Join(p.dir, "opt.flow")
	beforeOpt, _ := os.ReadFile(optPath)
	if _, err := p.Save("opt", optNode.Version, json.RawMessage(`{"inputs":{"x":{"type":"text","optional":true}},"steps":{},"outputs":{"x":"=inputs.x"}}`)); err == nil || !strings.Contains(err.Error(), "workflow inputs") {
		t.Fatalf("expected optional input save rejection, got %v", err)
	}
	afterOpt, _ := os.ReadFile(optPath)
	if string(beforeOpt) != string(afterOpt) {
		t.Fatal("rejected Save mutated opt.flow on disk")
	}
	fixed, err := p.Save("opt", optNode.Version, json.RawMessage(`{"inputs":{"x":"text"},"steps":{},"outputs":{"x":"=inputs.x"}}`))
	if err != nil || fixed.Version == optNode.Version {
		t.Fatalf("corrected Save failed: %+v, %v", fixed, err)
	}
	if _, err := p.Describe("opt"); err != nil {
		t.Fatalf("Describe(opt) after fix failed: %v", err)
	}
}

func TestExtractNestedBoxCoverage(t *testing.T) {
	p := project(t, map[string]string{
		"bad_box": `steps:
  ok: {use: text.upper, in: {text: hi}}
  a:
    use: agent
    in:
      goal: go
      model: {use: {inputs: {request: object}, steps: {}, outputs: {reply: {text: ok, calls: []}}}}
      tools:
        - {use: number.add, in: {a: =ok.text, b: 1}}`,
		"good_box_missing_goal": `steps:
  ok: {use: text.upper, in: {text: hi}}
  a:
    use: agent
    in:
      model: {use: {inputs: {request: object}, steps: {}, outputs: {reply: {text: ok, calls: []}}}}
      tools:
        - {use: text.upper, in: {text: =ok.text}}`,
	})
	if _, err := p.Extract(Definition{Name: "bad_box"}, []string{"ok"}, nil, nil); err == nil || !strings.Contains(err.Error(), "needs number, got text") {
		t.Fatalf("expected nested boxed text-to-number rejection, got %v", err)
	}
	if _, err := p.Extract(Definition{Name: "good_box_missing_goal"}, []string{"ok"}, nil, nil); err != nil {
		t.Fatalf("unrelated missing a.goal blocked extracting ok: %v", err)
	}
	// Round 4 #5: top-level step named group/worker must not be mistaken for an inner step of extracted "group".
	slashOuter := Workflow{
		Steps: map[string]Step{
			"ok":           {Use: Definition{Name: "text.upper"}, In: Values{"text": "hi"}},
			"group/worker": {Use: Definition{Name: "number.add"}, In: Values{"a": "=ok.text", "b": float64(1)}},
		},
	}
	if _, err := p.Extract(Definition{Workflow: &slashOuter}, []string{"ok"}, nil, nil); err == nil || !strings.Contains(err.Error(), "needs number, got text") {
		t.Fatalf("expected rejection for top-level group/worker mismatch, got %v", err)
	}
}

func TestRootInputNormalization(t *testing.T) {
	p := fileProject(t, map[string]string{
		"good.txt": "payload",
		"use_file.flow": `inputs: {use: file}
steps:
  r: {use: file.save, in: {file: =inputs.use, path: out.txt}}
outputs: {path: =r.path}`,
		"tool_in.flow": `inputs: {tools: "list of node(any) gives any"}
steps:
  a: {use: agent, in: {goal: go, model: {use: {inputs: {request: object}, steps: {}, outputs: {reply: {text: ok, calls: []}}}}, tools: =inputs.tools}}
outputs: {text: =a.result}`,
		"bad_step.flow": `inputs: {x: text}
steps:
  z: {use: absent}
  b: {use: text.upper, in: {text: =z.out}}`,
	})
	client := runningBackend(t, p.dir)
	// 1. Input literally named "use" with missing file reports input "use": without step prefix.
	err := client.Call(t.Context(), "run part", []any{"use_file", "r", Values{"use": "missing.txt"}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.HasPrefix(err.Error(), `input "use":`) || strings.Contains(err.Error(), `step "`) || strings.Contains(err.Error(), "(inline)") {
		t.Fatalf("expected bare input \"use\" error, got %v", err)
	}
	var id string
	json.Unmarshal(request(t, client, "run part", "use_file", "r", Values{"use": "good.txt"}, "", "")[0], &id)
	frames := request(t, client, "runs follow", id)
	var run Record
	json.Unmarshal(frames[len(frames)-1], &run)
	if run.State != "done" {
		t.Fatalf("valid file input named use failed: %+v", run)
	}
	// 2. Nested boxed-node error in root input tools.0 reports input "tools.0.use": without step prefix.
	err = client.Call(t.Context(), "run part", []any{"tool_in", "a", Values{"tools": []any{Values{"use": "absent"}}}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.HasPrefix(err.Error(), `input "tools.0.use":`) || strings.Contains(err.Error(), `step "`) {
		t.Fatalf("expected bare input \"tools.0.use\" error, got %v", err)
	}
	// 3. Genuine step "use" error stays prefixed with step "bad_step/z", input "use":.
	err = client.Call(t.Context(), "run part", []any{"bad_step", "b", Values{"x": "hi"}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.Contains(err.Error(), `step "bad_step/z", input "use":`) {
		t.Fatalf("expected step-prefixed error for bad_step/z, got %v", err)
	}
	// 4. Round 4 #6: slash inside root input port name stays intact (team/tools.0.use).
	writeFiles(t, p.dir, map[string]string{
		"slash_in.flow": "inputs: {\"team/tools\": \"list of node(any) gives any\"}\nsteps:\n  a: {use: agent, in: {goal: go, model: {use: {inputs: {request: object}, steps: {}, outputs: {reply: {text: ok, calls: []}}}}, tools: \"=inputs.team/tools\"}}\n",
	})
	err = client.Call(t.Context(), "run part", []any{"slash_in", "a", Values{"team/tools": []any{Values{"use": "absent"}}}, "", ""}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.HasPrefix(err.Error(), `input "team/tools.0.use":`) || strings.Contains(err.Error(), `step "`) {
		t.Fatalf("expected input \"team/tools.0.use\" error, got %v", err)
	}
}

func TestRunPartInputCards(t *testing.T) {
	p := project(t, map[string]string{"x": `inputs: {keep: text, drop: text}
steps: {upper: {use: text.upper, in: {text: =inputs.keep}}}
view:
  cards:
    inputs:
      - {id: "", title: Main, ports: [drop]}
      - {id: in2, title: More, ports: [drop, keep]}
      - {id: in3, ports: [drop]}
    outputs: [{id: out2, ports: []}]
  positions:
    '["inputs"]': {x: 1, y: 2}
    '%5B%22cards%22%2C%22inputs%22%2C%22in2%22%5D': {x: 3, y: 4}
    '["cards","inputs","in3"]': {x: 5, y: 6}
    '["cards","outputs","in2"]': {x: 7, y: 8}
    '["steps","upper"]': {x: 9, y: 10}`})
	part, err := p.RunPart(Definition{Name: "x"}, "upper")
	if err != nil {
		t.Fatal(err)
	}
	want := Values{
		"cards": Values{"inputs": []any{
			Values{"id": "", "title": "Main", "ports": []any{}},
			Values{"id": "in2", "title": "More", "ports": []any{"keep"}},
		}},
		"positions": Values{
			`["inputs"]`: Values{"x": 1.0, "y": 2.0},
			"%5B%22cards%22%2C%22inputs%22%2C%22in2%22%5D": Values{"x": 3.0, "y": 4.0},
			`["steps","upper"]`:                            Values{"x": 9.0, "y": 10.0},
		},
	}
	if !reflect.DeepEqual(part.View, want) {
		t.Fatalf("part view: %#v", part.View)
	}
}

func TestRunPartCardClaims(t *testing.T) {
	p := project(t, map[string]string{"sample": `inputs: {a: text, b: text, drop: text}
steps: {s: {use: text.contains, in: {text: =inputs.a, part: =inputs.b}}}
view:
  cards:
    inputs:
      - {id: first, ports: [drop]}
      - {id: first, ports: [a]}
      - {id: second, ports: [b, b]}
      - {id: third, ports: [b]}
  positions:
    '["cards","inputs","first"]': {x: 1, y: 2}
    '["cards","inputs","second"]': {x: 3, y: 4}
    '["cards","inputs","third"]': {x: 5, y: 6}`})
	part, err := p.RunPart(Definition{Name: "sample"}, "s")
	if err != nil {
		t.Fatal(err)
	}
	want := Values{
		"cards":     Values{"inputs": []any{Values{"id": "second", "ports": []any{"b"}}}},
		"positions": Values{`["cards","inputs","second"]`: Values{"x": 3.0, "y": 4.0}},
	}
	if !reflect.DeepEqual(part.View, want) {
		t.Fatalf("duplicate claims changed card ownership: %#v", part.View)
	}
}
