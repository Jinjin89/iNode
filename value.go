package inode

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
)

func selectPath(value any, parts []string) (any, error) {
	for _, part := range parts {
		if load, ok := value.(func() (any, error)); ok {
			var err error
			value, err = load()
			if err != nil {
				return nil, err
			}
		}
		var next any
		var names []string
		found, list := false, false
		index, indexErr := strconv.Atoi(part)
		switch current := value.(type) {
		case map[string]any:
			next, found = current[part]
			if !found {
				names = keys(current)
			}
		case []any:
			list = true
			if indexErr == nil && index >= 0 && index < len(current) {
				next, found = current[index], true
			}
		case Type:
			list = current.Name == "list"
			if current.Name == "any" || current.Name == "object" && current.Fields == nil {
				next, found = anyType, true
			} else if current.Fields != nil {
				next, found = current.Fields[part]
				if !found {
					names = keys(current.Fields)
				}
			} else if list && indexErr == nil && index >= 0 {
				next, found = *current.Item, true
			}
		}
		if !found {
			var err error
			switch {
			case list:
				err = fmt.Errorf("list index %q is invalid or out of range", part)
			case names != nil:
				err = fmt.Errorf("no field %q; choose one of %v", part, names)
			default:
				err = fmt.Errorf("no field %q; remove this path segment", part)
			}
			return nil, err
		}
		value = next
	}
	return value, nil
}

type valuePath []string

func (p valuePath) child(parts ...string) valuePath {
	return append(append(valuePath{}, p...), parts...)
}
func (p valuePath) String() string { return strings.Join(p, ".") }

func referenceParts(value string) []string {
	if strings.HasPrefix(value, "=") && !strings.HasPrefix(value, "==") {
		return strings.Split(value[1:], ".")
	}
	return nil
}

// A node-valued port is a leaf even when its syntax is an object.
func walk(value any, want Type, path valuePath, leaf func(any, Type, valuePath) (any, error)) (any, error) {
	if want.Name != "node" && !fileLike(value) {
		switch v := value.(type) {
		case []any:
			result := make([]any, len(v))
			itemType := anyType
			if want.Item != nil {
				itemType = *want.Item
			}
			for i, item := range v {
				var err error
				result[i], err = walk(item, itemType, path.child(strconv.Itoa(i)), leaf)
				if err != nil {
					return nil, err
				}
			}
			value = result
		case map[string]any:
			result := Values{}
			for _, name := range keys(v) {
				field := anyType
				if typ, exists := want.Fields[name]; exists {
					field = typ
				}
				var err error
				result[name], err = walk(v[name], field, path.child(name), leaf)
				if err != nil {
					return nil, err
				}
			}
			value = result
		}
	}
	return leaf(value, want, path)
}

type Reference struct {
	Step      string    `json:"step"`
	Input     string    `json:"input"`
	From      []string  `json:"from"`
	Path      valuePath `json:"path"`
	Unchecked bool      `json:"unchecked,omitempty"`
	Bad       bool      `json:"bad,omitempty"`
}

func resolve(value any, want Type, path valuePath, tree Values) (any, []Reference, error) {
	var found []Reference
	result, err := walk(value, want, path, func(value any, want Type, path valuePath) (any, error) {
		switch v := value.(type) {
		case string:
			if strings.HasPrefix(v, "==") {
				return v[1:], nil
			}
			if parts := referenceParts(v); parts != nil {
				if len(parts) < 2 {
					return nil, Problem{Input: path.String(), Message: v + " needs a step and output; use =step.output or == for literal text starting with ="}
				}
				selected, err := selectPath(tree, parts)
				if err != nil {
					return nil, Problem{Input: path.String(), Message: v + ": " + err.Error()}
				}
				unchecked, _ := match(selected, want, map[string]Type{})
				found = append(found, Reference{Input: path.String(), From: parts, Path: path, Unchecked: typeOf(selected).unchecked() || unchecked})
				return selected, nil
			}
		case *Step:
			bound := *v
			inputs, refs, err := resolve(v.In, typeOf(v.plan.Inputs.tree()), path.child("in"), tree)
			if err != nil {
				return nil, err
			}
			bound.In = inputs.(Values)
			found = append(found, refs...)
			return &bound, nil
		}
		return value, nil
	})
	return result, found, err
}

func normalise(value any) (any, error) {
	return walk(value, anyType, nil, func(value any, _ Type, _ valuePath) (any, error) {
		switch value.(type) {
		case *Step, fileRef, map[string]any, []any:
			return value, nil
		}
		return jsonData(value)
	})
}

func (step *Step) openInputs() Ports {
	open := Ports{}
	for name, port := range step.plan.Inputs {
		if _, filled := step.In[name]; !filled && port.required() {
			open[name] = port
		}
	}
	return open
}

// Validate the residual signature, including its output, before suggesting
// any fills. A tie can guide a candidate but is not advice for an existing box.
func (step *Step) splitInputs(port Port) ([]string, []string, *Step, bool) {
	caller, fill, unique := partitionInputs(step.openInputs(), port)
	trial := *step
	trial.In = Values{}
	maps.Copy(trial.In, step.In)
	for _, name := range fill {
		trial.In[name] = step.plan.Inputs[name].Type
	}
	// Match the type to avoid recursively diagnosing this same step.
	if _, err := matchPort(typeOf(&trial), port, nil); err != nil {
		return nil, nil, step, false
	}
	return caller, fill, &trial, unique
}

// Multiple open inputs are packed into an object. For a typed object the
// only possible multi-port subset is its exact field set. Otherwise the
// whole object fits or we need a single port.
func partitionInputs(open Ports, port Port) (caller, fill []string, unique bool) {
	names := keys(open)
	want, takesInput := port.Type.Fields["open input"]
	if !takesInput {
		return nil, names, true
	}
	if port.acceptZeroInput && isAnyNode(port.Type) {
		for _, name := range names {
			if schema(open[name].Type) == nil {
				fill = append(fill, name)
			} else {
				caller = append(caller, name)
			}
		}
		return caller, fill, true
	}
	if len(names) > 1 {
		if _, err := match(typeOf(open.tree()), want, nil); err == nil {
			return names, nil, true
		}
		if want.Name == "object" && len(want.Fields) > 1 {
			fields := Values{}
			for name := range want.Fields {
				if input, ok := open[name]; ok {
					fields[name] = input.Type
				}
			}
			if _, err := match(fields, want, nil); err == nil {
				caller, unique = keys(fields), true
			}
		}
	}
	if len(caller) == 0 {
		best := -1
		for _, name := range names {
			t := open[name].Type
			unknown, err := match(t, want, nil)
			if err != nil {
				continue
			}
			score := 0
			if !unknown {
				score += 2
			}
			if schema(t) != nil {
				score++
			}
			if score > best {
				caller, best, unique = []string{name}, score, true
			} else if score == best {
				unique = false
			}
		}
	}
	if len(caller) == 0 {
		return nil, nil, false
	}
	for _, name := range names {
		if !slices.Contains(caller, name) {
			fill = append(fill, name)
		}
	}
	return caller, fill, unique
}

func match(value any, want Type, types map[string]Type) (bool, error) {
	return matchValue(value, Port{Type: want}, types)
}

func matchValue(value any, port Port, types map[string]Type) (bool, error) {
	want := port.Type
	got := typeOf(value)
	if want.variable() {
		if bound, exists := types[want.Name]; exists {
			return match(value, bound, types)
		}
		if got.Name == "any" {
			return true, nil
		}
		types[want.Name], want = got, got
	}
	if want.Name == "any" {
		return false, nil
	}
	if fileLike(value) && want.Name == "file" {
		return false, nil
	}
	if got.Name == "text" && want.Name == "file" {
		_, unknown := value.(Type)
		return unknown, nil
	}
	if leaf, ok := value.(Type); ok && leaf.Name == "any" {
		return true, nil
	}
	unchecked := false
	switch v := value.(type) {
	case Type:
		if v.Name != want.Name {
			break
		}
		if v.Name == "object" && (v.Fields == nil || want.Fields == nil) {
			return true, nil
		}
		if v.Name == "object" || v.Name == "node" {
			if v.Name == "node" && len(v.Fields) != len(want.Fields) {
				advice := "fill or expose one input"
				if len(v.Fields) < len(want.Fields) {
					advice = "leave one input open"
				}
				return false, fmt.Errorf("open input count does not match %s; %s", want, advice)
			}
			return match(v.shape(), Type{Name: "object", Fields: want.Fields}, types)
		}
		if v.Name == "list" {
			return match(v.shape(), want, types)
		}
		return false, nil
	case *Step:
		unknown, err := match(got, want, types)
		if err == nil || want.Name != "node" || v.contract != nil {
			return unknown, err
		}
		open := v.openInputs()
		if len(open) > 1 {
			port.Type = want.substitute(types)
			if _, outputErr := match(got.Fields["output"], port.Type.Fields["output"], nil); outputErr != nil {
				return false, fmt.Errorf("field %q: %w", "output", outputErr)
			}
			caller, fill, _, unique := v.splitInputs(port)
			if unique && len(fill) > 0 {
				if port.NoOutsideEffect && !v.plan.NoOutsideEffect {
					return false, fmt.Errorf("open inputs %s do not match %s", strings.Join(keys(open), ", "), port.Type)
				}
				if len(caller) == 0 {
					return false, fmt.Errorf("fill %s in this box", strings.Join(fill, ", "))
				}
				return false, fmt.Errorf("fill %s in this box; the caller supplies %s", strings.Join(fill, ", "), strings.Join(caller, ", "))
			}
		}
		return unknown, err
	case []any:
		if want.Name != "list" {
			break
		}
		for i, item := range v {
			unknown, err := match(item, *want.Item, types)
			if err != nil {
				return false, fmt.Errorf("item %d: %w", i, err)
			}
			unchecked = unchecked || unknown
		}
		return unchecked, nil
	case map[string]any:
		if want.Name != "object" {
			break
		}
		if want.Fields == nil {
			return true, nil
		}
		if len(v) != len(want.Fields) {
			break
		}
		for _, name := range keys(want.Fields) {
			item, exists := v[name]
			if !exists {
				return false, fmt.Errorf("missing field %q; supply it", name)
			}
			unknown, err := match(item, want.Fields[name], types)
			if err != nil {
				return false, fmt.Errorf("field %q: %w", name, err)
			}
			unchecked = unchecked || unknown
		}
		return unchecked, nil
	default:
		if got.Name == want.Name || want.Name == "secret" && got.Name == "text" {
			return false, nil
		}
	}
	return false, fmt.Errorf("needs %s, got %s; supply a %s value or output", want, got, want)
}
