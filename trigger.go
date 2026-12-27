package inode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"go.yaml.in/yaml/v3"
)

type Trigger struct {
	Name        string    `json:"name"`
	Version     string    `json:"version,omitempty"`
	Workflow    *Workflow `json:"workflow,omitempty"`
	State       string    `json:"state"`
	Current     *Record   `json:"current,omitempty"`
	Waiting     int       `json:"waiting"`
	Last        *Record   `json:"last,omitempty"`
	LastFailure *Record   `json:"last_failure,omitempty"`
	Error       string    `json:"error,omitempty"`
}

type triggerService struct {
	backend *backend
	mu      sync.Mutex
	on      map[string]bool
	active  map[string]*triggerActivation
	last    time.Time
}

type triggerActivation struct {
	workflows map[string]bool
	cancel    context.CancelFunc
	error     string
}

func (p *Project) triggerFile(name string) (string, error) {
	if name == "" || !filepath.IsLocal(name) || filepath.Base(name) != name {
		return "", fmt.Errorf("choose a trigger name from inode trigger list")
	}
	return filepath.Join(p.dir, "triggers", name+".flow"), nil
}

func (p *Project) triggerDefinitions() ([]Trigger, error) {
	entries, err := os.ReadDir(filepath.Join(p.dir, "triggers"))
	if os.IsNotExist(err) {
		return []Trigger{}, nil
	}
	if err != nil {
		return nil, err
	}
	rows := []Trigger{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".flow") {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), ".flow")
		path, _ := p.triggerFile(name)
		row := Trigger{Name: name, State: "off", Workflow: &Workflow{}}
		data, err := os.ReadFile(path)
		if err == nil {
			row.Version = version(data)
			if err = decodeYAML(data, row.Workflow); err != nil {
				err = fmt.Errorf("%s: %w", path, err)
			}
		}
		if err != nil {
			row.Error, row.Workflow = err.Error(), nil
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func (p *Project) triggerPlan(name string, flow *Workflow) (*plan, Values, error) {
	if len(flow.Steps) != 2 || flow.Steps["event"].Use.Name == "" || flow.Steps["run"].Use == (Definition{}) {
		return nil, nil, Problem{Step: name, Input: "steps", Message: "use two steps named event and run"}
	}
	if !slices.Contains(flow.Steps["run"].After, "event") {
		return nil, nil, Problem{Step: "run", Input: "after", Message: "add event to after so the event is read before the run starts"}
	}
	step, bound, report := p.prepare(Definition{Workflow: flow}, nil)
	report.Problems = append(report.Problems, missing(bound.Open, name, "")...)
	if len(report.Problems) != 0 {
		return nil, nil, Problems(report.Problems)
	}
	if step.plan.Workflow.Steps["event"].plan.watch == nil {
		return nil, nil, Problem{Step: "event", Input: "use", Message: "choose a trigger kind from inode nodes"}
	}
	return step.plan, Values{"inputs": bound.Values}, nil
}

func (b *backend) openProject() (*Project, error) {
	p, err := openProject(b.dir, b.host)
	if err == nil {
		p.publish = b.publish
	}
	return p, err
}

func (b *backend) project() (*Project, error) {
	b.catalog.RLock()
	defer b.catalog.RUnlock()
	return b.openProject()
}

func (s *triggerService) background(ctx context.Context, entry *triggerActivation, run func() error) error {
	b := s.backend
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		if err := run(); err != nil {
			s.mu.Lock()
			defer s.mu.Unlock()
			if ctx.Err() == nil {
				entry.error = err.Error()
				entry.cancel()
				b.watcher.notifyRuns()
			}
		}
	}()
	return nil
}

func (b *backend) openTriggers(p *Project, runs []Record) error {
	s := &triggerService{backend: b, on: map[string]bool{}, active: map[string]*triggerActivation{}}
	b.triggers = s
	if err := readYAML(filepath.Join(b.dir, ".inode", "triggers.json"), &s.on); err != nil && !os.IsNotExist(err) {
		return err
	}
	p.publish = b.publish
	for i := range runs {
		if runs[i].State != "corrupt" && runs[i].Created.After(s.last) {
			s.last = runs[i].Created
		}
		if runs[i].pending() {
			frame, err := json.MarshalIndent(&runs[i], "", "  ")
			if err != nil {
				return err
			}
			r := &runs[i]
			b.publish(runSummary(r), frame)
			b.trackPending(p, r.ID, r.pendingStep())
		}
	}
	rows, err := p.triggerDefinitions()
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, row := range rows {
		if s.on[row.Name] {
			fmt.Fprintf(os.Stderr, "trigger %s: events missed while the backend was stopped are skipped\n", row.Name)
			if err := s.activate(p, row.Name); err != nil {
				fmt.Fprintf(os.Stderr, "trigger %s: %s\n", row.Name, err)
			}
		}
	}
	return nil
}

func (s *triggerService) state(name string, on bool) error {
	next := maps.Clone(s.on)
	if on {
		next[name] = true
	} else {
		delete(next, name)
	}
	data, _ := json.Marshal(next)
	err := writeFile(filepath.Join(s.backend.dir, ".inode", "triggers.json"), data, 0600, true)
	if fileReplaced(err) {
		s.on = next
	}
	return err
}

func (s *triggerService) activate(p *Project, name string) (err error) {
	if entry := s.active[name]; entry != nil {
		entry.cancel()
	}
	ctx, cancel := context.WithCancel(s.backend.ctx)
	entry := &triggerActivation{cancel: cancel}
	s.active[name] = entry
	defer s.backend.watcher.notifyRuns()
	defer func() {
		if err != nil {
			cancel()
			entry.workflows = nil
			if s.on[name] {
				entry.error = err.Error()
			} else {
				delete(s.active, name)
			}
		}
	}()
	path, err := p.triggerFile(name)
	var flow Workflow
	if err == nil {
		err = readYAML(path, &flow)
	}
	var plan *plan
	var tree Values
	if err == nil {
		plan, tree, err = p.triggerPlan(name, &flow)
	}
	var listen watch
	if err == nil {
		source := plan.Workflow.Steps["event"]
		var settings Values
		settings, err = source.arguments(tree, "event")
		if err == nil {
			listen, err = source.plan.watch(ctx, settings)
		}
	}
	if err != nil {
		return err
	}
	entry.workflows, err = p.workflowRefs(Step{plan: plan})
	if err != nil {
		return err
	}
	if err := s.state(name, true); err != nil {
		return err
	}
	wake := make(chan struct{}, 1)
	if err := s.background(ctx, entry, func() error { return s.loop(ctx, entry, name, wake) }); err != nil {
		return err
	}
	return s.background(ctx, entry, func() error {
		return listen(func(event Values) error {
			return s.accept(ctx, p, name, plan, tree, event, wake)
		})
	})
}

func (s *triggerService) accept(ctx context.Context, p *Project, name string, plan *plan, tree Values, event Values, wake chan<- struct{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	data, err := normalise(event)
	if err != nil {
		return err
	}
	data, err = p.files(data, typeOf(plan.Workflow.Steps["event"].plan.Outputs.tree()), takeFiles)
	if err != nil {
		return err
	}
	bound := bind(plan.Workflow.Steps["event"].plan.Outputs, data.(Values), "event", "", nil)
	problems := append(bound.Problems, missing(bound.Open, "event", "")...)
	if len(problems) > 0 {
		return problems
	}
	tree = Values{"inputs": tree["inputs"], "event": bound.Values}
	target := plan.Workflow.Steps["run"]
	inputs, err := target.arguments(tree, "run")
	if err != nil {
		return err
	}
	target, err = p.acceptInputs(target, inputs)
	if err != nil {
		return err
	}
	record := newRun(target.Use, target.In, name+" (inline)")
	record.Trigger = name
	if !record.Created.After(s.last) {
		record.Created = s.last.Add(time.Nanosecond)
	}
	s.last = record.Created
	e := execution{project: p, root: record}
	err = e.update(record, nil, true, func() {})
	if fileReplaced(err) {
		s.backend.trackPending(p, record.ID, target)
	}
	if err != nil {
		return err
	}
	select {
	case wake <- struct{}{}:
	default:
	}
	return nil
}

func (r *Record) pendingStep() Step {
	return Step{Use: Definition{Name: r.Node, Workflow: r.Workflow}, In: r.Inputs}
}

func (b *backend) trackPending(p *Project, id string, target Step) {
	// Keep known references even when a signature is temporarily missing.
	// Removal checks the current record and signatures again.
	refs, _ := p.workflowRefs(target)
	b.mu.Lock()
	defer b.mu.Unlock()
	if active := b.active[id]; active != nil {
		active.workflows = refs
	}
}

// Return the oldest queued event, or the current run's notification channel.
// A completed run can disappear from disk before the loop wakes up.
func (s *triggerService) nextEvent(name string) (*Record, <-chan struct{}) {
	b := s.backend
	b.mu.Lock()
	defer b.mu.Unlock()
	var record *Record
	for _, run := range b.active {
		r := run.summary
		if r.Trigger != name {
			continue
		}
		if !r.pending() {
			return nil, run.changed
		}
		if record == nil || r.Created.Before(record.Created) {
			record = &r
		}
	}
	return record, nil
}

// startPending must be called while holding b.catalog.RLock() and s.mu.Lock() in that order.
func (s *triggerService) startPending(summary *Record) error {
	b := s.backend
	p, err := b.openProject()
	if err != nil {
		return err
	}
	record, err := p.ShowRun(summary.ID)
	if err != nil {
		var classified kindError
		missing := errors.Is(err, os.ErrNotExist)
		if !missing && !(errors.As(err, &classified) && classified.kind == "corrupt") {
			return err
		}
		// The queue lock still protects this head. Wake its followers and let
		// the loop select the next event without disabling the trigger.
		b.mu.Lock()
		close(b.active[summary.ID].changed)
		delete(b.active, summary.ID)
		if missing {
			delete(b.runs, summary.ID)
		} else if b.runs != nil {
			b.runs[summary.ID] = Record{ID: summary.ID, Created: summary.Created, State: "corrupt", Error: err.Error()}
		}
		b.mu.Unlock()
		b.watcher.notifyRuns()
		return nil
	}
	if !record.pending() || record.Trigger != summary.Trigger {
		return fmt.Errorf("queued run %q changed on disk", summary.ID)
	}
	e, err := p.begin(record)
	if err == nil {
		_, err = b.launch(e)
		return err
	}
	failed := execution{project: p, root: record}
	problem := err
	err = failed.update(record, nil, false, func() {
		record.fail(problem)
		record.Finished = time.Now().UTC()
		if node := p.lookup(record.Node); !record.Unsaved && node.problem == nil {
			record.Workflow = node.Workflow
		}
	})
	return err
}

func (s *triggerService) loop(ctx context.Context, entry *triggerActivation, name string, wake <-chan struct{}) error {
	b := s.backend
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		s.mu.Lock()
		if s.active[name] != entry {
			s.mu.Unlock()
			return nil
		}
		record, changed := s.nextEvent(name)
		s.mu.Unlock()
		if record == nil {
			if changed == nil {
				changed = wake
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-changed:
			}
			continue
		}
		// Start pending run strictly in lock order: b.catalog -> s.mu -> b.mu.
		b.catalog.RLock()
		s.mu.Lock()
		if ctx.Err() != nil || s.active[name] != entry {
			err := ctx.Err()
			s.mu.Unlock()
			b.catalog.RUnlock()
			return err
		}
		var err error
		if record, _ := s.nextEvent(name); record != nil {
			err = s.startPending(record)
		}
		s.mu.Unlock()
		b.catalog.RUnlock()
		if err != nil {
			return err
		}
	}
}

func (s *triggerService) remembered() map[string]bool {
	names := map[string]bool{}
	for name, on := range s.on {
		if on {
			names[name] = true
		}
	}
	for name := range s.active {
		names[name] = true
	}
	return names
}

func (b *backend) triggerList(p *Project) ([]Trigger, error) {
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := p.triggerDefinitions()
	if err != nil {
		return nil, err
	}
	runs, err := b.runSummaries(p)
	if err != nil {
		return nil, err
	}
	missing := s.remembered()
	for i := range runs {
		if runs[i].Trigger != "" && runs[i].inProgress() {
			missing[runs[i].Trigger] = true
		}
	}
	for _, row := range rows {
		delete(missing, row.Name)
	}
	for name := range missing {
		rows = append(rows, Trigger{Name: name, State: "off", Error: "trigger file missing; turn off or remove this trigger"})
	}
	slices.SortFunc(rows, func(a, b Trigger) int { return strings.Compare(a.Name, b.Name) })
	byName := make(map[string]*Trigger, len(rows))
	for i := range rows {
		row := &rows[i]
		byName[row.Name] = row
		if s.on[row.Name] {
			row.State = "on"
		}
		if entry := s.active[row.Name]; entry != nil && entry.error != "" {
			if row.Error != "" {
				row.Error += "; "
			}
			row.Error += entry.error
		}
	}
	for i := range runs {
		run := &runs[i]
		if row := byName[run.Trigger]; row != nil {
			row.includeRun(run)
		}
	}
	return rows, nil
}

func (row *Trigger) includeRun(run *Record) {
	if run.pending() {
		row.Waiting++
	} else if run.inProgress() {
		if row.Current == nil {
			row.Current = run
		}
	} else {
		if row.Last == nil {
			row.Last = run
		}
		if row.LastFailure == nil && (run.State == "failed" || run.State == "interrupted") {
			row.LastFailure = run
		}
	}
}

func (b *backend) addTrigger(p *Project, flow Workflow) (string, error) {
	flow.Doc = strings.TrimSpace(flow.Doc)
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, _, err := p.triggerPlan("new", &flow); err != nil {
		return "", err
	}
	rows, err := p.triggerDefinitions()
	if err != nil {
		return "", err
	}
	used := s.remembered()
	for _, row := range rows {
		used[row.Name] = true
	}
	runs, err := b.runSummaries(p)
	if err != nil {
		return "", err
	}
	for _, run := range runs {
		used[run.Trigger] = true
	}
	var name string
	for n := 1; ; n++ {
		name = fmt.Sprintf("%s-%d", flow.Steps["event"].Use.Name, n)
		if !used[name] {
			break
		}
	}
	if err := os.MkdirAll(filepath.Join(p.dir, "triggers"), 0755); err != nil {
		return "", err
	}
	path, err := p.triggerFile(name)
	if err != nil {
		return "", err
	}
	_, err = writeTrigger(path, flow, nil)
	if err == nil {
		b.watcher.notifyRuns()
	}
	return name, err
}

func writeTrigger(path string, flow Workflow, beforeRename func() error) (string, error) {
	raw, err := jsonData(any(flow))
	if err != nil {
		return "", err
	}
	data, err := yaml.Marshal(raw)
	if err != nil {
		return "", err
	}
	// Stage the complete replacement before checking the on-disk version.
	tmp, err := os.CreateTemp(filepath.Dir(path), ".inode-")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	if err = tmp.Chmod(0644); err == nil {
		_, err = tmp.Write(data)
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil && beforeRename != nil {
		err = beforeRename()
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	return version(data), err
}

func (b *backend) saveTrigger(p *Project, name, basedOn string, flow Workflow) (Trigger, error) {
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	path, err := p.triggerFile(name)
	if err != nil {
		return Trigger{}, err
	}
	if s.on[name] || s.active[name] != nil {
		return Trigger{}, fmt.Errorf("trigger %q is on; turn it off before editing", name)
	}
	current, err := definitionVersion(path)
	conflict := kindError{"conflict", fmt.Errorf("trigger %q changed on disk; refresh before saving", name)}
	if os.IsNotExist(err) || err == nil && (basedOn == "" || current != basedOn) {
		return Trigger{}, conflict
	}
	if err != nil {
		return Trigger{}, err
	}
	flow.Doc = strings.TrimSpace(flow.Doc)
	if _, _, err := p.triggerPlan(name, &flow); err != nil {
		return Trigger{}, err
	}
	runs, err := b.runSummaries(p)
	if err != nil {
		return Trigger{}, err
	}
	row := Trigger{Name: name, State: "off", Workflow: &flow}
	for i := range runs {
		if runs[i].Trigger == name {
			row.includeRun(&runs[i])
		}
	}
	row.Version, err = writeTrigger(path, flow, func() error {
		return b.recheckDefinition(path, basedOn, conflict)
	})
	if err == nil && row.Version != current {
		b.watcher.notifyRuns()
	}
	return row, err
}

func (b *backend) setTrigger(p *Project, name string, on bool) error {
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.switchOn(p, name, on)
}

func (s *triggerService) switchOn(p *Project, name string, on bool) error {
	path, err := p.triggerFile(name)
	if err != nil {
		return err
	}
	if on {
		if _, err := os.Stat(path); err != nil {
			return err
		}
		return s.activate(p, name)
	}
	changed := s.on[name] || s.active[name] != nil
	err = s.state(name, false)
	if !fileReplaced(err) {
		return err
	}
	if entry := s.active[name]; entry != nil {
		entry.cancel()
		delete(s.active, name)
	}
	if changed {
		s.backend.watcher.notifyRuns()
	}
	return err
}

func (s *triggerService) clear(p *Project, name string, syncDir func(string) error) error {
	b := s.backend
	var err error
	removed, cleared := false, false
	b.mu.Lock()
	var pending []string
	for id, active := range b.active {
		if active.summary.Trigger == name && active.summary.pending() {
			pending = append(pending, id)
		}
	}
	b.mu.Unlock()
	// The trigger lock excludes dispatch and stop while we unlink queued events.
	for _, id := range pending {
		if removeErr := os.Remove(p.runFile(id)); removeErr == nil {
			removed = true
		} else if !os.IsNotExist(removeErr) {
			err = removeErr
			break
		}
		b.mu.Lock()
		close(b.active[id].changed)
		delete(b.active, id)
		delete(b.runs, id)
		b.mu.Unlock()
		cleared = true
	}
	if cleared {
		b.watcher.notifyRuns()
	}
	if removed {
		err = errors.Join(err, syncDir(filepath.Join(p.dir, ".inode", "runs")))
	}
	return err
}

func (b *backend) clearTrigger(p *Project, name string) error {
	b.triggers.mu.Lock()
	defer b.triggers.mu.Unlock()
	return b.triggers.clear(p, name, syncDirectory)
}

func (b *backend) removeTrigger(p *Project, name string) error {
	s := b.triggers
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.switchOn(p, name, false); err != nil {
		return err
	}
	path, _ := p.triggerFile(name)
	if err := os.Remove(path); err == nil {
		b.watcher.notifyRuns()
	} else if !os.IsNotExist(err) {
		return err
	}
	return s.clear(p, name, syncDirectory)
}
