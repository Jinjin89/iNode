package inode

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

type ExtractResult struct {
	Workflow Workflow `json:"workflow"`
	Name     string   `json:"name"`
	Inner    Workflow `json:"inner"`
}

func (p *Project) resolveWorkflow(use Definition) (Definition, *Workflow, error) {
	use.Name = strings.TrimSuffix(use.Name, ".flow")
	if use.Workflow != nil {
		return use, use.Workflow, nil
	}
	node := p.lookup(use.Name)
	if node.problem != nil {
		return use, nil, node.problem
	}
	if node.Workflow == nil {
		return use, nil, fmt.Errorf("%q is not a workflow; choose a workflow", use.Name)
	}
	return use, node.Workflow, nil
}

func (p *Project) RunPart(use Definition, selected string) (*Workflow, error) {
	use, original, err := p.resolveWorkflow(use)
	if err != nil {
		return nil, err
	}
	if _, exists := original.Steps[selected]; !exists {
		return nil, fmt.Errorf("unknown step %q; choose a top-level step", selected)
	}
	_, _, report := p.prepare(use, nil)
	deps := map[string]map[string]bool{}
	for id, step := range original.Steps {
		deps[id] = map[string]bool{}
		for _, dep := range step.After {
			deps[id][dep] = true
		}
	}
	for _, ref := range report.References {
		if len(ref.Path) >= 2 && ref.Path[0] == "steps" && len(ref.From) >= 1 && ref.From[0] != "inputs" {
			if deps[ref.Path[1]] != nil {
				deps[ref.Path[1]][ref.From[0]] = true
			}
		}
	}
	kept := map[string]bool{selected: true}
	for changed := true; changed; {
		changed = false
		for _, id := range keys(kept) {
			for dep := range deps[id] {
				if _, exists := original.Steps[dep]; exists && !kept[dep] {
					kept[dep], changed = true, true
				}
			}
		}
	}
	inputs := Ports{}
	for _, ref := range report.References {
		if len(ref.Path) >= 2 && ref.Path[0] == "steps" && kept[ref.Path[1]] && len(ref.From) >= 2 && ref.From[0] == "inputs" {
			if port, exists := original.Inputs[ref.From[1]]; exists {
				inputs[ref.From[1]] = port
			}
		}
	}
	steps := map[string]Step{}
	for _, id := range keys(kept) {
		steps[id] = original.Steps[id]
	}
	part := &Workflow{Doc: original.Doc, Inputs: inputs, Steps: steps, Outputs: Values{}}
	if view, ok := original.View.(map[string]any); ok {
		partView := Values{}
		keptCards := map[string]bool{}
		unclaimed := maps.Clone(original.Inputs)
		cards, _ := view["cards"].(Values)
		specs, _ := cards["inputs"].([]any)
		var retained []any
		for _, raw := range specs {
			spec, _ := raw.(Values)
			id, ok := spec["id"].(string)
			if _, seen := keptCards[id]; !ok || seen {
				continue
			}
			keptCards[id] = false
			ports, _ := spec["ports"].([]any)
			names := []any{}
			for _, rawName := range ports {
				name, ok := rawName.(string)
				if _, exists := unclaimed[name]; !ok || !exists {
					continue
				}
				delete(unclaimed, name)
				if _, exists := inputs[name]; exists {
					names = append(names, name)
				}
			}
			if id != "" {
				if len(names) == 0 {
					continue
				}
				keptCards[id] = true
			}
			card := maps.Clone(spec)
			card["ports"] = names
			retained = append(retained, card)
		}
		if len(retained) > 0 {
			partView["cards"] = Values{"inputs": retained}
		}
		if positions, ok := view["positions"].(map[string]any); ok {
			keptPos := Values{}
			for key, val := range positions {
				pos, valid := validPos(val)
				if !valid {
					continue
				}
				if id, _, isStep := parseStepHandle(key); isStep && kept[id] || parseInputsHandle(key) || keptCards[parseInputCardHandle(key)] {
					keptPos[key] = pos
				}
			}
			if len(keptPos) > 0 {
				partView["positions"] = keptPos
			}
		}
		if len(partView) > 0 {
			part.View = partView
		}
	}
	checked, _, partReport := p.prepare(Definition{Workflow: part}, nil)
	if len(partReport.Problems) > 0 {
		if use.Name != "" {
			for i := range partReport.Problems {
				if partReport.Problems[i].Step == "(inline)" {
					partReport.Problems[i].Step = use.Name
				} else if rest, ok := strings.CutPrefix(partReport.Problems[i].Step, "(inline)/"); ok {
					partReport.Problems[i].Step = use.Name + "/" + rest
				}
			}
		}
		return nil, Problems(partReport.Problems)
	}
	if sel := checked.plan.Workflow.Steps[selected].plan; sel != nil {
		for _, out := range keys(sel.Outputs) {
			part.Outputs[out] = "=" + selected + "." + out
		}
	}
	return part, nil
}

func (p *Project) Extract(use Definition, selected, extraInputs, extraOutputs []string) (ExtractResult, error) {
	use, original, err := p.resolveWorkflow(use)
	if err != nil {
		return ExtractResult{}, err
	}
	if len(selected) == 0 {
		return ExtractResult{}, fmt.Errorf("select at least one step to extract")
	}
	inSet := map[string]bool{}
	for _, id := range selected {
		if _, exists := original.Steps[id]; !exists {
			return ExtractResult{}, fmt.Errorf("unknown step %q; choose a top-level step", id)
		}
		inSet[id] = true
	}
	parsePort := func(spec string) (string, string, error) {
		parts := strings.Split(spec, ".")
		if len(parts) != 2 || !portName(parts[0]) || !portName(parts[1]) || !inSet[parts[0]] {
			return "", "", fmt.Errorf("invalid port %q; write step.port for a selected step", spec)
		}
		return parts[0], parts[1], nil
	}
	current, _, report := p.prepare(use, nil)
	if current.plan == nil || current.plan.Workflow == nil {
		return ExtractResult{}, Problems(report.Problems)
	}
	checkedSteps := current.plan.Workflow.Steps
	types := Values{"inputs": current.plan.Inputs.tree()}
	for id, step := range checkedSteps {
		if step.plan != nil {
			types[id] = step.plan.Outputs.tree()
		}
	}
	reserved := map[string]bool{}
	for id, step := range original.Steps {
		reserved[id] = true
		for _, dep := range step.After {
			reserved[dep] = true
		}
		collectRawStepNames(step.In, reserved)
	}
	collectRawStepNames(original.Outputs, reserved)
	name := uniqueName(func(s string) bool { return reserved[s] }, "group")
	inner := Workflow{Inputs: Ports{}, Steps: map[string]Step{}, Outputs: Values{}}
	outer := Workflow{
		Doc:     original.Doc,
		Inputs:  maps.Clone(original.Inputs),
		Steps:   map[string]Step{},
		Outputs: maps.Clone(original.Outputs),
	}
	for id, step := range original.Steps {
		step.In = maps.Clone(step.In)
		if inSet[id] {
			inner.Steps[id] = step
		} else {
			outer.Steps[id] = step
		}
	}
	outerStep := Step{In: Values{}}
	inputBySource := map[string]string{}
	exposedInputs := map[string]bool{}
	forwardedMissing := map[string]bool{}
	hasInput := func(s string) bool { _, ok := inner.Inputs[s]; return ok }
	hasOutput := func(s string) bool { _, ok := inner.Outputs[s]; return ok }
	refs := slices.Clone(report.References)
	slices.SortFunc(refs, func(a, b Reference) int {
		return strings.Compare(strings.Join(a.Path, "."), strings.Join(b.Path, "."))
	})
	for _, spec := range extraInputs {
		stepID, portID, err := parsePort(spec)
		if err != nil {
			return ExtractResult{}, err
		}
		if exposedInputs[spec] {
			continue
		}
		step := inner.Steps[stepID]
		plan := checkedSteps[stepID].plan
		raw, hasRaw := step.In[portID]
		var port Port
		hasPort := false
		if plan != nil {
			port, hasPort = plan.Inputs[portID]
		}
		if !hasRaw && !hasPort {
			return ExtractResult{}, fmt.Errorf("unknown input %q on step %q", portID, stepID)
		}
		if !hasRaw && hasPort && port.Optional && port.Default == nil {
			return ExtractResult{}, fmt.Errorf("%s is optional and unset; fill it first or omit it from inputs", spec)
		}
		for _, ref := range refs {
			if len(ref.Path) >= 4 && ref.Path[0] == "steps" && ref.Path[1] == stepID && ref.Path[3] == portID && len(ref.From) >= 1 && inSet[ref.From[0]] {
				return ExtractResult{}, fmt.Errorf("%s references inner step %q and cannot be exposed as an input", spec, ref.From[0])
			}
		}
		exposedInputs[spec] = true
		portType := anyType
		if hasPort {
			portType = port.Type
		} else if hasRaw {
			portType = typeOf(raw)
		}
		inName := uniqueName(hasInput, portID, stepID+"_"+portID)
		inPort := Port{Type: portType}
		if hasRaw {
			outerStep.In[inName] = raw
			if text, ok := raw.(string); ok {
				if parts := referenceParts(text); parts != nil {
					key := strings.Join(parts, ".")
					if inputBySource[key] == "" {
						inputBySource[key] = inName
					}
				}
			}
		} else if port.Default != nil {
			inPort.Default = port.Default
		} else if hasPort {
			forwardedMissing[inName] = true
		}
		inner.Inputs[inName] = inPort
		if step.In == nil {
			step.In = Values{}
		}
		step.In[portID] = "=inputs." + inName
		inner.Steps[stepID] = step
	}
	for _, ref := range refs {
		if len(ref.Path) < 4 || ref.Path[0] != "steps" || !inSet[ref.Path[1]] || len(ref.From) < 2 || inSet[ref.From[0]] {
			continue
		}
		if exposedInputs[ref.Path[1]+"."+ref.Path[3]] {
			continue
		}
		key := strings.Join(ref.From, ".")
		inName := inputBySource[key]
		if inName == "" {
			typ, _ := selectPath(types, ref.From)
			preferred := strings.Join(ref.From[1:], "_")
			fallback := strings.Join(ref.From, "_")
			inName = uniqueName(hasInput, preferred, fallback)
			inputBySource[key] = inName
			inner.Inputs[inName] = Port{Type: typeOf(typ)}
			outerStep.In[inName] = "=" + key
		}
		step := inner.Steps[ref.Path[1]]
		step.In = setPath(step.In, ref.Path[3:], "=inputs."+inName).(Values)
		inner.Steps[ref.Path[1]] = step
	}
	outputBySource := map[string]string{}
	exposeOutput := func(stepID, portID string) string {
		key := stepID + "." + portID
		if outName := outputBySource[key]; outName != "" {
			return outName
		}
		outName := uniqueName(hasOutput, portID, stepID+"_"+portID)
		outputBySource[key] = outName
		inner.Outputs[outName] = "=" + key
		return outName
	}
	crossingOutputs := 0
	for _, ref := range refs {
		if len(ref.From) < 2 || !inSet[ref.From[0]] {
			continue
		}
		toOutputs := len(ref.Path) >= 2 && ref.Path[0] == "outputs"
		toOuterStep := len(ref.Path) >= 4 && ref.Path[0] == "steps" && !inSet[ref.Path[1]]
		if !toOutputs && !toOuterStep {
			continue
		}
		crossingOutputs++
		outName := exposeOutput(ref.From[0], ref.From[1])
		replacement := "=" + name + "." + outName
		if len(ref.From) > 2 {
			replacement += "." + strings.Join(ref.From[2:], ".")
		}
		if toOutputs {
			outer.Outputs = setPath(outer.Outputs, ref.Path[1:], replacement).(Values)
		} else {
			step := outer.Steps[ref.Path[1]]
			step.In = setPath(step.In, ref.Path[3:], replacement).(Values)
			outer.Steps[ref.Path[1]] = step
		}
	}
	for _, spec := range extraOutputs {
		stepID, portID, err := parsePort(spec)
		if err != nil {
			return ExtractResult{}, err
		}
		if plan := checkedSteps[stepID].plan; plan != nil {
			if _, exists := plan.Outputs[portID]; !exists {
				return ExtractResult{}, fmt.Errorf("unknown output %q on step %q", portID, stepID)
			}
		}
		exposeOutput(stepID, portID)
	}
	if len(extraOutputs) == 0 && crossingOutputs == 0 {
		consumed := map[string]bool{}
		for _, ref := range refs {
			if len(ref.Path) >= 2 && ref.Path[0] == "steps" && inSet[ref.Path[1]] && len(ref.From) >= 1 && inSet[ref.From[0]] {
				consumed[ref.From[0]] = true
			}
		}
		for _, id := range keys(inSet) {
			for _, dep := range inner.Steps[id].After {
				if inSet[dep] {
					consumed[dep] = true
				}
			}
		}
		for _, id := range keys(inSet) {
			if consumed[id] {
				continue
			}
			if plan := checkedSteps[id].plan; plan != nil {
				for _, portID := range keys(plan.Outputs) {
					exposeOutput(id, portID)
				}
			}
		}
	}
	outerAfter := map[string]bool{}
	for _, id := range keys(inSet) {
		step := inner.Steps[id]
		var keptAfter []string
		for _, dep := range step.After {
			if inSet[dep] {
				keptAfter = append(keptAfter, dep)
			} else {
				outerAfter[dep] = true
			}
		}
		step.After = keptAfter
		inner.Steps[id] = step
	}
	if len(outerAfter) > 0 {
		outerStep.After = keys(outerAfter)
	}
	for _, id := range keys(outer.Steps) {
		step := outer.Steps[id]
		if len(step.After) == 0 {
			continue
		}
		replaced := map[string]bool{}
		for _, dep := range step.After {
			if inSet[dep] {
				replaced[name] = true
			} else {
				replaced[dep] = true
			}
		}
		step.After = keys(replaced)
		outer.Steps[id] = step
	}
	if len(outerStep.In) == 0 {
		outerStep.In = nil
	}
	outerDeps := map[string]map[string]bool{name: {}}
	for _, dep := range outerStep.After {
		outerDeps[name][dep] = true
	}
	for id, step := range outer.Steps {
		outerDeps[id] = map[string]bool{}
		for _, dep := range step.After {
			outerDeps[id][dep] = true
		}
	}
	for _, ref := range refs {
		if len(ref.From) < 1 || ref.From[0] == "inputs" || len(ref.Path) < 4 || ref.Path[0] != "steps" {
			continue
		}
		if inSet[ref.Path[1]] && !inSet[ref.From[0]] {
			outerDeps[name][ref.From[0]] = true
		} else if !inSet[ref.Path[1]] && inSet[ref.From[0]] {
			outerDeps[ref.Path[1]][name] = true
		} else if !inSet[ref.Path[1]] && !inSet[ref.From[0]] {
			outerDeps[ref.Path[1]][ref.From[0]] = true
		}
	}
	if hasCycleFrom(outerDeps, name) {
		return ExtractResult{}, fmt.Errorf("extracting these steps would create a cycle through step %q", name)
	}
	if len(inner.Inputs) == 0 {
		inner.Inputs = nil
	}
	if len(inner.Outputs) == 0 {
		inner.Outputs = nil
	}
	splitView(original.View, inSet, name, &inner, &outer)
	outerStep.Use = Definition{Workflow: &inner}
	outer.Steps[name] = outerStep

	innerReport := p.Check(Definition{Workflow: &inner})
	if len(innerReport.Problems) > 0 {
		return ExtractResult{}, Problems(innerReport.Problems)
	}
	outerReport := p.Check(Definition{Workflow: &outer})
	var extractedRefs []Reference
	for _, ref := range outerReport.References {
		if len(ref.From) >= 1 && ref.From[0] == name {
			extractedRefs = append(extractedRefs, ref)
		}
	}
	affectedAfter := map[string]bool{}
	for id, step := range outer.Steps {
		if slices.Contains(step.After, name) {
			affectedAfter[id] = true
		}
	}
	var newProblems Problems
	for _, prob := range outerReport.Problems {
		rel := relStep(prob.Step, "(inline)")
		if rel == name {
			if _, filled := outerStep.In[prob.Input]; !filled && forwardedMissing[prob.Input] {
				continue
			}
			newProblems = append(newProblems, prob)
			continue
		}
		covered := false
		for _, ref := range extractedRefs {
			if prob.covers(ref) || (prob.Input != "" && strings.HasPrefix(ref.Step, prob.Step+"/"+prob.Input+".")) {
				covered = true
				break
			}
		}
		if covered {
			newProblems = append(newProblems, prob)
			continue
		}
		_, isOuterStep := outer.Steps[rel]
		if !isOuterStep && strings.HasPrefix(rel, name+"/") {
			continue
		}
		if rel != "" && (prob.Input == "" || prob.Input == "after" && affectedAfter[rel]) {
			newProblems = append(newProblems, prob)
		}
	}
	if len(newProblems) > 0 {
		return ExtractResult{}, newProblems
	}
	return ExtractResult{Workflow: outer, Name: name, Inner: inner}, nil
}

func relStep(step, root string) string {
	if step == root {
		return ""
	}
	return strings.TrimPrefix(step, root+"/")
}

func collectRawStepNames(value any, reserved map[string]bool) {
	switch v := value.(type) {
	case string:
		if parts := referenceParts(v); len(parts) >= 1 && parts[0] != "inputs" {
			reserved[parts[0]] = true
		}
	case []any:
		for _, item := range v {
			collectRawStepNames(item, reserved)
		}
	case map[string]any:
		for _, item := range v {
			collectRawStepNames(item, reserved)
		}
	}
}

func uniqueName(taken func(string) bool, candidates ...string) string {
	for _, candidate := range candidates {
		if portName(candidate) && candidate != "inputs" && !taken(candidate) {
			return candidate
		}
	}
	base := candidates[0]
	if !portName(base) || base == "inputs" {
		base = "value"
	}
	for i := 2; ; i++ {
		name := base + "_" + strconv.Itoa(i)
		if !taken(name) {
			return name
		}
	}
}

func hasCycleFrom(deps map[string]map[string]bool, start string) bool {
	visited := map[string]bool{}
	var visit func(string) bool
	visit = func(id string) bool {
		for dep := range deps[id] {
			if dep == start {
				return true
			}
			if !visited[dep] {
				visited[dep] = true
				if visit(dep) {
					return true
				}
			}
		}
		return false
	}
	return visit(start)
}

func encodeStepHandle(id string) string {
	data, _ := json.Marshal([]string{"steps", id})
	var b strings.Builder
	for _, c := range data {
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func parseStepHandle(key string) (string, bool, bool) {
	if id, isStep := strings.CutPrefix(key, "step:"); isStep {
		return id, false, true
	}
	parts := handleParts(key)
	if len(parts) == 2 && parts[0] == "steps" {
		return parts[1], true, true
	}
	return "", false, false
}

func handleParts(key string) []string {
	decoded, err := url.PathUnescape(key)
	var parts []string
	if err != nil || json.Unmarshal([]byte(decoded), &parts) != nil {
		return nil
	}
	return parts
}

func parseInputsHandle(key string) bool {
	parts := handleParts(key)
	return key == "inputs" || len(parts) == 1 && parts[0] == "inputs"
}

func parseInputCardHandle(key string) string {
	parts := handleParts(key)
	if len(parts) == 3 && parts[0] == "cards" && parts[1] == "inputs" {
		return parts[2]
	}
	return ""
}

func validPos(raw any) (Values, bool) {
	pos, ok := raw.(map[string]any)
	if !ok {
		return nil, false
	}
	x, xok := pos["x"].(float64)
	y, yok := pos["y"].(float64)
	if !xok || !yok {
		return nil, false
	}
	return Values{"x": x, "y": y}, true
}

func splitView(raw any, inSet map[string]bool, name string, inner, outer *Workflow) {
	view, ok := raw.(map[string]any)
	if !ok {
		return
	}
	outerView := maps.Clone(view)
	positions, ok := view["positions"].(map[string]any)
	if !ok {
		if len(outerView) > 0 {
			outer.View = outerView
		}
		return
	}
	innerPos, outerPos := Values{}, Values{}
	var minX, minY, sumX, sumY float64
	count := 0
	sawEncoded := false
	for key, val := range positions {
		pos, valid := validPos(val)
		if !valid {
			continue
		}
		if id, encoded, isStep := parseStepHandle(key); isStep && inSet[id] {
			sawEncoded = sawEncoded || encoded
			x, y := pos["x"].(float64), pos["y"].(float64)
			if count == 0 || x < minX {
				minX = x
			}
			if count == 0 || y < minY {
				minY = y
			}
			sumX += x
			sumY += y
			count++
			innerPos[key] = pos
		} else {
			outerPos[key] = pos
		}
	}
	if count > 0 {
		for _, val := range innerPos {
			pos := val.(Values)
			pos["x"] = pos["x"].(float64) - minX
			pos["y"] = pos["y"].(float64) - minY
		}
		inner.View = Values{"positions": innerPos}
		outerKey := "step:" + name
		if sawEncoded {
			outerKey = encodeStepHandle(name)
		}
		outerPos[outerKey] = Values{"x": sumX / float64(count), "y": sumY / float64(count)}
	}
	if len(outerPos) > 0 {
		outerView["positions"] = outerPos
	} else {
		delete(outerView, "positions")
	}
	if len(outerView) > 0 {
		outer.View = outerView
	}
}
