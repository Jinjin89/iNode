package inode

import (
	"io"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func addOpenAI(t *testing.T, p *Project) {
	t.Helper()
	source, err := filepath.Abs("examples/openai")
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Add(t.Context(), source, io.Discard); err != nil {
		t.Fatal(err)
	}
}

func fitsAt(t *testing.T, p *Project, name, path string) FitsResult {
	t.Helper()
	result, err := p.Fits(Definition{Name: name}, strings.Split(path, "."), "")
	if err != nil || result.Candidates == nil {
		t.Fatalf("%s %s: %+v, %v", name, path, result, err)
	}
	return result
}

func candidateAt(t *testing.T, result FitsResult, name, status string) FitCandidate {
	t.Helper()
	for _, c := range result.Candidates {
		if c.Name == name {
			if c.Status != status || (status == "incompatible" || status == "unchecked") && c.Reason == "" {
				t.Fatalf("want %s, got %+v", status, c)
			}
			return c
		}
	}
	t.Fatalf("missing %s in %+v", name, result)
	return FitCandidate{}
}

func TestFitsAgentModel(t *testing.T) {
	p := project(t, map[string]string{"ask": `steps: {a: {use: agent, in: {goal: go, model: openai.chat}}}`})
	before := fitsAt(t, p, "agent", "model")
	if before.Kind != "box" || before.Box.AcceptsZero || !strings.Contains(before.Expected, "messages: list of object") {
		t.Fatal(before)
	}
	candidateAt(t, before, "data.value", "unchecked")
	for _, c := range before.Candidates {
		if c.Name == "openai.chat" || c.Name == "ask" || c.Status == "ready" {
			t.Fatal(c)
		}
	}
	addOpenAI(t, p)
	for _, result := range []FitsResult{fitsAt(t, p, "agent", "in.model"), fitsAt(t, p, "ask", "steps.a.in.model")} {
		chat := candidateAt(t, result, "openai.chat", "needs_fill")
		if result.Candidates[0].Name != chat.Name || chat.Mode != "box" || !slices.Equal(chat.CallerInputs, []string{"request"}) || !slices.Equal(chat.FillInputs, []string{"key"}) {
			t.Fatal(result.Candidates)
		}
		candidateAt(t, result, "openai.ask", "incompatible")
		candidateAt(t, result, "data.value", "unchecked")
	}
	box := fitsAt(t, p, "ask", "steps.a.in.model").Box
	if !slices.Equal(box.CallerInputs, []string{"request"}) || !slices.Equal(box.FillInputs, []string{"key"}) {
		t.Fatal(box)
	}
	if nested := fitsAt(t, p, "ask", "steps.a.in.model.in.key"); nested.Expected != "secret" || nested.Kind != "value" {
		t.Fatal(nested)
	}
}

func TestFitsTools(t *testing.T) {
	p := project(t, map[string]string{
		"ask": `steps: {a: {use: agent, in: {tools: [text.upper]}}}`,
		"undocumented": `steps: {}
outputs: {v: hi}`,
	})
	addOpenAI(t, p)
	for _, result := range []FitsResult{fitsAt(t, p, "agent", "tools"), fitsAt(t, p, "ask", "steps.a.in.tools.0")} {
		if result.Kind != "box" || !result.Box.AcceptsZero || result.Expected != "node(any) gives any" {
			t.Fatal(result)
		}
		candidateAt(t, result, "text.upper", "ready")
		candidateAt(t, result, "undocumented", "incompatible")
		ask := candidateAt(t, result, "openai.ask", "needs_fill")
		if !slices.Equal(ask.CallerInputs, []string{"prompt"}) || !slices.Equal(ask.FillInputs, []string{"key"}) {
			t.Fatal(ask)
		}
	}
	if box := fitsAt(t, p, "ask", "steps.a.in.tools.0").Box; !slices.Equal(box.CallerInputs, []string{"text"}) {
		t.Fatal(box)
	}
	root, _, _ := p.prepare(Definition{Name: "ask"}, nil)
	slot, err := resolveTarget(root, []string{"steps", "a", "in", "tools"})
	if err != nil {
		t.Fatal(err)
	}
	inline, _, _ := p.prepare(Definition{Workflow: &Workflow{Outputs: Values{"v": "hi"}}}, nil)
	if problems := slot.check(inline); len(problems) != 1 || !strings.Contains(problems[0].Message, `tool "tool_2"`) {
		t.Fatalf("undocumented inline tool: %v", problems)
	}
	for _, path := range []string{"steps.a.in.tools", "steps.a.in.tools.1"} {
		duplicate := candidateAt(t, fitsAt(t, p, "ask", path), "text.upper", "incompatible")
		if !strings.Contains(duplicate.Reason, "list each tool once") {
			t.Fatal(duplicate)
		}
	}
}

func TestFitsControlBoxes(t *testing.T) {
	p := project(t, map[string]string{
		"sample": `steps:
  m: {use: map, in: {over: [hi]}}
  r: {use: repeat, in: {start: hi, max: 2}}`,
		"advance": `inputs: {s: text}
steps: {}
outputs: {state: =inputs.s, done: true}`,
		"write": `steps: {w: {use: file.write, in: {text: hi, path: marker}}}
outputs: {path: =w.path}`,
	})
	retry := fitsAt(t, p, "retry", "do")
	if !retry.Box.AcceptsZero || !retry.Box.NeedsNoEffect {
		t.Fatal(retry.Box)
	}
	for _, name := range []string{"file.write", "write"} {
		candidateAt(t, retry, name, "incompatible")
	}
	for _, result := range []FitsResult{retry, fitsAt(t, p, "choose", "then")} {
		add := candidateAt(t, result, "number.add", "needs_fill")
		if !result.Box.AcceptsZero || len(add.CallerInputs) != 0 || !slices.Equal(add.FillInputs, []string{"a", "b"}) {
			t.Fatal(add)
		}
	}
	m := fitsAt(t, p, "sample", "steps.m.in.do")
	if m.Expected != "node(text) gives any" {
		t.Fatal(m.Expected)
	}
	candidateAt(t, m, "text.upper", "ready")
	candidateAt(t, m, "number.add", "incompatible")
	r := fitsAt(t, p, "sample", "steps.r.in.do")
	candidateAt(t, r, "advance", "ready")
	candidateAt(t, r, "text.upper", "incompatible")
}

func TestFitsWires(t *testing.T) {
	p := project(t, map[string]string{
		"sample": `inputs: {config: "object{message: text}"}
steps:
  u: {use: text.upper, in: {text: =inputs.config.message}}
  j: {use: text.join, in: {parts: []}}
  o: {use: object}
outputs: {v: =u.text}`,
		"object": `steps: {}
outputs: {result: {message: hi}}`,
		"broken": `steps: {bad: {use: absent}}`,
	})
	addOpenAI(t, p)
	for _, result := range []FitsResult{fitsAt(t, p, "text.upper", "text"), fitsAt(t, p, "sample.flow", "steps.u.in.text")} {
		if result.Kind != "value" || result.Expected != "text" {
			t.Fatal(result)
		}
		for name, port := range map[string]string{"object": "result.message", "openai.chat": "reply.text", "openai.summarize_page": "summary"} {
			if c := candidateAt(t, result, name, "ready"); c.Port != port || c.WrapList || c.Mode != "wire" {
				t.Fatal(c)
			}
		}
		candidateAt(t, result, "data.value", "unchecked")
		candidateAt(t, result, "number.add", "incompatible")
	}
	list := fitsAt(t, p, "sample", "steps.j.in.parts")
	if c := candidateAt(t, list, "text.upper", "ready"); !c.WrapList || c.Port != "text" {
		t.Fatal(c)
	}
	if c := candidateAt(t, list, "text.split", "ready"); c.WrapList || c.Port != "parts" {
		t.Fatal(c)
	}
	for _, path := range []string{"source.inputs.config.message", "source.u.text", "source.o.result.message"} {
		result := fitsAt(t, p, "sample", path)
		if result.Kind != "value" || result.Expected != "text" {
			t.Fatal(result)
		}
		if c := candidateAt(t, result, "text.join", "ready"); !c.WrapList || c.Port != "parts" {
			t.Fatal(c)
		}
		if c := candidateAt(t, result, "openai.ask", "ready"); c.WrapList || c.Port != "prompt" {
			t.Fatal(c)
		}
		candidateAt(t, result, "number.add", "incompatible")
	}
	for _, path := range []string{"steps.u.after", "source.u", "outputs.v"} {
		result := fitsAt(t, p, "sample.flow", path)
		for _, c := range result.Candidates {
			if c.Name == "sample" || c.Name == "broken" || c.Status != "ready" {
				t.Fatal(c)
			}
		}
		c := candidateAt(t, result, "http.get", "ready")
		if path == "outputs.v" {
			if result.Kind != "output" || result.Expected != "any" || c.Mode != "wire" || c.Port != "body" {
				t.Fatal(c)
			}
		} else if result.Kind != "after" || c.Mode != "after" {
			t.Fatal(c)
		}
	}
	for _, path := range [][]string{nil, {"missing"}, {"steps", "u", "in", "missing"}, {"source", "inputs", "config", "missing"}} {
		if _, err := p.Fits(Definition{Name: "sample"}, path, ""); err == nil {
			t.Fatalf("accepted invalid path %v", path)
		}
	}
}

func TestFitsReplacement(t *testing.T) {
	p := project(t, map[string]string{"sample": `steps:
  good: {use: map, in: {over: [hi], do: text.upper}}
  wrong: {use: map, in: {over: [hi], do: number.add}}
  choose: {use: choose, in: {if: true, then: number.add, else: {use: text.upper, in: {text: hi}}}}
  nested: {use: retry, in: {times: 1, do: {use: map, in: {over: [hi], do: text.upper}}}}
  value: {use: list.append, in: {items: [hi], item: 1}}`})
	for _, path := range []string{"good.in.do", "wrong.in.do", "nested.in.do.in.do"} {
		result := fitsAt(t, p, "sample", "steps."+path)
		if result.Expected != "node(text) gives any" {
			t.Fatalf("%s: %s", path, result.Expected)
		}
		candidateAt(t, result, "text.upper", "ready")
		candidateAt(t, result, "text.words", "ready")
		candidateAt(t, result, "number.add", "incompatible")
		if path == "wrong.in.do" && (len(result.Box.CallerInputs) != 0 || len(result.Box.FillInputs) != 0) {
			t.Fatalf("invalid map advice: %+v", result.Box)
		}
	}
	value := fitsAt(t, p, "sample", "steps.value.in.item")
	if value.Expected != "text" {
		t.Fatal(value.Expected)
	}
	branch := fitsAt(t, p, "sample", "steps.choose.in.then")
	if branch.Expected != "node() gives text" || len(branch.Box.FillInputs) != 0 || len(branch.Box.CallerInputs) != 0 {
		t.Fatalf("invalid branch advice: %s, %+v", branch.Expected, branch.Box)
	}
	candidateAt(t, branch, "number.add", "incompatible")
	candidateAt(t, branch, "text.upper", "needs_fill")
	for _, problem := range p.Check(Definition{Name: "sample"}).Problems {
		if problem.Step == "sample/choose" && strings.Contains(problem.Message, "fill a, b") {
			t.Fatal(problem)
		}
	}
}

func TestFitsExcludesWorkflowCycles(t *testing.T) {
	p := project(t, map[string]string{
		"a": `steps: {u: {use: text.upper, in: {text: hi}}}
outputs: {text: =u.text}`,
		"direct": `steps: {s: {use: a.flow}}
outputs: {v: =s.text}`,
		"indirect": `steps: {s: {use: direct}}
outputs: {v: =s.v}`,
		"boxed": `steps: {r: {use: retry, in: {do: indirect, times: 1}}}
outputs: {v: =r.result}`,
		"defaulted": `inputs: {f: {type: node() gives text, default: boxed}}
steps: {}
outputs: {v: ok}`,
		"plain": `steps: {}
outputs: {v: a}`,
	})
	path := []string{"steps", "u", "in", "text"}
	inline := Definition{Workflow: &Workflow{Steps: map[string]Step{"u": {Use: Definition{Name: "text.upper"}}}}}
	if n, ok := OperationArgs("fits"); !ok || n != 3 {
		t.Fatal(n, ok)
	}
	all, err := p.Fits(inline, path, "")
	if err != nil {
		t.Fatal(err)
	}
	names := []string{"a", "direct", "indirect", "boxed", "defaulted"}
	for _, name := range names {
		candidateAt(t, all, name, "ready")
	}
	for _, tc := range []struct {
		use  Definition
		self string
	}{
		{Definition{Name: "a.flow"}, ""}, {inline, "a"}, {inline, "a.flow"},
	} {
		result, err := p.Fits(tc.use, path, tc.self)
		if err != nil {
			t.Fatal(err)
		}
		candidateAt(t, result, "plain", "ready")
		for _, c := range result.Candidates {
			if slices.Contains(names, c.Name) {
				t.Fatalf("cycle via %s with %q", c.Name, tc.self)
			}
		}
	}
}

func TestFitsEffects(t *testing.T) {
	p := project(t, map[string]string{
		"source": `inputs: {f: node() gives text}
steps: {}`,
		"forward": `inputs: {f: node(text) gives text}
steps: {m: {use: map, in: {over: [hi], do: =inputs.f}}}
outputs: {v: =m.result}`,
		"impure": `inputs: {f: node(text) gives text}
steps: {w: {use: file.write, in: {path: marker, text: hi}}}
outputs: {v: =w.path}`,
		"fixed": `steps: {m: {use: map, in: {over: [hi], do: {use: file.write, in: {path: marker}}}}}
outputs: {v: =m.result}`,
	})
	candidateAt(t, fitsAt(t, p, "source", "source.inputs.f"), "retry", "incompatible")
	result := fitsAt(t, p, "retry", "do")
	m := candidateAt(t, result, "map", "needs_fill")
	if !slices.Equal(m.FillInputs, []string{"do", "over"}) {
		t.Fatal(m)
	}
	candidateAt(t, result, "forward", "incompatible")
	p.register("pureCaller", Node{Inputs: Ports{"f": {Type: typ("node(list of text) gives list of any"), NoOutsideEffect: true}}})
	m = candidateAt(t, fitsAt(t, p, "pureCaller", "f"), "map", "needs_fill")
	if !slices.Equal(m.FillInputs, []string{"do"}) || !slices.Equal(m.CallerInputs, []string{"over"}) {
		t.Fatal(m)
	}
	for _, name := range []string{"file.write", "impure", "fixed"} {
		candidateAt(t, result, name, "incompatible")
	}
	if node, err := p.Describe("forward"); err != nil || node.NoOutsideEffect {
		t.Fatalf("fitting changed the normal effect check: %+v, %v", node, err)
	}
}

func TestFitsForwardedToolsAndIndices(t *testing.T) {
	p := project(t, map[string]string{
		"wrapper": `inputs: {tools: list of node(any) gives any}
steps: {a: {use: agent, in: {tools: =inputs.tools}}}`,
		"sample": `steps: {a: {use: agent, in: {tools: [text.upper]}}}`,
		"undocumented": `steps: {}
outputs: {text: hi}`,
	})
	tools := fitsAt(t, p, "wrapper", "tools")
	for _, name := range []string{"text.upper", "undocumented"} {
		c := candidateAt(t, tools, name, "unchecked")
		if c.Reason != "forwarded tool constraints are checked when run" {
			t.Fatal(c)
		}
	}
	for _, idx := range []string{"0", "1"} {
		candidateAt(t, fitsAt(t, p, "sample", "steps.a.in.tools."+idx), "text.words", "ready")
	}
	if _, err := p.Fits(Definition{Name: "sample"}, []string{"steps", "a", "in", "tools", "99"}, ""); err == nil || err.Error() != "list index 99 is out of range" {
		t.Fatalf("accepted list gap: %v", err)
	}
	fitsAt(t, p, "wrapper", "steps.a.in.tools.99")
}

func TestFitsNoInvalidModelAdvice(t *testing.T) {
	p := project(t, map[string]string{"sample": `steps: {a: {use: agent, in: {model: openai.ask}}}`})
	addOpenAI(t, p)
	result := fitsAt(t, p, "sample", "steps.a.in.model")
	if len(result.Box.CallerInputs) != 0 || len(result.Box.FillInputs) != 0 {
		t.Fatal(result.Box)
	}
	candidateAt(t, result, "openai.ask", "incompatible")
}

func TestFitsExistingBoxConstraints(t *testing.T) {
	p := project(t, map[string]string{
		"forward": `inputs: {f: node(text) gives text}
steps: {m: {use: map, in: {over: [hi], do: =inputs.f}}}
outputs: {v: =m.result}`,
		"sample": `steps:
  write: {use: retry, in: {times: 1, do: file.write}}
  wrapper: {use: retry, in: {times: 1, do: forward}}
  effect: {use: retry, in: {times: 1, do: {use: map, in: {do: {use: file.write, in: {path: marker}}}}}}
  pure: {use: retry, in: {times: 1, do: map}}
  branch: {use: choose, in: {then: file.write}}
  a: {use: agent, in: {tools: [{use: {inputs: {x: text}, steps: {}, outputs: {v: =inputs.x}}}, text.upper, text.upper]}}`,
	})
	for _, path := range []string{"write.in.do", "wrapper.in.do", "effect.in.do", "a.in.tools.0", "a.in.tools.2"} {
		box := fitsAt(t, p, "sample", "steps."+path).Box
		if len(box.CallerInputs) != 0 || len(box.FillInputs) != 0 {
			t.Fatalf("invalid advice for %s: %+v", path, box)
		}
	}
	for path, want := range map[string][]string{
		"pure.in.do":     {"do", "over"},
		"branch.in.then": {"path", "text"},
	} {
		if box := fitsAt(t, p, "sample", "steps."+path).Box; !slices.Equal(box.FillInputs, want) {
			t.Fatalf("missing advice for %s: %+v", path, box)
		}
	}
}

func TestFitsStandaloneSelf(t *testing.T) {
	p := project(t, nil)
	standalone := Definition{Workflow: &Workflow{Steps: map[string]Step{"run": {Use: Definition{Name: "agent"}}}}}
	form, err := p.Fits(standalone, []string{"steps", "run", "in", "tools"}, "")
	if err != nil {
		t.Fatal(err)
	}
	want := candidateAt(t, form, "agent", "needs_fill")
	for _, self := range []string{"", "agent"} {
		result, err := p.Fits(Definition{Name: "agent"}, []string{"tools"}, self)
		if err != nil {
			t.Fatal(err)
		}
		got := candidateAt(t, result, "agent", "needs_fill")
		if !slices.Equal(got.FillInputs, want.FillInputs) || !slices.Equal(got.CallerInputs, want.CallerInputs) {
			t.Fatalf("standalone mismatch: %+v vs %+v", got, want)
		}
	}
}

func TestFitsNodeDefaultCycles(t *testing.T) {
	node := func(defaultName string) string {
		return "doc: Apply a function\ninputs: {fn: {type: node() gives text, default: " + defaultName + "}}\noutputs: {text: text}\nrun: cat"
	}
	p := fileProject(t, map[string]string{
		"nodes/.node": node(`""`),
		".flow": `inputs: {fn: {type: node() gives text, default: ""}}
outputs: {text: ok}`,
		"nodes/self.node":  node("self"),
		"nodes/one.node":   node("two"),
		"nodes/two.node":   node("one"),
		"nodes/mixed.node": node("flow"),
		"flow.flow":        "inputs: {fn: {type: node() gives text, default: mixed}}\noutputs: {text: ok}",
		"nodes/safe.node":  node("plain"),
		"plain.flow":       "outputs: {text: ok}",
		"caller.flow":      "steps: {s: {use: safe, in: {fn: {use: safe}}}}",
	})
	if _, exists := p.nodes[""]; exists {
		t.Fatal("registered an empty file stem")
	}
	for _, name := range []string{"self", "one", "two", "mixed", "flow"} {
		report := p.Check(Definition{Name: name})
		if !strings.Contains(Problems(report.Problems).Error(), "calls itself") {
			t.Fatalf("cycle for %s: %v", name, report.Problems)
		}
	}
	if report := p.Check(Definition{Name: "caller"}); len(report.Problems) != 0 {
		t.Fatalf("explicit nested call: %v", report.Problems)
	}
	result, err := p.Fits(Definition{Name: "safe"}, []string{"fn"}, "")
	if err != nil {
		t.Fatal(err)
	}
	candidateAt(t, result, "plain", "ready")
	for _, c := range result.Candidates {
		switch c.Name {
		case "self", "one", "two", "mixed", "flow":
			t.Fatalf("offered cyclic candidate %s", c.Name)
		}
	}
}

func TestFitsNestedDefaultCycles(t *testing.T) {
	p := project(t, map[string]string{
		"a": `inputs: {fn: {type: "node(node() gives text) gives text", default: {use: wrap}}}
steps: {}
outputs: {text: hi}`,
		"wrap": `inputs: {g: node() gives text}
steps: {}
outputs: {text: ok}`,
		"caller": `steps: {s: {use: a}}
outputs: {text: =s.text}`,
		"safe": `steps: {}
outputs: {text: ok}`,
	})
	path := []string{"in", "fn", "in", "g"}
	draft := Definition{Workflow: p.nodes["a"].Workflow}
	all, err := p.Fits(draft, path, "")
	if err != nil {
		t.Fatal(err)
	}
	candidateAt(t, all, "a", "ready")
	candidateAt(t, all, "caller", "ready")
	for _, def := range []Definition{{Name: "a"}, draft} {
		result, err := p.Fits(def, path, "a")
		if err != nil || result.Kind != "box" || result.Expected != "node() gives text" {
			t.Fatalf("nested default: %+v, %v", result, err)
		}
		candidateAt(t, result, "safe", "ready")
		for _, c := range result.Candidates {
			if c.Name == "a" || c.Name == "caller" {
				t.Fatalf("cycle via %s in nested default", c.Name)
			}
		}
	}
}

func TestFitsToolHintsAfterFills(t *testing.T) {
	p := project(t, map[string]string{
		"sample": `steps: {a: {use: agent, in: {tools: [undocumented, documented]}}}`,
		"undocumented": `inputs: {key: secret, prompt: text}
steps: {}
outputs: {text: =inputs.prompt}`,
		"documented": `doc: Reply to a prompt.
inputs: {key: secret, prompt: text}
steps: {}
outputs: {text: =inputs.prompt}`,
	})
	bad := fitsAt(t, p, "sample", "steps.a.in.tools.0")
	candidateAt(t, bad, "undocumented", "incompatible")
	if len(bad.Box.CallerInputs) != 0 || len(bad.Box.FillInputs) != 0 {
		t.Fatalf("undocumented tool got hints: %+v", bad.Box)
	}
	good := fitsAt(t, p, "sample", "steps.a.in.tools.1")
	candidateAt(t, good, "documented", "needs_fill")
	if !slices.Equal(good.Box.CallerInputs, []string{"prompt"}) || !slices.Equal(good.Box.FillInputs, []string{"key"}) {
		t.Fatalf("missing tool hints: %+v", good.Box)
	}
}
