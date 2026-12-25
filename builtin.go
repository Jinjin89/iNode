package inode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/html"
)

// notToolName matches what model APIs do not accept in a tool name.
var notToolName = regexp.MustCompile(`[^\w-]`)

// templateSlot matches {{key}} placeholders, including dotted paths such as {{user.name}}.
var templateSlot = regexp.MustCompile(`\{\{\s*([^{}\s]+)\s*\}\}`)

type agentTool struct {
	step  *Step
	ports Ports
}

func validateAgentTools(raw any) (map[string]agentTool, []any, Problems) {
	items, _ := raw.([]any)
	tools, definitions := map[string]agentTool{}, []any{}
	var problems Problems
	for i, item := range items {
		tool, ok := item.(*Step)
		if !ok || tool == nil || tool.plan == nil {
			continue // Dynamic references and broken steps have no static tool definition.
		}
		name := notToolName.ReplaceAllString(tool.plan.Name, "_")
		if tool.Use.Workflow != nil {
			name = fmt.Sprintf("tool_%d", i+1)
			for n := 1; tools[name].step != nil; n++ {
				name = fmt.Sprintf("tool_%d", n)
			}
		}
		ports := tool.openInputs()
		parameters := schema(typeOf(ports.tree()))
		if tools[name].step != nil || tool.plan.Doc == "" || parameters == nil {
			problems = append(problems, Problem{Input: "tools." + strconv.Itoa(i), Message: fmt.Sprintf("tool %q: list each tool once, give it a description, and fill secret, file and node inputs in its box", name)})
		}
		tools[name] = agentTool{tool, ports}
		definitions = append(definitions, Values{"name": name, "description": tool.plan.Doc, "parameters": parameters})
	}
	return tools, definitions, problems
}

func builtins(dir string) map[string]Node {
	client := &http.Client{Timeout: 30 * time.Second}
	doHTTP := func(ctx context.Context, method, target string, headers Values, bearer, body string) (Values, error) {
		method = strings.ToUpper(strings.TrimSpace(method))
		if method == "" {
			return nil, fmt.Errorf("input method: supply an HTTP method such as GET or POST")
		}
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		request, err := http.NewRequestWithContext(ctx, method, target, bodyReader)
		if err != nil {
			return nil, err
		}
		for _, key := range keys(headers) {
			value := headers[key]
			switch value.(type) {
			case string, float64, bool:
				request.Header.Set(key, programText(value))
			default:
				return nil, fmt.Errorf("input headers.%s: supply a text, number, or bool header value", key)
			}
		}
		if bearer != "" {
			request.Header.Set("Authorization", "Bearer "+bearer)
		}
		response, err := client.Do(request)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		data, err := io.ReadAll(io.LimitReader(response.Body, 8<<20+1))
		if err != nil {
			return nil, err
		}
		if len(data) > 8<<20 {
			return nil, fmt.Errorf("response body over 8 MiB is unsupported")
		}
		return Values{"status": response.StatusCode, "body": string(data)}, nil
	}
	return map[string]Node{
		"schedule.every": {
			Doc: "Emit the time every interval in seconds, for example 60 for one minute.", NoOutsideEffect: true,
			Inputs: Ports{"interval": {Type: numberType}}, Outputs: Ports{"time": {Type: textType}}, watch: every,
		},
		"schedule.daily": {
			Doc: "Emit the time once a day at a local time, written HH:MM, for example 08:00.", NoOutsideEffect: true,
			Inputs: Ports{"at": {Type: textType}}, Outputs: Ports{"time": {Type: textType}}, watch: daily,
		},
		"folder.new_file": {
			Doc: "Check new file names once a second: files present when switched on are ignored; files removed before being seen are missed; files can be reported before writing finishes.", NoOutsideEffect: true,
			Inputs: Ports{"path": {Type: textType}}, Outputs: Ports{"path": {Type: textType}, "name": {Type: textType}},
			watch: func(ctx context.Context, in Values) (watch, error) {
				return newFile(ctx, Values{"path": LocalPath(dir, in["path"].(string))})
			},
		},
		"map": {
			Doc: "Call a node for each item, one at a time, preserving order.", NoOutsideEffect: true,
			Inputs: Ports{"over": {Type: typ("list of T")}, "do": {Type: typ("node(T) gives U")}}, Outputs: Ports{"result": {Type: typ("list of U")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				result := []any{}
				for _, item := range in["over"].([]any) {
					value, err := call(ctx, in["do"].(*Step), item)
					if err != nil {
						return nil, err
					}
					result = append(result, value)
				}
				return Values{"result": result}, nil
			},
		},
		"choose": {
			Doc: "Call one of two nodes according to a boolean.", NoOutsideEffect: true,
			Inputs: Ports{"if": {Type: boolType}, "then": {Type: typ("node() gives T")}, "else": {Type: typ("node() gives T")}}, Outputs: Ports{"result": {Type: typ("T")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				branch := "else"
				if in["if"].(bool) {
					branch = "then"
				}
				value, err := call(ctx, in[branch].(*Step), nil)
				return Values{"result": value}, err
			},
		},
		"repeat": {
			Doc: "Call a node with its previous state until done, failing at max calls.", NoOutsideEffect: true,
			Inputs: Ports{"start": {Type: typ("T")}, "do": {Type: typ("node(T) gives object{state: T, done: bool}")}, "max": {Type: numberType}}, Outputs: Ports{"result": {Type: typ("T")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				max, err := positiveCount(in["max"], "max")
				if err != nil {
					return nil, err
				}
				state := in["start"]
				for i := 0; i < max; i++ {
					value, err := call(ctx, in["do"].(*Step), state)
					if err != nil {
						return nil, err
					}
					reply := value.(Values)
					state = reply["state"]
					if reply["done"].(bool) {
						return Values{"result": state}, nil
					}
				}
				return nil, fmt.Errorf("reached max without done; increase max or make the node return done")
			},
		},
		"agent": {
			Doc: "Let an AI model call the given nodes as tools until it answers; the model chooses when to call them, including nodes with outside effects, and nothing asks first.",
			Inputs: Ports{
				"goal":         {Type: textType},
				"instructions": {Type: textType, Optional: true},
				"model":        {Type: typ("node(object{messages: list of object, tools: list of object}) gives object{text: text, calls: list of object}")},
				"tools":        {Type: typ("list of node(any) gives any"), Default: []any{}, acceptZeroInput: true},
				"max":          {Type: numberType, Default: float64(10)},
			},
			Outputs: Ports{"result": {Type: textType}},
			check: func(in Values) Problems {
				_, _, problems := validateAgentTools(in["tools"])
				return problems
			},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				max, err := positiveCount(in["max"], "max")
				if err != nil {
					return nil, err
				}
				tools, definitions, problems := validateAgentTools(in["tools"])
				if len(problems) != 0 {
					return nil, problems
				}
				messages := []any{}
				if instructions, ok := in["instructions"].(string); ok && instructions != "" {
					messages = append(messages, Values{"role": "system", "text": instructions})
				}
				messages = append(messages, Values{"role": "user", "text": in["goal"]})
				for i := 0; i < max; i++ {
					value, err := call(ctx, in["model"].(*Step), Values{"messages": messages, "tools": definitions})
					if err != nil {
						return nil, err
					}
					reply := value.(Values)
					calls := reply["calls"].([]any)
					if len(calls) == 0 {
						return Values{"result": reply["text"]}, nil
					}
					messages = append(messages, Values{"role": "assistant", "text": reply["text"], "calls": calls})
					for _, item := range calls {
						request := item.(Values)
						name, _ := request["name"].(string)
						tool := tools[name]
						if tool.step == nil {
							return nil, fmt.Errorf("the model called unknown tool %q; use a model that keeps to the given tools", name)
						}
						names, ports := keys(tool.ports), tool.ports
						rawArgs, hasInput := request["input"]
						arguments, ok := rawArgs.(Values)
						if !hasInput || !ok {
							return nil, fmt.Errorf("the model called tool %q without an input object", name)
						}
						for _, k := range keys(arguments) {
							if _, ok := ports[k]; !ok {
								return nil, fmt.Errorf("the model called tool %q with unknown input %q", name, k)
							}
						}
						for _, inName := range names {
							val, exists := arguments[inName]
							if !exists {
								return nil, fmt.Errorf("the model called tool %q without required input %s", name, inName)
							}
							if _, err := match(val, ports[inName].Type, nil); err != nil {
								return nil, fmt.Errorf("the model called tool %q with unfit input %s: %w", name, inName, err)
							}
						}
						var input any
						switch len(names) {
						case 0:
						case 1:
							input = arguments[names[0]]
						default:
							packed := Values{}
							for _, inName := range names {
								packed[inName] = arguments[inName]
							}
							input = packed
						}
						value, err := call(ctx, tool.step, input)
						if ctx.Err() != nil {
							return nil, ctx.Err()
						}
						result, _ := json.Marshal(value)
						if err != nil {
							result = []byte("failed: " + err.Error())
						}
						messages = append(messages, Values{"role": "tool", "id": request["id"], "text": string(result)})
					}
				}
				return nil, fmt.Errorf("reached max without an answer; increase max or narrow the goal")
			},
		},
		"retry": {
			Doc: "Call a node with no outside effect until it succeeds; times includes the first attempt and costs may repeat.", NoOutsideEffect: true,
			Inputs: Ports{"do": {Type: typ("node() gives T"), NoOutsideEffect: true}, "times": {Type: numberType}}, Outputs: Ports{"result": {Type: typ("T")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				times, err := positiveCount(in["times"], "times")
				if err != nil {
					return nil, err
				}
				for i := 0; i < times; i++ {
					var value any
					value, err = call(ctx, in["do"].(*Step), nil)
					if err == nil {
						return Values{"result": value}, nil
					}
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
				}
				return nil, err
			},
		},
		"try": {
			Doc: "Call a node, or pass its failed step and message to an error handler.", NoOutsideEffect: true,
			Inputs: Ports{"do": {Type: typ("node() gives T")}, "on_error": {Type: typ("node(object) gives T")}}, Outputs: Ports{"result": {Type: typ("T")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				value, err := call(ctx, in["do"].(*Step), nil)
				if err != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					step, message := "", err.Error()
					var failure *runFailure
					if errors.As(err, &failure) {
						step, message = failure.step, failure.err.Error()
					}
					value, err = call(ctx, in["on_error"].(*Step), Values{"step": step, "message": message})
				}
				return Values{"result": value}, err
			},
		},
		"data.value": {
			Doc: "Return a plain data value.", NoOutsideEffect: true,
			Inputs: Ports{"value": {Type: anyType}}, Outputs: Ports{"value": {Type: anyType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": in["value"]}, nil
			},
		},
		"json.parse": {
			Doc: "Parse JSON text into a value.", NoOutsideEffect: true,
			Inputs: Ports{"text": {Type: textType}}, Outputs: Ports{"value": {Type: anyType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				var value any
				if err := json.Unmarshal([]byte(in["text"].(string)), &value); err != nil {
					return nil, fmt.Errorf("input text: supply valid JSON: %w", err)
				}
				return Values{"value": value}, nil
			},
		},
		"json.format": {
			Doc: "Format a value as JSON text.", NoOutsideEffect: true,
			Inputs: Ports{"value": {Type: anyType}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				var buf bytes.Buffer
				enc := json.NewEncoder(&buf)
				enc.SetEscapeHTML(false)
				if err := enc.Encode(in["value"]); err != nil {
					return nil, err
				}
				return Values{"text": strings.TrimSuffix(buf.String(), "\n")}, nil
			},
		},
		"data.equal": {
			Doc: "Test whether two values are equal.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: anyType}, "b": {Type: anyType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				a, err := jsonData(in["a"])
				if err != nil {
					return nil, err
				}
				b, err := jsonData(in["b"])
				if err != nil {
					return nil, err
				}
				return Values{"value": reflect.DeepEqual(a, b)}, nil
			},
		},
		"bool.not": {
			Doc: "Invert a boolean value.", NoOutsideEffect: true,
			Inputs: Ports{"value": {Type: boolType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": !in["value"].(bool)}, nil
			},
		},
		"bool.and": {
			Doc: "Return true when both a and b are true.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: boolType}, "b": {Type: boolType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": in["a"].(bool) && in["b"].(bool)}, nil
			},
		},
		"bool.or": {
			Doc: "Return true when either a or b is true.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: boolType}, "b": {Type: boolType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": in["a"].(bool) || in["b"].(bool)}, nil
			},
		},
		"text.template": {
			Doc: "Replace {{key}} placeholders using values from an object, including dotted paths such as {{user.name}}.", NoOutsideEffect: true,
			Inputs: Ports{"template": {Type: textType}, "values": {Type: Type{Name: "object"}}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				text := in["template"].(string)
				values := in["values"].(Values)
				var out strings.Builder
				last := 0
				for _, match := range templateSlot.FindAllStringSubmatchIndex(text, -1) {
					out.WriteString(text[last:match[0]])
					key := text[match[2]:match[3]]
					value, ok := values[key]
					if !ok {
						var err error
						if value, err = selectPath(values, strings.Split(key, ".")); err != nil {
							return nil, fmt.Errorf("input values: missing key %q (%s)", key, err)
						}
					}
					switch value.(type) {
					case string, float64, bool:
						out.WriteString(programText(value))
					default:
						data, err := json.Marshal(value)
						if err != nil {
							return nil, err
						}
						out.Write(data)
					}
					last = match[1]
				}
				out.WriteString(text[last:])
				return Values{"text": out.String()}, nil
			},
		},
		"text.contains": {
			Doc: "Test whether text contains part.", NoOutsideEffect: true,
			Inputs: Ports{"text": {Type: textType}, "part": {Type: textType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": strings.Contains(in["text"].(string), in["part"].(string))}, nil
			},
		},
		"text.split": {
			Doc: `Split text on separator using standard string splitting (empty text returns [""]).`, NoOutsideEffect: true,
			Inputs: Ports{"text": {Type: textType}, "separator": {Type: textType, Default: "\n"}}, Outputs: Ports{"parts": {Type: Type{Name: "list", Item: &textType}}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				raw := strings.Split(in["text"].(string), in["separator"].(string))
				parts := make([]any, len(raw))
				for i, part := range raw {
					parts[i] = part
				}
				return Values{"parts": parts}, nil
			},
		},
		"list.length": {
			Doc: "Count the items in a list.", NoOutsideEffect: true,
			Inputs: Ports{"items": {Type: typ("list of any")}}, Outputs: Ports{"count": {Type: numberType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"count": len(in["items"].([]any))}, nil
			},
		},
		"list.append": {
			Doc: "Return a new list with item appended at the end.", NoOutsideEffect: true,
			Inputs: Ports{"items": {Type: typ("list of T")}, "item": {Type: typ("T")}}, Outputs: Ports{"result": {Type: typ("list of T")}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				items := in["items"].([]any)
				result := make([]any, len(items)+1)
				copy(result, items)
				result[len(items)] = in["item"]
				return Values{"result": result}, nil
			},
		},
		"list.filter": {
			Doc: "Call keep for each item, one at a time, returning items where keep gives true.", NoOutsideEffect: true,
			Inputs: Ports{"over": {Type: typ("list of T")}, "keep": {Type: typ("node(T) gives bool")}}, Outputs: Ports{"result": {Type: typ("list of T")}},
			run: func(ctx context.Context, in Values, call Call) (Values, error) {
				result := []any{}
				for _, item := range in["over"].([]any) {
					value, err := call(ctx, in["keep"].(*Step), item)
					if err != nil {
						return nil, err
					}
					if value.(bool) {
						result = append(result, item)
					}
				}
				return Values{"result": result}, nil
			},
		},
		"text.upper": {
			Doc: "Convert text to uppercase.", NoOutsideEffect: true,
			Inputs: Ports{"text": {Type: textType}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"text": strings.ToUpper(in["text"].(string))}, nil
			},
		},
		"text.words": {
			Doc: "Count whitespace-separated words.", NoOutsideEffect: true,
			Inputs: Ports{"text": {Type: textType}}, Outputs: Ports{"count": {Type: numberType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"count": len(strings.Fields(in["text"].(string)))}, nil
			},
		},
		"text.join": {
			Doc: "Join a list of texts with a separator.", NoOutsideEffect: true,
			Inputs: Ports{"parts": {Type: Type{Name: "list", Item: &textType}}, "separator": {Type: textType, Default: " "}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				items := in["parts"].([]any)
				parts := make([]string, len(items))
				for i, item := range items {
					parts[i] = item.(string)
				}
				return Values{"text": strings.Join(parts, in["separator"].(string))}, nil
			},
		},
		"number.add": {
			Doc: "Add two numbers.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"value": {Type: numberType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": in["a"].(float64) + in["b"].(float64)}, nil
			},
		},
		"number.divide": {
			Doc: "Divide two numbers; a zero divisor fails.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"value": {Type: numberType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				if in["b"].(float64) == 0 {
					return nil, fmt.Errorf("input b: supply a non-zero divisor")
				}
				return Values{"value": in["a"].(float64) / in["b"].(float64)}, nil
			},
		},
		"number.less": {
			Doc: "Test whether a is less than b.", NoOutsideEffect: true,
			Inputs: Ports{"a": {Type: numberType}, "b": {Type: numberType}}, Outputs: Ports{"value": {Type: boolType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				return Values{"value": in["a"].(float64) < in["b"].(float64)}, nil
			},
		},
		"file.save": {
			Doc:    "Save a stored file, creating folders and replacing the destination; paths start at the project folder or ~/.",
			Inputs: Ports{"file": {Type: Type{Name: "file"}}, "path": {Type: textType}}, Outputs: Ports{"path": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				name := LocalPath(dir, in["path"].(string))
				source, err := os.Open((&Project{dir: dir}).blob(in["file"].(fileRef)))
				if err != nil {
					return nil, err
				}
				defer source.Close()
				if err = os.MkdirAll(filepath.Dir(name), 0755); err == nil {
					err = writeStream(name, source, 0644, true)
				}
				return Values{"path": name}, err
			},
		},
		"file.read": {
			Doc: "Read a UTF-8 text file; paths start at the project folder or ~/.", NoOutsideEffect: true,
			Inputs: Ports{"path": {Type: textType}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				data, err := os.ReadFile(LocalPath(dir, in["path"].(string)))
				return Values{"text": string(data)}, err
			},
		},
		"file.write": {
			Doc:    "Write a text file, replacing its contents; its parent folder must exist; paths start at the project folder or ~/.",
			Inputs: Ports{"path": {Type: textType}, "text": {Type: textType}}, Outputs: Ports{"path": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				name := in["path"].(string)
				err := os.WriteFile(LocalPath(dir, name), []byte(in["text"].(string)), 0644)
				return Values{"path": name}, err
			},
		},
		"http.get": {
			Doc: "Get an HTTP response, including error statuses; bearer sets and overrides Authorization, bodies over 8 MiB fail, and requests time out after 30 seconds.", NoOutsideEffect: true,
			Inputs: Ports{
				"url":     {Type: textType},
				"headers": {Type: Type{Name: "object"}, Optional: true},
				"bearer":  {Type: Type{Name: "secret"}, Optional: true},
			},
			Outputs: Ports{"body": {Type: textType}, "status": {Type: numberType}},
			run: func(ctx context.Context, in Values, _ Call) (Values, error) {
				headers, _ := in["headers"].(Values)
				bearer, _ := in["bearer"].(string)
				return doHTTP(ctx, http.MethodGet, in["url"].(string), headers, bearer, "")
			},
		},
		"http.request": {
			Doc: "Send an HTTP request and return its status and body, including error statuses; body is sent as text (set Content-Type in headers), bearer sets and overrides Authorization, bodies over 8 MiB fail, and requests time out after 30 seconds.",
			Inputs: Ports{
				"method":  {Type: textType, Default: "GET"},
				"url":     {Type: textType},
				"headers": {Type: Type{Name: "object"}, Optional: true},
				"body":    {Type: textType, Optional: true},
				"bearer":  {Type: Type{Name: "secret"}, Optional: true},
			},
			Outputs: Ports{"status": {Type: numberType}, "body": {Type: textType}},
			run: func(ctx context.Context, in Values, _ Call) (Values, error) {
				headers, _ := in["headers"].(Values)
				bearer, _ := in["bearer"].(string)
				body, _ := in["body"].(string)
				return doHTTP(ctx, in["method"].(string), in["url"].(string), headers, bearer, body)
			},
		},
		"html.to_text": {
			Doc: "Join HTML text fragments with spaces, excluding scripts and styles.", NoOutsideEffect: true,
			Inputs: Ports{"html": {Type: textType}}, Outputs: Ports{"text": {Type: textType}},
			run: func(_ context.Context, in Values, _ Call) (Values, error) {
				document, err := html.Parse(strings.NewReader(in["html"].(string)))
				if err != nil {
					return nil, err
				}
				var text strings.Builder
				var visit func(*html.Node)
				visit = func(node *html.Node) {
					if node.Type == html.ElementNode && (node.Data == "script" || node.Data == "style") {
						return
					}
					if node.Type == html.TextNode {
						text.WriteString(node.Data)
						text.WriteByte(' ')
					}
					for child := node.FirstChild; child != nil; child = child.NextSibling {
						visit(child)
					}
				}
				visit(document)
				return Values{"text": strings.Join(strings.Fields(text.String()), " ")}, nil
			},
		},
	}
}

// schema is the JSON Schema of a plain data type, as a model's tool definition needs it; nil when the type is not plain data.
func schema(t Type) Values {
	switch plain, ok := map[string]Values{"text": {"type": "string"}, "number": {"type": "number"}, "bool": {"type": "boolean"}, "object": {"type": "object"}, "any": {}}[t.Name]; {
	case t.Item != nil && schema(*t.Item) != nil:
		return Values{"type": "array", "items": schema(*t.Item)}
	case t.Fields == nil && ok:
		return plain
	case t.Fields != nil && t.Name == "object":
		properties := Values{}
		for name, field := range t.Fields {
			property := schema(field)
			if property == nil {
				return nil
			}
			properties[name] = property
		}
		return Values{"type": "object", "properties": properties, "required": keys(t.Fields), "additionalProperties": false}
	}
	return nil
}

func typ(text string) Type {
	var t Type
	if err := t.UnmarshalText([]byte(text)); err != nil {
		panic(err)
	}
	return t
}

func positiveCount(value any, input string) (int, error) {
	n := value.(float64)
	if n <= 0 || n != float64(int(n)) {
		return 0, fmt.Errorf("input %s: supply a positive whole number", input)
	}
	return int(n), nil
}
