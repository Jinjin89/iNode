package inode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

// agentProject has one agent step whose model replays the given replies and records what it was asked.
func agentProject(t *testing.T, tools string, replies ...Values) (*Project, *[]Values) {
	t.Helper()
	p := project(t, map[string]string{"ask": "inputs: {goal: text}\nsteps: {a: {use: agent, in: {goal: =inputs.goal, model: script, max: 3, tools: " + tools + "}}}\noutputs: {answer: =a.result}"})
	asked := &[]Values{}
	p.nodes["script"] = Node{Name: "script", Doc: "Scripted model.", Inputs: Ports{"request": {Type: typ("object")}}, Outputs: Ports{"reply": {Type: typ("object")}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			data, _ := json.Marshal(in["request"])
			var request Values
			json.Unmarshal(data, &request)
			*asked = append(*asked, request)
			if len(*asked) > len(replies) {
				return nil, fmt.Errorf("the script has no reply %d", len(*asked))
			}
			reply := Values{"text": "", "calls": []any{}}
			for name, value := range replies[len(*asked)-1] {
				reply[name] = value
			}
			return Values{"reply": reply}, nil
		}}
	p.nodes["boom"] = Node{Name: "boom", Doc: "Always fails.", Inputs: Ports{"why": {Type: textType}}, Outputs: Ports{"never": {Type: textType}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			return nil, fmt.Errorf("it broke: %v", in["why"])
		}}
	p.nodes["text.upper2"] = p.nodes["text.upper"]
	p.nodes["sec"] = Node{Name: "sec", Doc: "Needs a token.", Inputs: Ports{"token": {Type: Type{Name: "secret"}}}, Outputs: Ports{"r": {Type: textType}}}
	return p, asked
}

func use(id, name string, input Values) Values {
	return Values{"id": id, "name": name, "input": input}
}

func TestAgent(t *testing.T) {
	p, asked := agentProject(t, "[text.upper, boom]", Values{"text": "plain answer", "calls": []any{}})
	run, err := p.Start(t.Context(), "ask", Values{"goal": "say something"})
	if err != nil || run.Outputs["answer"] != "plain answer" || len(run.Steps["a"].Steps) != 1 {
		t.Fatalf("answer without calls: %+v, %v", run, err)
	}
	want := Values{"messages": []any{Values{"role": "user", "text": "say something"}}, "tools": []any{
		Values{"name": "text_upper", "description": "Convert text to uppercase.", "parameters": Values{"type": "object", "properties": Values{"text": Values{"type": "string"}}, "required": []any{"text"}, "additionalProperties": false}},
		Values{"name": "boom", "description": "Always fails.", "parameters": Values{"type": "object", "properties": Values{"why": Values{"type": "string"}}, "required": []any{"why"}, "additionalProperties": false}},
	}}
	if !reflect.DeepEqual((*asked)[0], want) {
		t.Fatalf("the model is given the goal and each tool's own input as its schema: %#v", (*asked)[0])
	}

	p, asked = agentProject(t, "[text.upper, boom]",
		Values{"text": "working", "calls": []any{use("c1", "text_upper", Values{"text": "hi"}), use("c2", "boom", Values{"why": "test"})}},
		Values{"text": "", "calls": []any{use("c3", "text_upper", Values{"text": "yo"})}},
		Values{"text": "done"})
	run, err = p.Start(t.Context(), "ask", Values{"goal": "go"})
	if err != nil || run.Outputs["answer"] != "done" {
		t.Fatalf("calls then answer: %+v, %v", run, err)
	}
	children := run.Steps["a"].Steps
	order, states := "", ""
	for i := 1; i <= len(children); i++ {
		child := children[fmt.Sprint(i)]
		order, states = order+child.Node+" ", states+child.State+" "
	}
	if order != "script text.upper boom script text.upper script " || states != "done done failed done done done " {
		t.Fatalf("children are ordinary runs in call order, a failed tool included: %s/ %s", order, states)
	}
	if children["2"].Inputs["text"] != "hi" || children["2"].Outputs["text"] != "HI" {
		t.Fatalf("tool child record: %+v", children["2"])
	}
	messages := (*asked)[2]["messages"].([]any)
	failed := messages[3].(Values)
	if len(messages) != 6 || !reflect.DeepEqual(messages[2], Values{"role": "tool", "id": "c1", "text": `"HI"`}) || failed["id"] != "c2" || !strings.HasPrefix(failed["text"].(string), "failed: ") || !strings.Contains(failed["text"].(string), "it broke: test") ||
		messages[1].(Values)["role"] != "assistant" || len(messages[1].(Values)["calls"].([]any)) != 2 || !reflect.DeepEqual(messages[5], Values{"role": "tool", "id": "c3", "text": `"YO"`}) {
		t.Fatalf("results and failures return to the model: %#v", messages)
	}

	for _, test := range []struct {
		tools, problem string
		reply          Values
	}{
		{"[text.upper]", `the model called unknown tool "missing"; use a model that keeps to the given tools`, Values{"calls": []any{use("c1", "missing", Values{})}}},
		{"[text.upper]", `the model called tool "text_upper" with unfit input text: needs text, got number`, Values{"calls": []any{use("c1", "text_upper", Values{"text": 5.0})}}},
		{"[text.upper]", `the model called tool "text_upper" with unknown input "other"`, Values{"calls": []any{use("c1", "text_upper", Values{"other": "x"})}}},
		{"[text.upper, text.upper]", `tool "text_upper": list each tool once`, nil},
		{"[text.upper, text.upper2, {use: text.upper}]", `tool "text_upper": list each tool once`, nil},
		{"[text_only]", `tool "tool_1": list each tool once, give it a description`, nil},
	} {
		p, _ := agentProject(t, strings.Replace(test.tools, "text_only", "{use: {steps: {u: {use: text.upper, in: {text: =inputs.t}}}, inputs: {t: text}, outputs: {o: =u.text}}}", 1), test.reply)
		if _, err := p.Start(t.Context(), "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), test.problem) {
			t.Fatalf("%s: want %q, got %v", test.tools, test.problem, err)
		}
	}

	again := Values{"calls": []any{use("c", "text_upper", Values{"text": "x"})}}
	p, asked = agentProject(t, "[text.upper]", again, again, again, again)
	if _, err := p.Start(t.Context(), "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), "reached max without an answer; increase max or narrow the goal") || len(*asked) != 3 {
		t.Fatalf("max: %d model calls, %v", len(*asked), err)
	}

	p, asked = agentProject(t, "[wait]", Values{"calls": []any{use("c", "wait", Values{"why": "x"})}}, Values{"text": "must not be asked"})
	ctx, cancel := context.WithCancel(t.Context())
	p.nodes["wait"] = Node{Name: "wait", Doc: "Waits to be stopped.", Inputs: Ports{"why": {Type: textType}}, Outputs: Ports{"never": {Type: textType}},
		run: func(ctx context.Context, _ Values, _ Call) (Values, error) {
			cancel()
			<-ctx.Done()
			return nil, ctx.Err()
		}}
	if _, err := p.Start(ctx, "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), "context canceled") || len(*asked) != 1 {
		t.Fatalf("a stopped run stops the tool and does not ask the model again: %d, %v", len(*asked), err)
	}

	if report := p.Check(Definition{Name: "ask"}); len(report.Problems) != 0 || report.Nodes["null"].NoOutsideEffect {
		t.Fatalf("an agent never claims no outside effect: %+v", report.Problems)
	}
}

func TestAgentToolWithOptionalInput(t *testing.T) {
	p, asked := agentProject(t, "[tag]", Values{"calls": []any{use("c1", "tag", Values{"text": "hi"})}}, Values{"text": "done"})
	p.nodes["tag"] = Node{Name: "tag", Doc: "Tag a text.", Inputs: Ports{"text": {Type: textType}, "label": {Type: textType, Optional: true}}, Outputs: Ports{"text": {Type: textType}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			return Values{"text": fmt.Sprintf("%v, label given: %v", in["text"], in["label"] != nil)}, nil
		}}
	run, err := p.Start(t.Context(), "ask", Values{"goal": "go"})
	if err != nil || run.Outputs["answer"] != "done" || len(*asked) != 2 {
		t.Fatalf("%+v, %v", run, err)
	}
	properties := (*asked)[0]["tools"].([]any)[0].(Values)["parameters"].(Values)["properties"].(Values)
	if result := (*asked)[1]["messages"].([]any)[2].(Values)["text"]; len(properties) != 1 || properties["text"] == nil || result != `"hi, label given: false"` {
		t.Fatalf("%v, %v", properties, result)
	}
}

func TestAgentDefaultsAndInstructions(t *testing.T) {
	p := project(t, map[string]string{
		"plain": "inputs: {goal: text}\nsteps: {a: {use: agent, in: {goal: =inputs.goal, model: script}}}\noutputs: {answer: =a.result}",
		"sys":   "inputs: {goal: text, instructions: text}\nsteps: {a: {use: agent, in: {goal: =inputs.goal, instructions: =inputs.instructions, model: script}}}\noutputs: {answer: =a.result}",
	})
	asked := []Values{}
	p.nodes["script"] = Node{Name: "script", Doc: "Scripted model.", Inputs: Ports{"request": {Type: typ("object")}}, Outputs: Ports{"reply": {Type: typ("object")}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			data, _ := json.Marshal(in["request"])
			var req Values
			json.Unmarshal(data, &req)
			asked = append(asked, req)
			return Values{"reply": Values{"text": "ok", "calls": []any{}}}, nil
		}}

	run, err := p.Start(t.Context(), "plain", Values{"goal": "hello"})
	if err != nil || run.Outputs["answer"] != "ok" {
		t.Fatalf("default tools: %+v, %v", run, err)
	}
	wantPlain := Values{
		"messages": []any{Values{"role": "user", "text": "hello"}},
		"tools":    []any{},
	}
	if !reflect.DeepEqual(asked[0], wantPlain) {
		t.Fatalf("default tools / no instructions: %#v", asked[0])
	}

	run, err = p.Start(t.Context(), "sys", Values{"goal": "hello", "instructions": ""})
	if err != nil || !reflect.DeepEqual(asked[1]["messages"], []any{Values{"role": "user", "text": "hello"}}) {
		t.Fatalf("empty instructions must not prepend system message: %#v, %v", asked[1], err)
	}

	run, err = p.Start(t.Context(), "sys", Values{"goal": "hello", "instructions": "Be brief."})
	if err != nil || !reflect.DeepEqual(asked[2]["messages"], []any{
		Values{"role": "system", "text": "Be brief."},
		Values{"role": "user", "text": "hello"},
	}) {
		t.Fatalf("instructions must prepend system message: %#v, %v", asked[2], err)
	}
}

func TestAgentZeroAndMultiInputTools(t *testing.T) {
	p, asked := agentProject(t, "[ping, sum]",
		Values{"text": "", "calls": []any{use("c1", "ping", Values{}), use("c2", "sum", Values{"a": float64(2), "b": float64(5)})}},
		Values{"text": "done"})
	p.nodes["ping"] = Node{Name: "ping", Doc: "Return pong.", Inputs: Ports{}, Outputs: Ports{"text": {Type: textType}},
		run: func(_ context.Context, _ Values, _ Call) (Values, error) {
			return Values{"text": "pong"}, nil
		}}
	p.nodes["sum"] = Node{Name: "sum", Doc: "Add two numbers.", Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"total": {Type: numberType}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			return Values{"total": in["a"].(float64) + in["b"].(float64)}, nil
		}}

	run, err := p.Start(t.Context(), "ask", Values{"goal": "test tools"})
	if err != nil || run.Outputs["answer"] != "done" {
		t.Fatalf("0-arg and multi-arg tools: %+v, %v", run, err)
	}
	wantTools := []any{
		Values{"name": "ping", "description": "Return pong.", "parameters": Values{"type": "object", "properties": Values{}, "required": []any{}, "additionalProperties": false}},
		Values{"name": "sum", "description": "Add two numbers.", "parameters": Values{"type": "object", "properties": Values{"a": Values{"type": "number"}, "b": Values{"type": "number"}}, "required": []any{"a", "b"}, "additionalProperties": false}},
	}
	if !reflect.DeepEqual((*asked)[0]["tools"], wantTools) {
		t.Fatalf("tool schemas mismatch: %#v", (*asked)[0]["tools"])
	}
	messages := (*asked)[1]["messages"].([]any)
	if !reflect.DeepEqual(messages[2], Values{"role": "tool", "id": "c1", "text": `"pong"`}) ||
		!reflect.DeepEqual(messages[3], Values{"role": "tool", "id": "c2", "text": `7`}) {
		t.Fatalf("tool results mismatch: %#v", messages)
	}

	p, _ = agentProject(t, "[sum]", Values{"calls": []any{use("c1", "sum", Values{"a": float64(2), "b": "bad"})}})
	p.nodes["sum"] = Node{Name: "sum", Doc: "Add two numbers.", Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"total": {Type: numberType}}}
	if _, err := p.Start(t.Context(), "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), `the model called tool "sum" with unfit input b: needs number, got text`) {
		t.Fatalf("multi-arg unfit input: %v", err)
	}
}

func TestAgentStrictToolValidation(t *testing.T) {
	for _, tc := range []struct {
		name    string
		tools   string
		omitKey bool
		input   any
		want    string
	}{
		{"nil for 0-arg", "[zero]", false, nil, `without an input object`},
		{"missing input key for 0-arg", "[zero]", true, nil, `without an input object`},
		{"nil for 1-arg", "[one]", false, nil, `without an input object`},
		{"missing input key for 1-arg", "[one]", true, nil, `without an input object`},
		{"string non-object", "[one]", false, "hi", `without an input object`},
		{"array non-object", "[zero]", false, []any{}, `without an input object`},
		{"unknown key on 0-arg", "[zero]", false, Values{"extra": "x"}, `with unknown input "extra"`},
		{"unknown key on 1-arg", "[one]", false, Values{"text": "hi", "extra": "x"}, `with unknown input "extra"`},
		{"unknown key on 2-arg", "[two]", false, Values{"a": float64(1), "b": float64(2), "c": float64(3)}, `with unknown input "c"`},
		{"missing required any key", "[anyin]", false, Values{}, `without required input v`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := 0
			toolName := strings.Trim(tc.tools, "[]")
			callObj := Values{"id": "c1", "name": toolName}
			if !tc.omitKey {
				callObj["input"] = tc.input
			}
			p, _ := agentProject(t, tc.tools, Values{"calls": []any{callObj}})
			p.nodes["zero"] = Node{Name: "zero", Doc: "No inputs.", Inputs: Ports{}, Outputs: Ports{"out": {Type: textType}},
				run: func(_ context.Context, _ Values, _ Call) (Values, error) { called++; return Values{"out": "ok"}, nil }}
			p.nodes["one"] = Node{Name: "one", Doc: "One input.", Inputs: Ports{"text": {Type: textType}}, Outputs: Ports{"out": {Type: textType}},
				run: func(_ context.Context, _ Values, _ Call) (Values, error) { called++; return Values{"out": "ok"}, nil }}
			p.nodes["two"] = Node{Name: "two", Doc: "Two inputs.", Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"out": {Type: numberType}},
				run: func(_ context.Context, _ Values, _ Call) (Values, error) {
					called++
					return Values{"out": float64(0)}, nil
				}}
			p.nodes["anyin"] = Node{Name: "anyin", Doc: "Any input.", Inputs: Ports{"v": {Type: anyType}}, Outputs: Ports{"out": {Type: anyType}},
				run: func(_ context.Context, in Values, _ Call) (Values, error) {
					called++
					return Values{"out": in["v"]}, nil
				}}
			if _, err := p.Start(t.Context(), "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
			if called != 0 {
				t.Fatalf("rejected tool call started %d child executions", called)
			}
		})
	}

	// Explicit null for a required any input is accepted.
	called := 0
	p, asked := agentProject(t, "[anyin]",
		Values{"calls": []any{use("c1", "anyin", Values{"v": nil})}},
		Values{"text": "done"})
	p.nodes["anyin"] = Node{Name: "anyin", Doc: "Any input.", Inputs: Ports{"v": {Type: anyType}}, Outputs: Ports{"out": {Type: anyType}},
		run: func(_ context.Context, in Values, _ Call) (Values, error) {
			called++
			return Values{"out": in["v"]}, nil
		}}
	run, err := p.Start(t.Context(), "ask", Values{"goal": "go"})
	if err != nil || run.Outputs["answer"] != "done" || called != 1 {
		t.Fatalf("explicit null for any: called=%d run=%+v err=%v", called, run, err)
	}
	if got := (*asked)[1]["messages"].([]any)[2].(Values)["text"]; got != "null" {
		t.Fatalf("tool result for explicit null: %v", got)
	}
	// Empty object input for a 0-input tool is accepted.
	zeroCalls := 0
	p, asked = agentProject(t, "[zero]",
		Values{"calls": []any{use("c1", "zero", Values{})}},
		Values{"text": "done"})
	p.nodes["zero"] = Node{Name: "zero", Doc: "No inputs.", Inputs: Ports{}, Outputs: Ports{"out": {Type: textType}},
		run: func(_ context.Context, _ Values, _ Call) (Values, error) {
			zeroCalls++
			return Values{"out": "ok"}, nil
		}}
	run, err = p.Start(t.Context(), "ask", Values{"goal": "go"})
	if err != nil || run.Outputs["answer"] != "done" || zeroCalls != 1 {
		t.Fatalf("empty object for 0-input tool: called=%d run=%+v err=%v", zeroCalls, run, err)
	}
	if got := (*asked)[1]["messages"].([]any)[2].(Values)["text"]; got != `"ok"` {
		t.Fatalf("tool result for empty object 0-input tool: %v", got)
	}
}

func TestAgentDistinctInlineTools(t *testing.T) {
	tools := `[{use: {doc: "Uppercase text.", inputs: {t: text}, steps: {u: {use: text.upper, in: {text: =inputs.t}}}, outputs: {o: =u.text}}}, {use: {doc: "Count words.", inputs: {t: text}, steps: {w: {use: text.words, in: {text: =inputs.t}}}, outputs: {o: =w.count}}}]`
	p, asked := agentProject(t, tools,
		Values{"calls": []any{use("c1", "tool_1", Values{"t": "hello world"}), use("c2", "tool_2", Values{"t": "hello world"})}},
		Values{"text": "done"})
	run, err := p.Start(t.Context(), "ask", Values{"goal": "use both inline tools"})
	if err != nil || run.Outputs["answer"] != "done" {
		t.Fatalf("distinct inline tools: %+v, %v", run, err)
	}
	defs := (*asked)[0]["tools"].([]any)
	if len(defs) != 2 || defs[0].(Values)["name"] != "tool_1" || defs[1].(Values)["name"] != "tool_2" {
		t.Fatalf("inline tool names collided: %#v", defs)
	}
	msgs := (*asked)[1]["messages"].([]any)
	if msgs[2].(Values)["text"] != `"HELLO WORLD"` || msgs[3].(Values)["text"] != `2` {
		t.Fatalf("inline tool results: %#v", msgs)
	}
}

func TestSchema(t *testing.T) {
	for source, want := range map[string]string{
		"text":           `{"type":"string"}`,
		"number":         `{"type":"number"}`,
		"bool":           `{"type":"boolean"}`,
		"any":            `{}`,
		"object":         `{"type":"object"}`,
		"list":           `{"items":{},"type":"array"}`,
		"list of number": `{"items":{"type":"number"},"type":"array"}`,
		"object{name: text, tags: list of text, more: object{n: number}}": `{"additionalProperties":false,"properties":{"more":{"additionalProperties":false,"properties":{"n":{"type":"number"}},"required":["n"],"type":"object"},"name":{"type":"string"},"tags":{"items":{"type":"string"},"type":"array"}},"required":["more","name","tags"],"type":"object"}`,
		"object{}":                     `{"additionalProperties":false,"properties":{},"required":[],"type":"object"}`,
		"secret":                       `null`,
		"file":                         `null`,
		"node() gives text":            `null`,
		"list of file":                 `null`,
		"object{key: secret, q: text}": `null`,
	} {
		if data, _ := json.Marshal(schema(typ(source))); string(data) != want {
			t.Fatalf("%s: %s", source, data)
		}
	}
	p, _ := agentProject(t, "[sec]", Values{"text": "unused"})
	if _, err := p.Start(t.Context(), "ask", Values{"goal": "go"}); err == nil || !strings.Contains(err.Error(), "fill secret, file and node inputs in its box") {
		t.Fatalf("a tool whose open input is not plain data: %v", err)
	}
}

func TestOpenAIExampleTranslation(t *testing.T) {
	type exchange struct {
		body         Values
		headers      http.Header
		method, path string
	}
	var mu sync.Mutex
	var sent exchange
	var replies []Values
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body Values
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		mu.Lock()
		sent = exchange{body, r.Header.Clone(), r.Method, r.URL.Path}
		code := status
		var reply Values
		if len(replies) > 0 {
			reply, replies = replies[0], replies[1:]
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(reply)
	}))
	defer server.Close()
	p := fileProject(t, map[string]string{"openai-agent.flow": fmt.Sprintf(`steps:
  a:
    use: agent
    in:
      goal: Shout hi
      model: {use: openai.chat, in: {key: model_key, url: %q}}
      tools: [text.upper]
      max: 2
outputs: {answer: =a.result}`, server.URL+"/v1/responses")})
	if err := p.SetSecret("model_key", "private-model-key"); err != nil {
		t.Fatal(err)
	}
	source, _ := filepath.Abs("examples/openai")
	if err := p.Add(t.Context(), source, io.Discard); err != nil {
		t.Fatal(err)
	}
	node, err := p.Describe("openai.chat")
	if err != nil || node.Inputs["model"].Default != "gpt-4.1-mini" || node.Inputs["url"].Default != "https://api.openai.com/v1/responses" {
		t.Fatalf("provider defaults: %+v, %v", node, err)
	}
	tools := []any{Values{"name": "text_upper", "description": "Convert text to uppercase.", "parameters": Values{"type": "object"}}}
	ask := func(code int, response Values, messages ...any) (Values, exchange, error) {
		t.Helper()
		mu.Lock()
		status, replies, sent = code, []Values{response}, exchange{}
		mu.Unlock()
		run, err := p.Start(t.Context(), "openai.chat", Values{"key": "model_key", "url": server.URL + "/v1/responses", "request": Values{"messages": messages, "tools": tools}})
		mu.Lock()
		wire := sent
		mu.Unlock()
		if run == nil || wire.body == nil {
			t.Fatalf("model did not send a request: %+v, %v", run, err)
		}
		reply, _ := run.Outputs["reply"].(Values)
		return reply, wire, err
	}
	output := []any{
		Values{"id": "rs_1", "type": "reasoning", "summary": []any{}, "encrypted_content": "opaque-encrypted-reasoning"},
		Values{"id": "msg_1", "type": "message", "status": "completed", "role": "assistant", "phase": "commentary", "content": []any{Values{"type": "output_text", "text": "Checking.", "annotations": []any{}}}},
		Values{"id": "fc_1", "type": "function_call", "call_id": "call_1", "name": "text_upper", "arguments": `{"text":"hi"}`, "status": "completed"},
		Values{"id": "fc_2", "type": "function_call", "call_id": "call_2", "name": "text_upper", "arguments": `{"text":"yo"}`, "status": "completed"},
	}
	firstResponse := Values{"status": "completed", "output": output}
	finalResponse := Values{"status": "completed", "output": []any{Values{"type": "message", "status": "completed", "role": "assistant", "phase": "final_answer", "content": []any{Values{"type": "output_text", "text": "It is "}, Values{"type": "output_text", "text": "HI."}}}}}
	user := Values{"role": "user", "text": "Shout hi"}
	first, initial, err := ask(http.StatusOK, firstResponse, user)
	calls, _ := first["calls"].([]any)
	if err != nil || first["text"] != "Checking." || len(calls) != 2 || calls[0].(Values)["id"] != "call_1" || calls[0].(Values)["name"] != "text_upper" || !reflect.DeepEqual(calls[1].(Values)["input"], Values{"text": "yo"}) || !reflect.DeepEqual(calls[0].(Values)["content"], output) {
		t.Fatalf("reply with calls and replay state: %#v, %v", first, err)
	}
	if initial.method != "POST" || initial.path != "/v1/responses" || initial.headers.Get("Authorization") != "Bearer private-model-key" || initial.headers.Get("Content-Type") != "application/json" || initial.body["model"] != "gpt-4.1-mini" || initial.body["store"] != false ||
		!reflect.DeepEqual(initial.body["input"], []any{Values{"role": "user", "content": "Shout hi"}}) ||
		!reflect.DeepEqual(initial.body["tools"], []any{Values{"type": "function", "strict": false, "name": "text_upper", "description": "Convert text to uppercase.", "parameters": Values{"type": "object"}}}) {
		t.Fatalf("first request: %+v", initial)
	}
	second, wire, err := ask(http.StatusOK, finalResponse, user, Values{"role": "assistant", "text": "Checking.", "calls": calls}, Values{"role": "tool", "id": "call_1", "text": `"HI"`}, Values{"role": "tool", "id": "call_2", "text": "failed: x"})
	if err != nil || second["text"] != "It is HI." || len(second["calls"].([]any)) != 0 {
		t.Fatalf("final reply: %#v, %v", second, err)
	}
	want := append([]any{Values{"role": "user", "content": "Shout hi"}}, output...)
	want = append(want, Values{"type": "function_call_output", "call_id": "call_1", "output": `"HI"`}, Values{"type": "function_call_output", "call_id": "call_2", "output": "failed: x"})
	if !reflect.DeepEqual(wire.body["input"], want) {
		t.Fatalf("reasoning, phase, output order and call ids must replay exactly: %#v", wire.body)
	}
	plain := Values{"role": "assistant", "text": "Checking.", "calls": []any{use("rebuilt_1", "text_upper", Values{"text": "hi"})}}
	if _, wire, err = ask(http.StatusOK, finalResponse, user, plain, Values{"role": "tool", "id": "rebuilt_1", "text": `"HI"`}); err != nil {
		t.Fatal(err)
	}
	rebuilt := wire.body["input"].([]any)
	var arguments Values
	call := rebuilt[2].(Values)
	if len(rebuilt) != 4 || !reflect.DeepEqual(rebuilt[1], Values{"role": "assistant", "phase": "commentary", "content": "Checking."}) || call["type"] != "function_call" || call["call_id"] != "rebuilt_1" || call["name"] != "text_upper" || json.Unmarshal([]byte(call["arguments"].(string)), &arguments) != nil || arguments["text"] != "hi" ||
		!reflect.DeepEqual(rebuilt[3], Values{"type": "function_call_output", "call_id": "rebuilt_1", "output": `"HI"`}) {
		t.Fatalf("a neutral assistant turn is rebuilt without provider state: %#v", rebuilt)
	}
	for _, failure := range []struct {
		name, message string
		response      Values
	}{
		{"incomplete", "max_output_tokens", Values{"status": "incomplete", "incomplete_details": Values{"reason": "max_output_tokens"}, "output": finalResponse["output"]}},
		{"failed", "failed", Values{"status": "failed"}},
		{"cancelled", "cancelled", Values{"status": "cancelled"}},
		{"pending", "in_progress", Values{"status": "in_progress"}},
		{"refusal", "refused", Values{"status": "completed", "output": []any{Values{"type": "message", "content": []any{Values{"type": "refusal", "refusal": "declined"}}}}}},
		{"unfinished item", "unfinished item", Values{"status": "completed", "output": []any{Values{"type": "function_call", "status": "in_progress"}}}},
		{"commentary only", "no final answer", Values{"status": "completed", "output": output[:2]}},
		{"empty", "no final answer", Values{"status": "completed", "output": []any{}}},
		{"invalid arguments", "invalid function arguments", Values{"status": "completed", "output": []any{Values{"type": "function_call", "arguments": "not JSON"}}}},
		{"nonobject arguments", "invalid function arguments", Values{"status": "completed", "output": []any{Values{"type": "function_call", "arguments": "[]"}}}},
		{"unsupported item", "unsupported response item", Values{"status": "completed", "output": []any{Values{"type": "custom_tool_call"}}}},
	} {
		t.Run(failure.name, func(t *testing.T) {
			if _, _, err := ask(http.StatusOK, failure.response, user); err == nil || !strings.Contains(err.Error(), failure.message) || !strings.Contains(err.Error(), "; ") || strings.Contains(err.Error(), "Traceback") {
				t.Fatalf("finish must fail with a reason and action: %v", err)
			}
		})
	}
	for _, code := range []int{http.StatusUnauthorized, http.StatusServiceUnavailable} {
		if _, _, err := ask(code, Values{"error": Values{"message": "provider-echo-private-model-key"}}, user); err == nil || !strings.Contains(err.Error(), fmt.Sprintf("OpenAI answered %d", code)) || strings.Contains(err.Error(), "private-model-key") || strings.Contains(err.Error(), "provider-echo") {
			t.Fatalf("HTTP errors must name the status without echoing secrets or the body: %v", err)
		}
	}
	mu.Lock()
	status, replies = http.StatusOK, []Values{firstResponse, finalResponse}
	mu.Unlock()
	run, err := p.Start(t.Context(), "openai-agent", nil)
	if err != nil || run.Outputs["answer"] != "It is HI." || len(run.Steps["a"].Steps) != 4 || run.Steps["a"].Steps["2"].Outputs["text"] != "HI" || run.Steps["a"].Steps["3"].Outputs["text"] != "YO" {
		t.Fatalf("the provider fits the agent's existing model box and ordinary child runs: %+v, %v", run, err)
	}
}

func TestOpenAIAskNode(t *testing.T) {
	var sent Values
	reply := Values{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&sent)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(reply)
	}))
	defer server.Close()

	p := fileProject(t, nil)
	if err := p.SetSecret("model_key", "private-ask-key"); err != nil {
		t.Fatal(err)
	}
	source, _ := filepath.Abs("examples/openai")
	if err := p.Add(t.Context(), source, io.Discard); err != nil {
		t.Fatal(err)
	}

	reply = Values{
		"status": "completed",
		"output": []any{
			Values{"type": "message", "status": "completed", "role": "assistant", "phase": "commentary", "content": []any{Values{"type": "output_text", "text": "Thinking."}}},
			Values{"type": "message", "status": "completed", "role": "assistant", "phase": "final_answer", "content": []any{Values{"type": "output_text", "text": "Hello!"}}},
		},
	}
	run, err := p.Start(t.Context(), "openai.ask", Values{
		"key":          "model_key",
		"url":          server.URL + "/v1/responses",
		"instructions": "Be concise.",
		"prompt":       "Greet me.",
	})
	if err != nil || run.Outputs["text"] != "Hello!" {
		t.Fatalf("openai.ask should ignore commentary and return final answer: %+v, %v", run, err)
	}
	wantInput := []any{
		Values{"role": "system", "content": "Be concise."},
		Values{"role": "user", "content": "Greet me."},
	}
	if !reflect.DeepEqual(sent["input"], wantInput) || sent["tools"] != nil {
		t.Fatalf("openai.ask request mismatch: %#v", sent)
	}

	// Non-string malformed function_call arguments fail cleanly without a traceback.
	reply = Values{
		"status": "completed",
		"output": []any{
			Values{"type": "function_call", "call_id": "c1", "name": "text_upper", "arguments": float64(123)},
		},
	}
	if _, err := p.Start(t.Context(), "openai.chat", Values{
		"key":     "model_key",
		"url":     server.URL + "/v1/responses",
		"request": Values{"messages": []any{Values{"role": "user", "text": "hi"}}},
	}); err == nil || !strings.Contains(err.Error(), "invalid function arguments") || strings.Contains(err.Error(), "Traceback") {
		t.Fatalf("non-string arguments error: %v", err)
	}
}

func TestAgentStaticChecks(t *testing.T) {
	for _, tc := range []struct{ tools, input, name string }{
		{"[text.upper, text.upper]", "tools.1", "text_upper"},
		{"[{use: {steps: {}, outputs: {v: hi}}}]", "tools.0", "tool_1"},
		{"[sec]", "tools.0", "sec"},
		{"[file.save]", "tools.0", "file_save"},
		{"[map]", "tools.0", "map"},
	} {
		p, _ := agentProject(t, tc.tools)
		problems := p.Check(Definition{Name: "ask"}).Problems
		if len(problems) != 1 || problems[0].Step != "ask/a" || problems[0].Input != tc.input ||
			!strings.Contains(problems[0].Message, fmt.Sprintf("tool %q: list each tool once, give it a description, and fill secret, file and node inputs in its box", tc.name)) {
			t.Fatalf("%s: %+v", tc.tools, problems)
		}
	}

	p := project(t, map[string]string{
		"dynamic": `inputs: {tools: list of node(any) gives any}
steps:
  a:
    use: agent
    in:
      goal: go
      model: {use: {inputs: {request: object}, steps: {}, outputs: {reply: {text: ok, calls: []}}}}
      tools: =inputs.tools`,
	})
	if report := p.Check(Definition{Name: "dynamic"}); len(report.Problems) != 0 {
		t.Fatal(report.Problems)
	}
	if _, err := p.Start(t.Context(), "dynamic", Values{"tools": []any{"text.upper", "text.upper"}}); err == nil || !strings.Contains(err.Error(), "list each tool once") {
		t.Fatalf("dynamic duplicates must fail at runtime: %v", err)
	}
}

func TestAgentModelInputs(t *testing.T) {
	p := project(t, map[string]string{
		"missing": `steps: {a: {use: agent, in: {goal: go, model: openai.chat}}}`,
		"filled":  `steps: {a: {use: agent, in: {goal: go, model: {use: openai.chat, in: {key: model_key}}}}}`,
	})
	addOpenAI(t, p)
	if err := p.SetSecret("model_key", "example"); err != nil {
		t.Fatal(err)
	}
	if problems := p.Check(Definition{Name: "missing"}).Problems; len(problems) != 1 || problems[0].Input != "model" || problems[0].Message != "fill key in this box; the caller supplies request" {
		t.Fatal(problems)
	}
	if problems := p.Check(Definition{Name: "filled"}).Problems; len(problems) != 0 {
		t.Fatal(problems)
	}
}

func TestAgentStandaloneToolProblem(t *testing.T) {
	p, _ := agentProject(t, "[text.upper, text.upper]")
	_, err := p.Start(t.Context(), "agent", Values{"goal": "go", "model": "script", "tools": []any{"text.upper", "text.upper"}})
	problems, ok := err.(Problems)
	if !ok || len(problems) != 1 || problems[0].Step != "" || problems[0].Input != "tools.1" {
		t.Fatalf("expected a standalone tools.1 error: %v", err)
	}
	_, err = p.Start(t.Context(), "ask", Values{"goal": "go"})
	if problems, ok = err.(Problems); !ok || len(problems) != 1 || problems[0].Step != "ask/a" || problems[0].Input != "tools.1" {
		t.Fatalf("expected a nested step error: %v", err)
	}
}
