package inode

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"go.yaml.in/yaml/v3"
)

func version(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func (p *Project) Save(name, basedOn string, value json.RawMessage) (Node, error) {
	name = strings.TrimSuffix(name, ".flow")
	if name == "" || !filepath.IsLocal(name) || filepath.Base(name) != name {
		return Node{}, fmt.Errorf("choose a workflow name without path separators")
	}
	if existing, exists := p.nodes[name]; exists {
		if existing.problem != nil && existing.Version == "" {
			return Node{}, existing.problem
		}
		if existing.Version == "" || basedOn == "" {
			return Node{}, kindError{"exists", fmt.Errorf("node %q already exists; choose another name", name)}
		}
	} else if !portName(name) || strings.ContainsFunc(name, unicode.IsSpace) {
		return Node{}, fmt.Errorf("choose a workflow name without dots, equals signs, whitespace or path separators")
	}
	var flow Workflow
	if err := decode(value, &flow); err != nil {
		return Node{}, err
	}
	var problems Problems
	for _, input := range keys(flow.Inputs) {
		if flow.Inputs[input].Optional {
			problems = append(problems, Problem{Step: name, Input: input, Message: "workflow inputs need a value or a default; remove optional"})
		}
	}
	if len(problems) > 0 {
		return Node{}, problems
	}
	data, err := yaml.Marshal(flow)
	if err != nil {
		return Node{}, err
	}
	path := filepath.Join(p.dir, name+".flow")
	old, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return Node{}, err
	}
	current := ""
	if err == nil {
		current = version(old)
	}
	if current != basedOn {
		if basedOn == "" {
			return Node{}, kindError{"exists", fmt.Errorf("node %q already exists; choose another name", name)}
		}
		return Node{}, kindError{"conflict", fmt.Errorf("workflow %q changed on disk; open it again before saving", name)}
	}
	if err := writeFile(path, data, 0644, false); err != nil {
		return Node{}, err
	}
	if err := p.load(); err != nil {
		return Node{}, err
	}
	return p.Describe(name)
}

func definitionVersion(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("%q is not a regular file", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return version(data), nil
}

// An editor outside the backend can replace a file during planning or
// reference checks. Recheck after that work, just before unlink or rename.
func (b *backend) recheckDefinition(path, basedOn string, conflict error) error {
	if b.beforeDefinitionChange != nil {
		b.beforeDefinitionChange()
	}
	if current, err := definitionVersion(path); err != nil || current != basedOn {
		return conflict
	}
	return nil
}

// Saved definitions have raw box values. Checked steps also carry the exact
// plans of named callees, which may have changed on disk since admission.
func (p *Project) workflowRefs(root Step) (map[string]bool, error) {
	refs := map[string]bool{}
	var visit func(Step) error
	boxes := func(value any, want Type) error {
		if step, ok := value.(*Step); ok {
			return visit(*step)
		}
		if value == nil || !typeHasNode(want) {
			return nil
		}
		_, err := walk(value, want, nil, func(value any, want Type, _ valuePath) (any, error) {
			if want.Name == "node" {
				box, err := nodeValue(value)
				if err != nil {
					return nil, err
				}
				if step, ok := box.(*Step); ok {
					return nil, visit(*step)
				}
			}
			return value, nil
		})
		return err
	}
	visit = func(step Step) error {
		name := strings.TrimSuffix(step.Use.Name, ".flow")
		if name != "" {
			refs[name] = true
		}
		flow := step.Use.Workflow
		var ports Ports
		switch {
		case step.plan != nil:
			flow, ports = step.plan.Workflow, step.plan.Inputs
		case flow != nil:
			ports = flow.Inputs
		case len(step.In) > 0:
			callee := p.lookup(name)
			if callee.problem != nil {
				return callee.problem
			}
			if callee.Name == "" {
				return fmt.Errorf("unknown node %q", name)
			}
			ports = callee.Inputs
		}
		for key, value := range step.In {
			port, ok := ports[key]
			if !ok {
				return fmt.Errorf("unknown input %q on %q", key, name)
			}
			if err := boxes(value, port.Type); err != nil {
				return err
			}
		}
		if flow != nil || step.plan != nil {
			for key, port := range ports {
				if _, filled := step.In[key]; filled && step.plan != nil {
					continue
				}
				if err := boxes(port.Default, port.Type); err != nil {
					return err
				}
			}
		}
		if flow != nil {
			for _, child := range flow.Steps {
				if err := visit(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return refs, visit(root)
}

func (b *backend) removeWorkflow(p *Project, filename, basedOn string) error {
	// Strip exactly one extension when given a filename, even for x.flow.flow.
	name := strings.TrimSuffix(filename, ".flow")
	if !isSingleName(name) {
		return fmt.Errorf("choose a workflow name without path separators")
	}
	path := filepath.Join(p.dir, name+".flow")
	current, err := definitionVersion(path)
	if os.IsNotExist(err) && basedOn == "" {
		return kindError{"not_found", fmt.Errorf("workflow %q not found", name)}
	}
	conflict := kindError{"conflict", fmt.Errorf("workflow %q changed on disk; open it again before removing", name)}
	if os.IsNotExist(err) || err == nil && (basedOn == "" || current != basedOn) {
		return conflict
	}
	if err != nil {
		return err
	}
	if p.nodes[name].Version == "" {
		return fmt.Errorf("%q must be a unique root workflow", name)
	}
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, other := range keys(p.nodes) {
		if other == name {
			continue
		}
		node := p.nodes[other]
		if node.problem != nil {
			return fmt.Errorf("cannot verify references in %q: %w", other, node.problem)
		}
		flow := node.Workflow
		if flow == nil {
			flow = &Workflow{Inputs: node.Inputs}
		}
		refs, err := p.workflowRefs(Step{Use: Definition{Workflow: flow}})
		if err != nil {
			return fmt.Errorf("cannot verify references in %q: %w", other, err)
		}
		if refs[name] {
			return fmt.Errorf("workflow %q is used by %q; remove that reference first", name, other)
		}
	}
	rows, err := p.triggerDefinitions()
	if err != nil {
		return err
	}
	for _, row := range rows {
		if row.Workflow == nil || row.Error != "" {
			return fmt.Errorf("cannot verify references in trigger %q: %s", row.Name, row.Error)
		}
		refs, err := p.workflowRefs(Step{Use: Definition{Workflow: row.Workflow}})
		if err != nil {
			return fmt.Errorf("cannot verify references in trigger %q: %w", row.Name, err)
		}
		if refs[name] {
			return fmt.Errorf("workflow %q is used by trigger %q; remove or edit that trigger first", name, row.Name)
		}
	}
	for trigger, entry := range s.active {
		if entry.workflows[name] {
			return fmt.Errorf("workflow %q is used by trigger %q; turn it off first", name, trigger)
		}
	}
	if err := b.checkRunReferences(p, name); err != nil {
		return err
	}
	if err := b.recheckDefinition(path, basedOn, conflict); err != nil {
		return err
	}
	if err := removeFile(path); err != nil {
		return err
	}
	return p.load()
}
