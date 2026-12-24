package inode

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestGlueNodes(t *testing.T) {
	p := project(t, map[string]string{
		"append_keep": `inputs: {items: list of text, item: text}
steps:
  next: {use: list.append, in: {items: =inputs.items, item: =inputs.item}}
outputs: {before: =inputs.items, after: =next.result}`,
		"filter_words": `inputs: {words: list of text, part: text}
steps:
  kept:
    use: list.filter
    in:
      over: =inputs.words
      keep: {use: text.contains, in: {part: =inputs.part}}
outputs: {result: =kept.result}`,
		"filter_inline": `inputs: {words: list of text}
steps:
  kept:
    use: list.filter
    in:
      over: =inputs.words
      keep:
        use:
          inputs: {word: text}
          steps:
            has_a: {use: text.contains, in: {text: =inputs.word, part: a}}
            not_has_a: {use: bool.not, in: {value: =has_a.value}}
          outputs: {keep: =not_has_a.value}
outputs: {result: =kept.result}`,
		"eq_words": `inputs: {text: text, want: number}
steps:
  n: {use: text.words, in: {text: =inputs.text}}
  eq: {use: data.equal, in: {a: =n.count, b: =inputs.want}}
outputs: {value: =eq.value}`,
	})

	for _, test := range []struct {
		name   string
		inputs Values
		want   Values
	}{
		{"json.parse", Values{"text": ` {"a": 1, "b": [true, null]} `}, Values{"value": Values{"a": float64(1), "b": []any{true, nil}}}},
		{"json.parse", Values{"text": `null`}, Values{"value": nil}},
		{"json.parse", Values{"text": `42`}, Values{"value": float64(42)}},
		{"json.format", Values{"value": Values{"a": float64(1), "b": []any{true, nil}}}, Values{"text": `{"a":1,"b":[true,null]}`}},
		{"json.format", Values{"value": "<b>&</b>"}, Values{"text": `"<b>&</b>"`}},
		{"json.format", Values{"value": nil}, Values{"text": `null`}},
		{"data.equal", Values{"a": Values{"x": float64(1), "y": "z"}, "b": Values{"y": "z", "x": float64(1)}}, Values{"value": true}},
		{"data.equal", Values{"a": []any{float64(1), float64(2)}, "b": []any{float64(2), float64(1)}}, Values{"value": false}},
		{"data.equal", Values{"a": nil, "b": []any{}}, Values{"value": false}},
		{"eq_words", Values{"text": "one two", "want": float64(2)}, Values{"value": true}},
		{"bool.not", Values{"value": true}, Values{"value": false}},
		{"bool.not", Values{"value": false}, Values{"value": true}},
		{"bool.and", Values{"a": true, "b": true}, Values{"value": true}},
		{"bool.and", Values{"a": true, "b": false}, Values{"value": false}},
		{"bool.and", Values{"a": false, "b": true}, Values{"value": false}},
		{"bool.and", Values{"a": false, "b": false}, Values{"value": false}},
		{"bool.or", Values{"a": true, "b": true}, Values{"value": true}},
		{"bool.or", Values{"a": true, "b": false}, Values{"value": true}},
		{"bool.or", Values{"a": false, "b": true}, Values{"value": true}},
		{"bool.or", Values{"a": false, "b": false}, Values{"value": false}},
		{"text.template", Values{
			"template": "Hi {{user.name}}, #{{ n }} ({{big}}), ok={{ok}}, tag={{tags.1}}, raw={{meta}}, nil={{none}}, lit={{a.b}}, {{open",
			"values": Values{
				"user": Values{"name": "Ada"},
				"n":    float64(3),
				"big":  float64(1000000),
				"ok":   true,
				"tags": []any{"x", "y"},
				"meta": Values{"k": "v"},
				"none": nil,
				"a.b":  "dot",
			},
		}, Values{"text": `Hi Ada, #3 (1000000), ok=true, tag=y, raw={"k":"v"}, nil=null, lit=dot, {{open`}},
		{"text.contains", Values{"text": "hello world", "part": "world"}, Values{"value": true}},
		{"text.contains", Values{"text": "hello world", "part": "mars"}, Values{"value": false}},
		{"text.contains", Values{"text": "hello", "part": ""}, Values{"value": true}},
		{"text.split", Values{"text": "a\nb\nc"}, Values{"parts": []any{"a", "b", "c"}}},
		{"text.split", Values{"text": "a,b,c", "separator": ","}, Values{"parts": []any{"a", "b", "c"}}},
		{"text.split", Values{"text": ""}, Values{"parts": []any{""}}},
		{"list.length", Values{"items": []any{}}, Values{"count": float64(0)}},
		{"list.length", Values{"items": []any{"a", float64(2), true}}, Values{"count": float64(3)}},
		{"append_keep", Values{"items": []any{"a", "b"}, "item": "c"}, Values{"before": []any{"a", "b"}, "after": []any{"a", "b", "c"}}},
		{"filter_words", Values{"words": []any{"cat", "dog", "car", "ant"}, "part": "a"}, Values{"result": []any{"cat", "car", "ant"}}},
		{"filter_words", Values{"words": []any{}, "part": "a"}, Values{"result": []any{}}},
		{"filter_words", Values{"words": []any{"dog", "fox"}, "part": "z"}, Values{"result": []any{}}},
		{"filter_inline", Values{"words": []any{"cat", "dog", "car", "fox"}}, Values{"result": []any{"dog", "fox"}}},
	} {
		run, err := p.Start(t.Context(), test.name, test.inputs)
		if err != nil || !reflect.DeepEqual(run.Outputs, test.want) {
			t.Fatalf("%s(%#v): got %+v, %v; want %#v", test.name, test.inputs, run, err, test.want)
		}
	}

	for _, name := range []string{
		"json.parse", "json.format", "data.equal",
		"bool.not", "bool.and", "bool.or",
		"text.template", "text.contains", "text.split",
		"list.length", "list.append", "list.filter",
	} {
		node, err := p.Describe(name)
		if err != nil || !node.NoOutsideEffect {
			t.Fatalf("%s must have NoOutsideEffect: %+v, %v", name, node, err)
		}
	}

	for _, failure := range []struct {
		name   string
		inputs Values
		want   string
	}{
		{"json.parse", Values{"text": `{bad`}, "supply valid JSON"},
		{"json.parse", Values{"text": `123 456`}, "supply valid JSON"},
		{"json.parse", Values{"text": ``}, "supply valid JSON"},
		{"text.template", Values{"template": "hi {{missing}}", "values": Values{"name": "Ada"}}, `missing key "missing"`},
		{"text.template", Values{"template": "hi {{user.age}}", "values": Values{"user": Values{"name": "Ada"}}}, `missing key "user.age"`},
	} {
		if _, err := p.Start(t.Context(), failure.name, failure.inputs); err == nil || !strings.Contains(err.Error(), failure.want) {
			t.Fatalf("%s(%#v): want %q, got %v", failure.name, failure.inputs, failure.want, err)
		}
	}

	// Verify list.filter propagates predicate failures.
	p.nodes["fail_pred"] = Node{
		Name: "fail_pred", Doc: "Always fails predicate.",
		Inputs: Ports{"text": {Type: textType}}, Outputs: Ports{"keep": {Type: boolType}},
		run: func(_ context.Context, _ Values, _ Call) (Values, error) {
			return nil, errBoom
		},
	}
	if _, err := p.Start(t.Context(), "list.filter", Values{"over": []any{"x"}, "keep": "fail_pred"}); err == nil || !strings.Contains(err.Error(), "predicate boom") {
		t.Fatalf("list.filter failure propagation: %v", err)
	}
}

var errBoom = &runFailure{step: "pred", err: errPredicate}
var errPredicate = textError("predicate boom")

type textError string

func (e textError) Error() string { return string(e) }

func TestHTTPRequestNode(t *testing.T) {
	var gotMethod, gotAuth, gotCustom, gotNum, gotBool, gotBody string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotAuth = r.Header.Get("Authorization")
		gotCustom = r.Header.Get("X-Custom")
		gotNum = r.Header.Get("X-Num")
		gotBool = r.Header.Get("X-Flag")
		data := make([]byte, r.ContentLength)
		if r.ContentLength > 0 {
			r.Body.Read(data)
		}
		gotBody = string(data)
		switch r.URL.Path {
		case "/echo":
			w.WriteHeader(http.StatusCreated)
			w.Write([]byte("echo:" + gotAuth + ":" + gotBody))
		case "/authget":
			w.Write([]byte("auth:" + gotAuth + ":" + gotCustom))
		case "/huge":
			w.Write(make([]byte, 8<<20+1))
		case "/missing":
			w.WriteHeader(http.StatusNotFound)
			w.Write([]byte("nope"))
		default:
			w.Write([]byte("ok"))
		}
	}))
	defer server.Close()

	p := project(t, nil)
	if err := p.SetSecret("api_tok", "super-secret-token"); err != nil {
		t.Fatal(err)
	}
	node, err := p.Describe("http.request")
	if err != nil || node.NoOutsideEffect {
		t.Fatalf("http.request must not claim NoOutsideEffect: %+v, %v", node, err)
	}

	run, err := p.Start(t.Context(), "http.request", Values{"url": server.URL + "/ok"})
	if err != nil || gotMethod != "GET" || run.Outputs["status"] != float64(200) || run.Outputs["body"] != "ok" {
		t.Fatalf("default GET: method=%q %+v, %v", gotMethod, run, err)
	}

	run, err = p.Start(t.Context(), "http.request", Values{
		"method":  "post",
		"url":     server.URL + "/echo",
		"headers": Values{"Authorization": "Bearer wrong", "X-Custom": "hi", "X-Num": float64(7), "X-Flag": true},
		"body":    "payload",
		"bearer":  "api_tok",
	})
	if err != nil {
		t.Fatal(err)
	}
	if gotMethod != "POST" || gotAuth != "Bearer super-secret-token" || gotCustom != "hi" || gotNum != "7" || gotBool != "true" || gotBody != "payload" {
		t.Fatalf("request mismatch: method=%q auth=%q custom=%q num=%q bool=%q body=%q", gotMethod, gotAuth, gotCustom, gotNum, gotBool, gotBody)
	}
	if run.Outputs["status"] != float64(201) || run.Outputs["body"] != "echo:Bearer [secret api_tok]:payload" || strings.Contains(run.Outputs["body"].(string), "super-secret-token") {
		t.Fatalf("response / secret scrubbing: %+v", run.Outputs)
	}

	// http.get supports headers and bearer inside retry (still NoOutsideEffect: true).
	p = fileProject(t, map[string]string{
		"retry_get.flow": `steps:
  r:
    use: retry
    in:
      times: 2
      do:
        use: http.get
        in:
          url: ` + server.URL + `/authget
          headers: {Authorization: "Bearer overridden", X-Custom: retried}
          bearer: api_tok
outputs: {result: =r.result}`,
	})
	if err := p.SetSecret("api_tok", "super-secret-token"); err != nil {
		t.Fatal(err)
	}
	run, err = p.Start(t.Context(), "retry_get", nil)
	if err != nil {
		t.Fatalf("http.get inside retry failed: %v", err)
	}
	res := run.Outputs["result"].(Values)
	if res["status"] != float64(200) || res["body"] != "auth:Bearer [secret api_tok]:retried" || gotAuth != "Bearer super-secret-token" {
		t.Fatalf("retry http.get mismatch: %+v auth=%q", res, gotAuth)
	}

	// Both http.get and http.request reject bodies over 8 MiB.
	for _, name := range []string{"http.get", "http.request"} {
		if _, err := p.Start(t.Context(), name, Values{"url": server.URL + "/huge"}); err == nil || !strings.Contains(err.Error(), "response body over 8 MiB is unsupported") {
			t.Fatalf("%s huge response: %v", name, err)
		}
	}

	run, err = p.Start(t.Context(), "http.request", Values{"url": server.URL + "/missing"})
	if err != nil || run.Outputs["status"] != float64(404) || run.Outputs["body"] != "nope" {
		t.Fatalf("404 response: %+v, %v", run, err)
	}

	if _, err := p.Start(t.Context(), "http.request", Values{"method": "   ", "url": server.URL + "/ok"}); err == nil || !strings.Contains(err.Error(), "supply an HTTP method") {
		t.Fatalf("empty method: %v", err)
	}
	if _, err := p.Start(t.Context(), "http.request", Values{"url": server.URL + "/ok", "headers": Values{"X-Bad": Values{"nested": true}}}); err == nil || !strings.Contains(err.Error(), "input headers.X-Bad") {
		t.Fatalf("non-scalar header: %v", err)
	}
}
