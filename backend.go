package inode

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type backend struct {
	dir      string
	ctx      context.Context
	cancel   context.CancelFunc
	offline  chan struct{}
	mu       sync.Mutex
	catalog  sync.RWMutex
	active   map[string]*activeRun
	runs     map[string]Record
	wg       sync.WaitGroup
	requests sync.WaitGroup
	triggers *triggerService
	host     *pluginHost
	watcher  *projectWatcher

	beforeDefinitionChange func() // test hook before the final disk check
}

type activeRun struct {
	workflows map[string]bool
	cancel    context.CancelFunc
	summary   Record
	frame     json.RawMessage
	changed   chan struct{}
}

type kindError struct {
	kind string
	error
}

func (e kindError) Unwrap() error { return e.error }

func errorReply(err error) reply {
	message := err.Error()
	line := reply{Error: &message}
	var classified kindError
	if errors.As(err, &classified) {
		line.Kind = classified.kind
	}
	var problems Problems
	var problem Problem
	if errors.As(err, &problems) {
		line.Problems = problems
	} else if errors.As(err, &problem) {
		line.Problems = []Problem{problem}
	}
	return line
}

func Serve(ctx context.Context, dir string) error {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	private := filepath.Join(dir, ".inode")
	if err := os.MkdirAll(private, 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(private, "backend.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("a backend already holds this project's lock: %w", err)
	}
	if err := os.RemoveAll(filepath.Join(private, "work")); err != nil {
		return err
	}
	for _, pattern := range []string{".stdout-*", "files/.pending-*"} {
		paths, _ := filepath.Glob(filepath.Join(private, pattern))
		for _, path := range paths {
			if err := os.Remove(path); err != nil {
				return err
			}
		}
	}
	p, err := Open(dir)
	if err != nil {
		return err
	}
	runs, err := p.Runs()
	if err != nil {
		return err
	}
	for i := range runs {
		if runs[i].inProgress() && !runs[i].pending() {
			run := &runs[i]
			e := execution{project: p, root: run}
			if err := e.update(run, nil, false, func() { interrupt(run) }); err != nil {
				return err
			}
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	client := Client{Address: listener.Addr().String(), Credential: rand.Text()}
	data, _ := json.Marshal(client)
	if err := writeFile(backendFile(dir), data, 0600, false); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	b := &backend{dir: dir, ctx: ctx, cancel: cancel, offline: make(chan struct{}), active: map[string]*activeRun{}}
	b.runs = make(map[string]Record, len(runs))
	for i := range runs {
		b.runs[runs[i].ID] = runSummary(&runs[i])
	}
	b.host = &pluginHost{ctx: ctx, processes: map[string]*pluginProcess{}}
	b.watcher = newProjectWatcher(ctx, dir, b.host)
	defer b.host.close()
	p.host = b.host
	ready := make(chan struct{})
	var startupErr error
	page := frontend()
	server := &http.Server{BaseContext: func(net.Listener) context.Context { return ctx }, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		sent := false
		line := func(value reply) error {
			sent = true
			rc := http.NewResponseController(w)
			_ = rc.SetWriteDeadline(time.Now().Add(10 * time.Second))
			defer rc.SetWriteDeadline(time.Time{})
			if err := json.NewEncoder(w).Encode(value); err != nil {
				return err
			}
			return rc.Flush()
		}
		send := func(value any) error {
			data, err := json.Marshal(value)
			if err != nil {
				return err
			}
			return line(reply{Value: data})
		}
		fail := func(status int, err error) {
			if !sent {
				w.WriteHeader(status)
			}
			line(errorReply(err))
		}
		if r.Host != client.Address || r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "http://"+client.Address {
			fail(http.StatusForbidden, errors.New("request refused"))
			return
		}
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			w.Header().Del("Content-Type")
			page.ServeHTTP(w, r)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+client.Credential)) != 1 {
			fail(http.StatusForbidden, errors.New("request refused"))
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/" {
			fail(http.StatusMethodNotAllowed, errors.New("POST a JSON operation to /"))
			return
		}
		var args []json.RawMessage
		err := json.NewDecoder(r.Body).Decode(&args)
		var name string
		if err == nil && len(args) == 0 {
			err = fmt.Errorf("send [operation, arguments...]")
		}
		if err == nil {
			err = json.Unmarshal(args[0], &name)
		}
		if err == nil {
			b.mu.Lock()
			err = b.ctx.Err()
			if err == nil {
				b.requests.Add(1)
			}
			b.mu.Unlock()
		}
		if err == nil {
			defer b.requests.Done()
			if n, known := OperationArgs(name); known && len(args) == n+1 && !Operations[name].early {
				select {
				case <-ready:
					err = startupErr
					if err == nil {
						err = r.Context().Err()
					}
				case <-r.Context().Done():
					err = r.Context().Err()
				}
			}
		}
		if err == nil {
			err = (parameters{ctx: r.Context(), backend: b, send: send}).invoke(name, args[1:])
		}
		if err != nil {
			fail(http.StatusBadRequest, err)
		} else if !sent {
			w.WriteHeader(http.StatusNoContent)
			http.NewResponseController(w).Flush()
		}
	})}
	ended := make(chan error, 1)
	go func() { ended <- server.Serve(listener) }()
	go func() {
		defer close(ready)
		startupErr = p.load()
		if startupErr == nil && ctx.Err() == nil {
			startupErr = b.openTriggers(p, runs)
		}
		if startupErr != nil {
			cancel()
		}
	}()
	select {
	case <-ctx.Done():
	case err = <-ended:
	}
	b.mu.Lock()
	b.cancel()
	b.mu.Unlock()
	b.watcher.close()
	<-ready
	if err == nil {
		err = startupErr
	}
	b.host.close()
	b.wg.Wait()
	os.Remove(backendFile(dir))
	close(b.offline)
	b.requests.Wait()
	if closeErr := server.Close(); err == nil {
		err = closeErr
	}
	return err
}

func interrupt(r *Record) {
	r.fail(context.Canceled)
	r.Finished = time.Now().UTC()
	for _, child := range r.Steps {
		if child != nil && child.State == "running" {
			interrupt(child)
		}
	}
}

func (p *Project) checkRunVersion(use Definition, basedOn string) error {
	if basedOn != "" && use.Workflow == nil {
		target := strings.TrimSuffix(use.Name, ".flow")
		if node := p.lookup(target); node.Workflow == nil || node.Version != basedOn {
			return kindError{"conflict", fmt.Errorf("workflow %q changed on disk; open it again before running", use.Name)}
		}
	}
	return nil
}

func (b *backend) runNode(p *Project, use Definition, inputs Values, name, basedOn string) (string, error) {
	if err := p.checkRunVersion(use, basedOn); err != nil {
		return "", err
	}
	return b.startRun(p, newRun(use, inputs, name))
}

func (b *backend) startRun(p *Project, queued *Record) (string, error) {
	b.triggers.mu.Lock()
	defer b.triggers.mu.Unlock()
	e, err := p.begin(queued)
	if err != nil {
		return "", err
	}
	return b.launch(e)
}

func (b *backend) launch(e *execution) (string, error) {
	failLaunch := func(err error) {
		// No worker will finish a run whose start was renamed before sync failed.
		// Leave events that are still queued available for dispatch.
		if e.root.inProgress() && !e.root.pending() {
			e.update(e.root, err, false, func() { e.root.Finished = time.Now().UTC() })
		}
	}
	workflows, err := e.project.workflowRefs(e.step)
	if err != nil {
		failLaunch(err)
		return "", err
	}
	b.mu.Lock()
	if err := b.ctx.Err(); err != nil {
		b.mu.Unlock()
		failLaunch(err)
		return "", err
	}
	b.wg.Add(1)
	runCtx, cancel := context.WithCancel(b.ctx)
	active := b.active[e.root.ID]
	active.cancel, active.workflows = cancel, workflows
	b.mu.Unlock()
	if err := e.start(e.step, e.root); err != nil {
		cancel()
		failLaunch(err)
		b.wg.Done()
		return "", err
	}
	go func() {
		defer b.wg.Done()
		defer cancel()
		e.run(runCtx)
	}()
	return e.root.ID, nil
}

// The trigger lock prevents dispatch, stop and clear while we reread the
// queue. Release b.mu before disk access so running steps can still publish.
func (b *backend) checkRunReferences(p *Project, name string) error {
	var pending []Record
	b.mu.Lock()
	for id, active := range b.active {
		r := active.summary
		if r.Node == name || active.workflows[name] {
			b.mu.Unlock()
			return fmt.Errorf("workflow %q is used by %s run %q; finish, stop or clear it first", name, r.State, id)
		}
		if r.pending() {
			pending = append(pending, r)
		}
	}
	b.mu.Unlock()
	for _, summary := range pending {
		r, err := p.ShowRun(summary.ID)
		if err != nil {
			return fmt.Errorf("cannot verify references in waiting run %q: %w", summary.ID, err)
		}
		if !r.pending() || r.Trigger != summary.Trigger {
			return fmt.Errorf("queued run %q changed on disk", summary.ID)
		}
		refs, err := p.workflowRefs(r.pendingStep())
		if err != nil {
			return fmt.Errorf("cannot verify references in waiting run %q: %w", summary.ID, err)
		}
		if refs[name] {
			return fmt.Errorf("workflow %q is used by waiting run %q; stop or clear it first", name, summary.ID)
		}
	}
	return nil
}

func (b *backend) evictMissingRun(id string) bool {
	b.mu.Lock()
	_, exists := b.runs[id]
	evict := exists && b.active[id] == nil
	if evict {
		delete(b.runs, id)
	}
	b.mu.Unlock()
	return evict
}

func (b *backend) showRun(p *Project, id string) (*Record, error) {
	record, err := p.ShowRun(id)
	if errors.Is(err, os.ErrNotExist) && b.evictMissingRun(id) {
		b.watcher.notifyRuns()
	}
	return record, err
}

func (b *backend) again(p *Project, id string) (string, error) {
	record, err := b.showRun(p, id)
	if err != nil {
		return "", err
	}
	use := Definition{Name: record.Node}
	if record.Unsaved {
		use = Definition{Workflow: record.Workflow}
	}
	if record.Step != "" {
		return b.runPart(p, use, record.Step, record.Inputs, record.Node, "")
	}
	queued := newRun(use, record.Inputs, record.Node)
	queued.Source = record.Source
	return b.startRun(p, queued)
}

func (b *backend) from(p *Project, id, step string, start bool) (any, error) {
	past, err := b.showRun(p, id)
	if err != nil {
		return nil, err
	}
	preview, err := p.From(past, step)
	if err != nil || !start {
		return preview, err
	}
	queued := newRun(Definition{Workflow: preview.Workflow}, preview.Inputs, past.Node+" from "+step)
	queued.Source = &preview.Source
	return b.startRun(p, queued)
}

func (b *backend) runPart(p *Project, use Definition, step string, inputs Values, name, basedOn string) (string, error) {
	if err := p.checkRunVersion(use, basedOn); err != nil {
		return "", err
	}
	use, original, err := p.resolveWorkflow(use)
	if err != nil {
		return "", err
	}
	var filtered Values
	if inputs != nil {
		filtered = Values{}
		for _, key := range keys(inputs) {
			if _, exists := original.Inputs[key]; !exists {
				return "", Problems{{Input: key, Message: fmt.Sprintf("unknown port; remove it or choose one of %v", keys(original.Inputs))}}
			}
		}
	}
	part, err := p.RunPart(use, step)
	if err != nil {
		return "", err
	}
	if inputs != nil {
		for _, key := range keys(inputs) {
			if _, needed := part.Inputs[key]; needed {
				filtered[key] = inputs[key]
			}
		}
	}
	runName := cmp.Or(name, "Unsaved workflow")
	if use.Workflow == nil {
		runName = use.Name
	}
	queued := newRun(Definition{Workflow: part}, filtered, runName)
	queued.Step = step
	queued.Unsaved = use.Workflow != nil
	return b.startRun(p, queued)
}

func (b *backend) runSummaries(p *Project) ([]Record, error) {
	if b.runs == nil {
		runs, err := p.Runs()
		for i := range runs {
			runs[i] = runSummary(&runs[i])
		}
		return runs, err
	}
	b.mu.Lock()
	runs := make([]Record, 0, len(b.runs))
	for _, summary := range b.runs {
		runs = append(runs, summary)
	}
	b.mu.Unlock()
	sortRuns(runs)
	return runs, nil
}

func (b *backend) listRuns(p *Project) ([]Record, error) {
	return b.runSummaries(p)
}

func (b *backend) removeRuns(p *Project, ids []string) error {
	if len(ids) == 0 {
		return fmt.Errorf("choose at least one run id from inode runs")
	}
	seen := make(map[string]bool, len(ids))
	unique := make([]string, 0, len(ids))
	for _, id := range ids {
		if err := checkRunID(id); err != nil {
			return err
		}
		if !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	// Serialize with admission, queue changes and other removals. Running steps
	// can still publish progress while we read and remove finished records.
	if b.triggers != nil {
		b.triggers.mu.Lock()
		defer b.triggers.mu.Unlock()
	}
	for _, id := range unique {
		b.mu.Lock()
		active := b.active[id] != nil
		b.mu.Unlock()
		if active {
			return fmt.Errorf("cannot remove active run %q; stop it first", id)
		}
		record, err := b.showRun(p, id)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return err
			}
			// A damaged record can still be removed by its filename.
			if info, statErr := os.Lstat(p.runFile(id)); statErr != nil || info.IsDir() {
				return err
			}
			continue
		}
		if record.inProgress() {
			return fmt.Errorf("cannot remove %s run %q; stop or clear waiting events first", record.State, id)
		}
	}
	return b.unlinkRuns(p, unique)
}

func (b *backend) unlinkRuns(p *Project, ids []string) error {
	changed := false
	defer func() {
		if changed {
			b.watcher.notifyRuns()
		}
	}()
	for i, id := range ids {
		path := p.runFile(id)
		err := os.Remove(path)
		switch {
		case err == nil:
			b.evictMissingRun(id)
			changed = true
			err = syncDirectory(filepath.Dir(path))
		case errors.Is(err, os.ErrNotExist):
			changed = b.evictMissingRun(id) || changed
			err = missingRun(id)
		}
		if err != nil {
			return fmt.Errorf("removed %d of %d runs before error on %q (that file may already be gone): %w", i, len(ids), id, err)
		}
	}
	return nil
}

func (b *backend) stopRun(p *Project, id string) error {
	b.triggers.mu.Lock()
	defer b.triggers.mu.Unlock()
	record, err := b.showRun(p, id)
	if err != nil {
		return err
	}
	if record.pending() {
		return b.stopPending(record, p.saveFrame)
	}
	b.mu.Lock()
	run := b.active[id]
	b.mu.Unlock()
	if run != nil && run.cancel != nil {
		run.cancel()
	}
	return nil
}

// The trigger lock excludes dispatch. Only publish a stop that reached disk,
// even if syncing the directory after rename failed.
func (b *backend) stopPending(record *Record, save func(*Record, bool) (json.RawMessage, error)) error {
	record.fail(context.Canceled)
	record.Finished = time.Now().UTC()
	frame, err := save(record, true)
	if fileReplaced(err) {
		b.publish(runSummary(record), frame)
	}
	return err
}

func (b *backend) publish(r Record, frame json.RawMessage) {
	b.mu.Lock()
	prev, existed := b.runs[r.ID]
	if b.runs != nil {
		b.runs[r.ID] = r
	} else if active := b.active[r.ID]; active != nil {
		prev, existed = active.summary, true
	}
	if b.active[r.ID] == nil && r.inProgress() {
		b.active[r.ID] = &activeRun{changed: make(chan struct{})}
	}
	if run := b.active[r.ID]; run != nil {
		run.summary, run.frame = r, frame
		close(run.changed)
		run.changed = make(chan struct{})
		if !r.inProgress() {
			delete(b.active, r.ID)
		}
	}
	b.mu.Unlock()
	if !existed || prev.State != r.State || !prev.Started.Equal(r.Started) || !prev.Finished.Equal(r.Finished) || prev.Error != r.Error {
		b.watcher.notifyRuns()
	}
}

func (b *backend) followRun(ctx context.Context, p *Project, id string, send func(any) error) error {
	var seen *activeRun
	for {
		b.mu.Lock()
		var value any
		var changed <-chan struct{}
		var err error
		if run := b.active[id]; run != nil {
			seen = run
			changed = run.changed
		}
		if seen != nil && (changed != nil || !seen.summary.inProgress()) {
			// Keep a published final frame even after removal. Clearing a queue
			// leaves the record waiting, so check the file in that case.
			value = seen.frame
			b.mu.Unlock()
		} else {
			b.mu.Unlock()
			value, err = b.showRun(p, id)
		}
		if err != nil {
			return err
		}
		if err := send(value); err != nil {
			return err
		}
		if changed == nil {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (b *backend) stop() { b.cancel(); <-b.offline }
