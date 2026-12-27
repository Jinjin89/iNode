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
		if existing.problem != nil {
			return Node{}, existing.problem
		}
		if existing.Workflow == nil || existing.Version == "" || basedOn == "" {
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
