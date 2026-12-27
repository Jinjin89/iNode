package inode

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Record struct {
	ID       string             `json:"id,omitempty"`
	Node     string             `json:"node"`
	Step     string             `json:"step,omitempty"`
	Unsaved  bool               `json:"unsaved,omitempty"`
	State    string             `json:"state"`
	Trigger  string             `json:"trigger,omitempty"`
	Source   *RunSource         `json:"source,omitempty"`
	Created  time.Time          `json:"created,omitzero"`
	Started  time.Time          `json:"started,omitzero"`
	Finished time.Time          `json:"finished,omitzero"`
	Inputs   Values             `json:"inputs"`
	Outputs  Values             `json:"outputs"`
	Error    string             `json:"error,omitempty"`
	Steps    map[string]*Record `json:"steps,omitempty"`
	Workflow *Workflow          `json:"workflow,omitempty"`
}

func (r *Record) inProgress() bool {
	return r.State == "running" || r.State == "waiting"
}

func (r Record) pending() bool {
	return r.Trigger != "" && r.State == "waiting" && r.Started.IsZero()
}

func newRun(use Definition, inputs Values, name string) *Record {
	if use.Workflow == nil {
		name = strings.TrimSuffix(use.Name, ".flow")
	} else if name == "" {
		name = "Unsaved workflow"
	}
	return &Record{ID: rand.Text(), Node: name, Unsaved: use.Workflow != nil, Workflow: use.Workflow,
		State: "waiting", Created: time.Now().UTC(), Inputs: inputs}
}

func (r *Record) fail(err error) {
	r.State, r.Error = "failed", err.Error()
	if err == context.Canceled || err == context.DeadlineExceeded {
		r.State, r.Error = "interrupted", "run interrupted; outcome unknown: "+err.Error()
	}
}

func newRecord(p *plan) *Record {
	r := &Record{Node: p.Name, Workflow: p.Workflow, State: "waiting", Steps: map[string]*Record{}}
	if p.Workflow != nil {
		for id, child := range p.Workflow.Steps {
			r.Steps[id] = newRecord(child.plan)
		}
	}
	return r
}

type Call func(context.Context, *Step, any) (any, error)

type runFailure struct {
	step string
	err  error
}

func (f *runFailure) Error() string { return fmt.Sprintf("step %q: %s", f.step, f.err) }
func (f *runFailure) Unwrap() error { return f.err }

type execution struct {
	mu      sync.Mutex
	project *Project
	root    *Record
	step    Step
}

func (e *execution) update(record *Record, err error, durable bool, change func()) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	change()
	if err != nil {
		record.fail(err)
	}
	frame, saveErr := e.project.saveFrame(e.root, durable)
	if saveErr != nil {
		if !fileReplaced(saveErr) {
			record.fail(saveErr)
			// The initial save can fail before a run file has ever existed.
			if record == e.root && record.Started.IsZero() {
				if info, statErr := os.Stat(e.project.runFile(record.ID)); statErr != nil || !info.Mode().IsRegular() {
					return saveErr
				}
			}
			// Followers still need a terminal failure if the last write failed.
			frame, _ = json.MarshalIndent(e.root, "", "  ")
		}
		err = saveErr
	}
	if e.project.publish != nil {
		e.project.publish(runSummary(e.root), frame)
	}
	return err
}

func (p *Project) Start(ctx context.Context, name string, inputs Values) (*Record, error) {
	e, err := p.begin(newRun(Definition{Name: name}, inputs, ""))
	if e == nil {
		return nil, err
	}
	if err == nil {
		err = e.run(ctx)
	}
	return e.root, err
}

func (p *Project) begin(queued *Record) (*execution, error) {
	use := Definition{Name: queued.Node}
	if queued.Unsaved || queued.Workflow != nil {
		use = Definition{Workflow: queued.Workflow}
	}
	data, err := normalise(queued.Inputs)
	if err != nil {
		return nil, fmt.Errorf("inputs: use JSON-compatible values: %w", err)
	}
	inputs, _ := data.(Values)
	step, bound, report := p.prepareWith(use, inputs, true)
	report.Problems = append(report.Problems, missing(bound.Open, "", "")...)
	if len(report.Problems) > 0 {
		if queued.Step != "" && !queued.Unsaved && queued.Node != "" {
			for i := range report.Problems {
				if rest, ok := strings.CutPrefix(report.Problems[i].Step, "(inline)/"); ok {
					report.Problems[i].Step = queued.Node + "/" + rest
				}
			}
		}
		return nil, Problems(report.Problems)
	}
	*step, err = p.acceptInputs(*step, bound.Values)
	if err != nil {
		if queued.Step != "" && !queued.Unsaved && queued.Node != "" {
			err = scopeProblems(err, func(problem *Problem) {
				if problem.Step != "" {
					problem.Step = queued.Node + "/" + problem.Step
				}
			})
		}
		return nil, err
	}
	record := newRecord(step.plan)
	record.ID, record.Node, record.Step, record.Unsaved = queued.ID, queued.Node, queued.Step, queued.Unsaved
	record.Created, record.Trigger = queued.Created, queued.Trigger
	record.Source = queued.Source
	e := &execution{project: p, root: record, step: *step}
	err = e.update(record, nil, false, func() { record.Inputs = step.In })
	return e, err
}

func (e *execution) run(ctx context.Context) error {
	return e.execute(ctx, e.step, e.root, e.step.plan.Name)
}

func (e *execution) start(node Step, record *Record) error {
	if !record.Started.IsZero() {
		return nil
	}
	return e.update(record, nil, record == e.root && record.pending(), func() {
		record.State, record.Started, record.Inputs = "running", time.Now().UTC(), node.In
	})
}

func (e *execution) execute(ctx context.Context, node Step, record *Record, location string) error {
	data, inputErr := e.project.files(node.In, typeOf(node.plan.Inputs.tree()), takeFiles)
	if inputErr == nil {
		node.In, _ = data.(Values)
	}
	plan, inputs := node.plan, node.In
	err := e.start(node, record)
	if err == nil {
		err = inputErr
	}
	var outputs Values
	scrub := func(value any) any { return value }
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		if plan.Workflow != nil {
			outputs, err = e.workflow(ctx, plan, record, inputs, location)
		} else {
			var supplied Values
			supplied, scrub, err = e.project.secretInputs(inputs, e.project.nodes[plan.Name].Inputs)
			if err == nil {
				outputs, err = plan.run(ctx, supplied, func(ctx context.Context, node *Step, value any) (any, error) {
					return e.call(ctx, record, node, location, value)
				})
			}
		}
	}
	if outputs != nil {
		data, dataErr := normalise(outputs)
		outputs, _ = scrub(data).(Values)
		if dataErr != nil {
			err = fmt.Errorf("node %q must return JSON-compatible outputs: %w", plan.Name, dataErr)
		}
	}
	if err == nil {
		data, fileErr := e.project.files(outputs, typeOf(plan.Outputs.tree()), returnedFiles)
		outputs, _ = data.(Values)
		err = fileErr
	}
	if err == nil {
		bound := bind(plan.Outputs, outputs, location, "outputs.", nil)
		outputs = bound.Values
		problems := append(bound.Problems, missing(bound.Open, location, "outputs.")...)
		if len(problems) > 0 {
			err = problems
		}
		if err == nil && node.contract != nil {
			wantOut := node.contract.Fields["output"]
			if len(plan.Outputs) == 1 {
				port := keys(plan.Outputs)[0]
				bound = bind(Ports{port: {Type: wantOut}}, outputs, location, "outputs.", nil)
				outputs = bound.Values
				if len(bound.Problems) > 0 {
					err = bound.Problems
				}
			} else if _, matchErr := match(outputs, wantOut, nil); matchErr != nil {
				err = Problem{location, "outputs", matchErr.Error()}
			}
		}
	}
	if err != nil {
		if message := scrub(err.Error()).(string); message != err.Error() {
			err = errors.New(message)
		}
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil {
		outputs = nil
	}
	err = e.update(record, err, false, func() {
		record.State, record.Finished, record.Outputs = "done", time.Now().UTC(), outputs
	})
	var failed *runFailure
	if err != nil && !errors.As(err, &failed) {
		err = &runFailure{location, err}
	}
	return err
}

func (e *execution) call(ctx context.Context, parent *Record, node *Step, location string, value any) (any, error) {
	inputs := Values{}
	for name, val := range node.In {
		inputs[name] = val
	}
	openPorts := Ports{}
	for name, port := range node.plan.Inputs {
		if _, filled := inputs[name]; !filled && port.required() {
			openPorts[name] = port
		}
	}
	openNames := keys(openPorts)
	child := newRecord(node.plan)
	var id string
	if err := e.update(parent, nil, false, func() { id = strconv.Itoa(len(parent.Steps) + 1); parent.Steps[id] = child }); err != nil {
		return nil, err
	}
	where := location + "/" + id
	openContract, hasOpen := node.contract.Fields["open input"]
	switch len(openNames) {
	case 0:
		if hasOpen {
			err := Problem{where, "", fmt.Sprintf("node %q takes no open inputs; call it without an input", node.plan.Name)}
			return nil, e.update(child, &runFailure{where, err}, false, func() { child.Inputs = inputs })
		}
	case 1:
		open := openNames[0]
		inputs[open] = value
		if hasOpen {
			bound := bind(Ports{open: {Type: openContract}}, Values{open: value}, where, "", nil)
			if len(bound.Problems) > 0 {
				return nil, e.update(child, &runFailure{where, bound.Problems}, false, func() { child.Inputs = inputs })
			}
			inputs[open] = bound.Values[open]
		}
	default:
		if hasOpen {
			if _, err := match(value, openContract, nil); err != nil {
				return nil, e.update(child, &runFailure{where, Problem{where, "", err.Error()}}, false, func() { child.Inputs = inputs })
			}
		}
		packed, ok := value.(Values)
		if !ok {
			err := Problem{where, "", fmt.Sprintf("needs %s, got %s; supply an object with each open input", typeOf(openPorts.tree()), typeOf(value))}
			return nil, e.update(child, &runFailure{where, err}, false, func() { child.Inputs = inputs })
		}
		var extra Problems
		for _, name := range keys(packed) {
			if _, exists := openPorts[name]; !exists {
				extra = append(extra, Problem{where, name, fmt.Sprintf("unknown port; remove it or choose one of %v", openNames)})
			} else {
				inputs[name] = packed[name]
			}
		}
		if len(extra) > 0 {
			return nil, e.update(child, &runFailure{where, extra}, false, func() { child.Inputs = inputs })
		}
	}
	bound := bind(node.plan.Inputs, inputs, where, "", nil)
	if problems := append(bound.Problems, missing(bound.Open, where, "")...); len(problems) > 0 {
		return nil, e.update(child, &runFailure{where, problems}, false, func() { child.Inputs = inputs })
	}
	call := *node
	call.In = bound.Values
	if err := e.execute(ctx, call, child, where); err != nil {
		return nil, err
	}
	if len(node.plan.Outputs) == 1 {
		return child.Outputs[keys(node.plan.Outputs)[0]], nil
	}
	return child.Outputs, nil
}

func (e *execution) workflow(ctx context.Context, plan *plan, record *Record, inputs Values, location string) (Values, error) {
	type completion struct {
		step string
		err  error
	}
	finished := make(chan completion, len(plan.Workflow.Steps))
	waiting := maps.Clone(plan.Workflow.Steps)
	values := Values{"inputs": inputs}
	running := 0
	var failure error
	for {
		if ctx.Err() != nil {
			failure = ctx.Err()
		}
		for _, id := range keys(waiting) {
			if failure != nil {
				break
			}
			ready := true
			for dependency := range plan.deps[id] {
				_, done := values[dependency]
				ready = ready && done
			}
			if !ready {
				continue
			}
			arguments, err := plan.Workflow.Steps[id].arguments(values, location+"/"+id)
			if err != nil {
				failure = e.update(record.Steps[id], &runFailure{location + "/" + id, err}, false, func() { record.Steps[id].Inputs = arguments })
				break
			}
			delete(waiting, id)
			running++
			go func() {
				step := plan.Workflow.Steps[id]
				step.In = arguments
				finished <- completion{id, e.execute(ctx, step, record.Steps[id], location+"/"+id)}
			}()
		}
		if running == 0 {
			break
		}
		result := <-finished
		running--
		if result.err != nil && failure == nil {
			failure = result.err
		}
		if result.err == nil {
			values[result.step] = record.Steps[result.step].Outputs
		}
	}
	if failure != nil {
		return nil, failure
	}
	outputs, _, err := resolve(plan.Workflow.Outputs, anyType, valuePath{"outputs"}, values)
	result, _ := outputs.(map[string]any)
	return result, err
}

func (node Step) arguments(tree Values, location string) (Values, error) {
	resolved, _, err := resolve(node.In, typeOf(node.plan.Inputs.tree()), nil, tree)
	if err != nil {
		return nil, err
	}
	arguments, _ := resolved.(Values)
	bound := bind(node.plan.Inputs, arguments, location, "", nil)
	problems := append(bound.Problems, missing(bound.Open, location, "")...)
	if len(problems) > 0 {
		return bound.Values, problems
	}
	return bound.Values, nil
}

func (p *Project) save(record *Record, durable bool) error {
	_, err := p.saveFrame(record, durable)
	return err
}

func (p *Project) saveFrame(record *Record, durable bool) (json.RawMessage, error) {
	dir := filepath.Join(p.dir, ".inode", "runs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return nil, err
	}
	return data, writeFile(p.runFile(record.ID), data, 0600, durable)
}

func (p *Project) runFile(id string) string {
	return filepath.Join(p.dir, ".inode", "runs", id+".json")
}

func checkRunID(id string) error {
	if id == "" || !filepath.IsLocal(id) || filepath.Base(id) != id {
		return fmt.Errorf("invalid run id %q; choose an id from inode runs", id)
	}
	return nil
}

func missingRun(id string) error {
	return kindError{"not_found", fmt.Errorf("run %q not found: %w", id, os.ErrNotExist)}
}

func (p *Project) ShowRun(id string) (*Record, error) {
	if err := checkRunID(id); err != nil {
		return nil, err
	}
	path := p.runFile(id)
	info, err := os.Stat(path)
	var data []byte
	if err == nil {
		if !info.Mode().IsRegular() {
			return nil, kindError{"corrupt", fmt.Errorf("run file %q is not a regular file", id)}
		}
		data, err = os.ReadFile(path)
	}
	if os.IsNotExist(err) {
		return nil, missingRun(id)
	}
	if err != nil {
		return nil, err
	}
	var record Record
	if err := json.Unmarshal(data, &record); err != nil {
		return nil, kindError{"corrupt", err}
	}
	if record.ID != id {
		return nil, kindError{"corrupt", fmt.Errorf("run file %q contains mismatched id %q", id, record.ID)}
	}
	if err := record.validateRecord(id, nil); err != nil {
		return nil, kindError{"corrupt", err}
	}
	return &record, nil
}

func (r *Record) validateRecord(id string, path valuePath) error {
	for _, stamp := range []time.Time{r.Created, r.Started, r.Finished} {
		if !stamp.IsZero() {
			if _, err := stamp.MarshalJSON(); err != nil {
				return fmt.Errorf("run file %q has an invalid timestamp at %q: %w", id, cmp.Or(path.String(), "root"), err)
			}
		}
	}
	switch r.State {
	case "waiting", "running":
		if !r.Finished.IsZero() {
			return fmt.Errorf("run file %q has a finish time for %s record %q", id, r.State, cmp.Or(path.String(), "root"))
		}
	case "done", "failed", "interrupted":
	default:
		return fmt.Errorf("run file %q contains invalid state %q at %q", id, r.State, cmp.Or(path.String(), "root"))
	}
	for name, child := range r.Steps {
		next := append(path, name)
		if child == nil {
			return fmt.Errorf("run file %q contains null step %q", id, next.String())
		}
		if err := child.validateRecord(id, next); err != nil {
			return err
		}
	}
	return nil
}

func (p *Project) Runs() ([]Record, error) {
	entries, err := os.ReadDir(filepath.Join(p.dir, ".inode", "runs"))
	if os.IsNotExist(err) {
		return []Record{}, nil
	}
	if err != nil {
		return nil, err
	}
	runs := make([]Record, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		if checkRunID(id) != nil {
			continue
		}
		run, err := p.ShowRun(id)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			run = &Record{ID: id, State: "corrupt", Error: err.Error()}
			if info, statErr := entry.Info(); statErr == nil {
				run.Created = info.ModTime().UTC()
			}
		}
		runs = append(runs, *run)
	}
	sortRuns(runs)
	return runs, nil
}

func sortRuns(runs []Record) {
	slices.SortFunc(runs, func(a, b Record) int {
		order := cmp.Or(b.Created, b.Started).Compare(cmp.Or(a.Created, a.Started))
		return cmp.Or(order, strings.Compare(a.ID, b.ID))
	})
}

func runSummary(r *Record) Record {
	summary := *r
	summary.Inputs, summary.Outputs, summary.Steps, summary.Workflow = nil, nil, nil, nil
	if r.Source != nil {
		source := *r.Source
		source.Inputs = maps.Clone(source.Inputs)
		for key, path := range source.Inputs {
			source.Inputs[key] = slices.Clone(path)
		}
		summary.Source = &source
	}
	return summary
}
