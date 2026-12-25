package inode

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
)

type FitsResult struct {
	Kind       string         `json:"kind"`
	Expected   string         `json:"expected,omitempty"`
	Box        *BoxSlotInfo   `json:"box,omitempty"`
	Candidates []FitCandidate `json:"candidates"`
}

type BoxSlotInfo struct {
	CallerInputs  []string `json:"caller_inputs,omitempty"`
	FillInputs    []string `json:"fill_inputs,omitempty"`
	AcceptsZero   bool     `json:"accepts_zero,omitempty"`
	NeedsNoEffect bool     `json:"needs_no_effect,omitempty"`
}

type FitCandidate struct {
	Name         string   `json:"name"`
	Doc          string   `json:"doc"`
	Mode         string   `json:"mode"`
	Status       string   `json:"status"`
	Port         string   `json:"port,omitempty"`
	WrapList     bool     `json:"wrap_list,omitempty"`
	CallerInputs []string `json:"caller_inputs,omitempty"`
	FillInputs   []string `json:"fill_inputs,omitempty"`
	Reason       string   `json:"reason,omitempty"`
}

type fitTarget struct {
	kind      string
	port      Port
	value     any
	source    bool
	check     func(*Step) Problems
	forwarded bool
}

func (p *Project) Fits(use Definition, target []string, selfName string) (FitsResult, error) {
	if len(target) == 0 {
		return FitsResult{}, fmt.Errorf("specify a target port path")
	}
	if selfName == "" {
		selfName = use.Name
	}
	selfName = strings.TrimSuffix(selfName, ".flow")
	excludeSelf := selfName != "" && (use.Workflow != nil || p.lookup(selfName).Workflow != nil)
	root, _, report := p.prepare(use, nil)
	if root.plan == nil {
		return FitsResult{}, Problems(report.Problems)
	}
	slot, err := resolveTarget(root, target)
	if err != nil {
		return FitsResult{}, err
	}
	current, _ := slot.value.(*Step)
	if len(target) >= 4 && target[0] == "steps" && target[2] == "in" && slot.value != nil {
		// Replacing a binding must not pin a generic input or output to
		// its old type. A list of boxes is an append, keeping all siblings.
		if _, list := slot.value.([]any); !list || slot.kind != "box" {
			cleared, _, _ := checker{project: p, unbound: target}.prepare(use, nil)
			replacement, err := resolveTarget(cleared, target)
			if err != nil {
				return FitsResult{}, err
			}
			replacement.value = slot.value
			slot = replacement
		}
	}
	port := slot.port
	result := FitsResult{Kind: slot.kind, Expected: port.Type.String(), Candidates: []FitCandidate{}}
	if slot.kind == "box" {
		result.Box = &BoxSlotInfo{
			AcceptsZero:   len(port.Type.Fields) == 1 || port.acceptZeroInput,
			NeedsNoEffect: port.NoOutsideEffect,
		}
		if current != nil && current.plan != nil && (!port.NoOutsideEffect || p.canFillPure(current, port)) {
			caller, fill, trial, unique := current.splitInputs(port)
			if unique && (slot.check == nil || len(slot.check(trial)) == 0) {
				result.Box.CallerInputs, result.Box.FillInputs = caller, fill
			}
		}
	}

	// Catalog order is alphabetical within each compatibility bucket.
	var buckets [5][]FitCandidate
	for _, name := range keys(p.nodes) {
		check := checker{project: p}
		if excludeSelf {
			if name == selfName {
				continue
			}
			// Check transitive calls, including boxes and input defaults.
			check.active = map[string]bool{selfName: true}
		}
		if slot.kind == "box" && port.NoOutsideEffect {
			check.pureFills = pureBoxFills(p.nodes[name], nil, port)
		}
		candidate, _, report := check.prepare(Definition{Name: name}, nil)
		if candidate.plan == nil || len(report.Problems) != 0 {
			continue
		}
		node := candidate.plan
		c := FitCandidate{Name: name, Doc: node.Doc, Mode: "wire", Status: "ready"}
		var fallback bool
		switch slot.kind {
		case "after":
			c.Mode = "after"
		case "output":
			if len(node.Outputs) == 0 {
				continue
			}
			c.Port = keys(node.Outputs)[0]
		case "box":
			c.Mode = "box"
			fallback = slot.fitBox(node, &c)
		case "value":
			fallback = slot.fitWire(node, &c)
		}
		bucket := 0
		switch {
		case c.Status == "incompatible":
			bucket = 4
		case fallback:
			bucket = 3
		case c.Status == "unchecked":
			bucket = 2
		case c.Status == "needs_fill":
			bucket = 1
		}
		buckets[bucket] = append(buckets[bucket], c)
	}
	for _, group := range buckets {
		result.Candidates = append(result.Candidates, group...)
	}
	return result, nil
}

func resolveTarget(root *Step, path []string) (fitTarget, error) {
	if len(path) == 1 {
		return inputTarget(root, path)
	}
	if len(path) >= 2 && path[0] == "in" {
		return inputTarget(root, path[1:])
	}
	flow := root.plan.Workflow
	if flow == nil {
		return fitTarget{}, fmt.Errorf("choose a workflow for target %q", strings.Join(path, "."))
	}
	id := path[1]
	step, exists := flow.Steps[id]
	switch path[0] {
	case "outputs":
		if len(path) == 2 && portName(id) {
			return fitTarget{kind: "output", port: Port{Type: anyType}}, nil
		}
	case "source":
		if len(path) == 2 && exists {
			return fitTarget{kind: "after"}, nil
		}
		var ports Ports
		if id == "inputs" {
			ports = root.plan.Inputs
		} else if step.plan != nil {
			ports = step.plan.Outputs
		}
		if len(path) > 2 {
			value, err := selectPath(ports.tree(), path[2:])
			if err != nil {
				return fitTarget{}, err
			}
			return fitTarget{kind: "value", source: true, port: Port{Type: typeOf(value)}}, nil
		}
	case "steps":
		if !exists {
			return fitTarget{}, fmt.Errorf("unknown step %q; choose an existing step", id)
		}
		if len(path) == 3 && path[2] == "after" {
			return fitTarget{kind: "after"}, nil
		}
		if len(path) >= 4 && path[2] == "in" {
			return inputTarget(&step, path[3:])
		}
	}
	return fitTarget{}, fmt.Errorf("invalid target port path %q", strings.Join(path, "."))
}

func inputTarget(owner *Step, path []string) (fitTarget, error) {
	if owner.plan == nil {
		return fitTarget{}, fmt.Errorf("unknown node %q; choose an installed node", owner.Use.Name)
	}
	name := path[0]
	port, ok := owner.plan.Inputs[name]
	if !ok {
		return fitTarget{}, fmt.Errorf("unknown input %q; choose one of %v", name, keys(owner.plan.Inputs))
	}
	value, set := owner.In[name]
	if !set {
		value = port.Default
	}
	for i, part := range path[1:] {
		if port.Type.Name == "node" {
			box, ok := value.(*Step)
			if !ok || part != "in" || i+2 >= len(path) {
				return fitTarget{}, fmt.Errorf("choose a boxed node and specify its input")
			}
			return inputTarget(box, path[i+2:])
		}
		if items, ok := value.([]any); ok {
			if idx, err := strconv.Atoi(part); err == nil && (idx < 0 || idx > len(items)) {
				return fitTarget{}, fmt.Errorf("list index %d is out of range", idx)
			}
		}
		field, err := selectPath(port.Type, []string{part})
		if err != nil {
			return fitTarget{}, err
		}
		port.Type = typeOf(field)
		value, _ = selectPath(value, []string{part})
	}
	list := port.Type.Item != nil && port.Type.Item.Name == "node"
	if list {
		port.Type = *port.Type.Item
	}
	if port.Type.Name != "node" {
		return fitTarget{kind: "value", port: port, value: value}, nil
	}
	slot := fitTarget{kind: "box", port: port, value: value, forwarded: owner.plan.Workflow != nil && port.acceptZeroInput}
	if owner.plan.check != nil {
		// Problems in other boxes should not prevent fixing this one.
		existing := owner.plan.check(owner.In)
		slot.check = func(candidate *Step) Problems {
			in := Values{}
			maps.Copy(in, owner.In)
			var replacement any = candidate
			if list {
				items, _ := value.([]any)
				replacement = append(slices.Clone(items), candidate)
			}
			in[name] = replaceBox(in[name], path[1:], replacement)
			bound := bind(owner.plan.Inputs, in, "", "", nil)
			for _, problem := range owner.plan.check(bound.Values) {
				if problem.Input == strings.Join(path, ".") || !slices.Contains(existing, problem) {
					return Problems{problem}
				}
			}
			return nil
		}
	}
	return slot, nil
}

// A list position may be the next empty slot, even when the list is unset.
func replaceBox(value any, path []string, next any) any {
	if len(path) == 0 {
		return next
	}
	if index, err := strconv.Atoi(path[0]); err == nil && index >= 0 {
		items, _ := value.([]any)
		if index >= len(items) {
			return append(slices.Clone(items), replaceBox(nil, path[1:], next))
		}
		copy := slices.Clone(items)
		copy[index] = replaceBox(items[index], path[1:], next)
		return copy
	}
	fields, _ := value.(Values)
	copy := Values{}
	maps.Copy(copy, fields)
	copy[path[0]] = replaceBox(fields[path[0]], path[1:], next)
	return copy
}

func (p *Project) canFillPure(step *Step, port Port) bool {
	if step.plan.NoOutsideEffect {
		return true
	}
	if step.plan.Workflow != nil {
		return false
	}
	fills := pureBoxFills(p.lookup(step.plan.Name), step.In, port)
	if len(fills) == 0 {
		return false
	}
	checked, _, report := checker{project: p, pureFills: fills}.prepare(step.Use, step.In)
	return len(report.Problems) == 0 && checked.plan != nil && checked.plan.NoOutsideEffect
}

func pureBoxFills(node Node, supplied Values, port Port) Values {
	// A node received through a workflow input retains an unknown effect.
	if node.Workflow != nil || !node.NoOutsideEffect {
		return nil
	}
	open := Ports{}
	for name, input := range node.Inputs {
		if _, filled := supplied[name]; !filled && input.required() {
			open[name] = input
		}
	}
	_, fill, _ := partitionInputs(open.substitute(nil), port)
	fills := Values{}
	for _, name := range fill {
		if t := open[name].Type; typeHasNode(t) {
			fills[name] = pureValue(t.substitute(nil))
		}
	}
	return fills
}

func pureValue(t Type) any {
	switch t.Name {
	case "node":
		return &Step{contract: &t, plan: &plan{Node: Node{NoOutsideEffect: true}}}
	case "list":
		return []any{pureValue(*t.Item)}
	case "object":
		if t.Fields != nil {
			fields := Values{}
			for name, field := range t.Fields {
				fields[name] = pureValue(field)
			}
			return fields
		}
	}
	return t
}

func (slot fitTarget) fitBox(node *plan, c *FitCandidate) bool {
	box := &Step{Use: Definition{Name: c.Name}, plan: node, In: Values{}}
	output := typeOf(box).Fields["output"]
	port := slot.port
	if len(node.Outputs) == 0 {
		c.Status, c.Reason = "incompatible", "a boxed node must have at least one output"
	} else if _, err := match(output, port.Type.Fields["output"], nil); err != nil {
		c.Status, c.Reason = "incompatible", err.Error()
	} else if port.NoOutsideEffect && !node.NoOutsideEffect {
		c.Status, c.Reason = "incompatible", "requires a node with no outside effect"
	} else {
		caller, fill, trial, _ := box.splitInputs(port)
		unknown, err := matchPort(trial, port, nil)
		if err != nil {
			c.Status, c.Reason = "incompatible", err.Error()
			return false
		}
		if slot.check != nil {
			if problems := slot.check(trial); len(problems) != 0 {
				c.Status, c.Reason = "incompatible", problems[0].Message
				return false
			}
		}
		c.CallerInputs, c.FillInputs = caller, fill
		if len(fill) != 0 {
			c.Status = "needs_fill"
		} else if slot.forwarded {
			c.Status, c.Reason = "unchecked", "forwarded tool constraints are checked when run"
		} else if unknown || output.Name == "any" {
			c.Status, c.Reason = "unchecked", "the node signature is partly unstated"
		}
	}
	return output.Name == "any"
}

func (slot fitTarget) fitWire(node *plan, c *FitCandidate) bool {
	c.Status, c.Reason = "incompatible", "no matching output"
	best := 8 // Four port preferences, each checked or unchecked.
	fallback := false
	try := func(name string, from Type, to Port, wrap bool, priority int) {
		if wrap {
			if to.Type.Item == nil {
				return
			}
			to.Type = *to.Type.Item
			priority++
		}
		unknown, err := matchPort(from, to, nil)
		if err != nil || to.NoOutsideEffect && outsideEffect(from, to.Type) != "" {
			return
		}
		reliesOnAny := from.Name == "any" || slot.source && to.Type.Name == "any"
		unknown = unknown || from.unchecked() || reliesOnAny
		// For source queries prefer required ports even when the
		// match is unchecked. For targets prefer a checked output.
		if slot.source {
			priority *= 2
			if unknown {
				priority++
			}
		} else if unknown {
			priority += 2
		}
		if priority >= best {
			return
		}
		best = priority
		c.Port, c.WrapList = name, wrap
		c.Status, c.Reason = "ready", ""
		fallback = reliesOnAny
		if unknown {
			c.Status, c.Reason = "unchecked", "the connection type is partly unstated"
		}
	}
	if slot.source {
		c.Reason = "no matching input"
		for _, name := range keys(node.Inputs) {
			input := node.Inputs[name]
			priority := 0
			if !input.required() {
				priority = 2
			}
			try(name, slot.port.Type, input, false, priority)
			try(name, slot.port.Type, input, true, priority)
		}
	} else {
		items, isList := slot.value.([]any)
		empty := slot.value == nil || isList && len(items) == 0
		var visit func(string, Type)
		visit = func(name string, t Type) {
			try(name, t, slot.port, false, 0)
			if empty {
				try(name, t, slot.port, true, 0)
			}
			if t.Name == "object" {
				for _, field := range keys(t.Fields) {
					visit(name+"."+field, t.Fields[field])
				}
			}
		}
		for _, name := range keys(node.Outputs) {
			visit(name, node.Outputs[name].Type)
		}
	}
	return fallback
}
