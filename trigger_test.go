package inode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func triggerFlow(kind string, settings Values, node string, inputs Values) Workflow {
	return Workflow{Steps: map[string]Step{
		"event": {Use: Definition{Name: kind}, In: settings},
		"run":   {Use: Definition{Name: node}, In: inputs, After: []string{"event"}},
	}}
}

func addTestTrigger(t *testing.T, client *Client, flow Workflow) string {
	t.Helper()
	var name string
	if err := json.Unmarshal(request(t, client, "trigger add", flow)[0], &name); err != nil {
		t.Fatal(err)
	}
	return name
}

func waitTrigger(t *testing.T, client *Client, name string, ready func(Trigger) bool) Trigger {
	t.Helper()
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(time.Millisecond)
	defer tick.Stop()
	var last Trigger
	for {
		var rows []Trigger
		if err := json.Unmarshal(request(t, client, "trigger list")[0], &rows); err != nil {
			t.Fatal(err)
		}
		for _, row := range rows {
			if row.Name == name {
				last = row
				if ready(row) {
					return row
				}
			}
		}
		select {
		case <-tick.C:
		case <-deadline:
			t.Fatalf("trigger did not reach the expected state: %+v", last)
		}
	}
}

func TestTriggerSaveAfterFailedActivation(t *testing.T) {
	p := project(t, map[string]string{"old": "outputs: {text: old}"})
	client := runningBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0}, "old", nil))
	if err := client.Call(t.Context(), "trigger on", []any{name}, nil); err == nil || !strings.Contains(err.Error(), "positive interval") {
		t.Fatalf("activation: %v", err)
	}
	row := waitTrigger(t, client, name, func(row Trigger) bool { return row.State == "off" })
	if row.Error != "" {
		t.Fatalf("never-enabled activation survived: %+v", row)
	}
	flow := triggerFlow("schedule.every", Values{"interval": 60}, "text.upper", Values{"text": "new"})
	request(t, client, "trigger save", name, row.Version, flow)
	request(t, client, "workflow remove", "old", p.nodes["old"].Version)
	request(t, client, "trigger on", name)
	request(t, client, "trigger off", name)
}

func TestTriggerSaveAfterListenerError(t *testing.T) {
	p := fileProject(t, map[string]string{".inode/triggers.json": "{}"})
	b := &backend{dir: p.dir, ctx: t.Context(), runs: map[string]Record{}, active: map[string]*activeRun{}}
	if err := b.openTriggers(p, nil); err != nil {
		t.Fatal(err)
	}
	node := p.nodes["schedule.every"]
	node.watch = func(context.Context, Values) (watch, error) {
		return func(func(Values) error) error { return errors.New("listener failed") }, nil
	}
	p.nodes["schedule.every"] = node
	flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "hi"})
	name, err := b.addTrigger(p, flow)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.setTrigger(p, name, true); err != nil {
		t.Fatal(err)
	}
	b.wg.Wait()
	rows, err := b.triggerList(p)
	if err != nil || len(rows) != 1 || rows[0].Error != "listener failed" || rows[0].State != "on" {
		t.Fatalf("failed listener: %+v, %v", rows, err)
	}
	if _, err := b.saveTrigger(p, name, rows[0].Version, flow); err == nil || !strings.Contains(err.Error(), "turn it off") {
		t.Fatalf("edited enabled listener: %v", err)
	}
	if err := b.setTrigger(p, name, false); err != nil {
		t.Fatal(err)
	}
	if _, err := b.saveTrigger(p, name, rows[0].Version, flow); err != nil {
		t.Fatal(err)
	}
}

func TestTriggerWatchAddRemove(t *testing.T) {
	p := fileProject(t, map[string]string{".inode/triggers.json": "{}"})
	b := &backend{dir: p.dir, ctx: t.Context(), watcher: newProjectWatcher(t.Context(), p.dir, nil)}
	if err := b.openTriggers(p, nil); err != nil {
		t.Fatal(err)
	}
	events, initial, _ := b.watcher.subscribe()
	defer b.watcher.unsubscribe(events)
	name, err := b.addTrigger(p, triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "hi"}))
	if err != nil {
		t.Fatal(err)
	}
	if got := watchEvent(t, events); got.Runs != initial.Runs+1 {
		t.Fatalf("trigger add: %+v", got)
	}
	if err := b.removeTrigger(p, name); err != nil {
		t.Fatal(err)
	}
	if got := watchEvent(t, events); got.Runs != initial.Runs+2 {
		t.Fatalf("trigger remove: %+v", got)
	}
}

func TestTriggerSave(t *testing.T) {
	const name = "clock"
	p := fileProject(t, map[string]string{"triggers/clock.flow": `steps:
  event: {use: schedule.every, in: {interval: 60}}
  run: {use: text.upper, in: {text: old}, after: [event]}`})
	queued := newRun(Definition{Name: "text.upper"}, Values{"text": "old"}, "")
	queued.Trigger = name
	if err := p.save(queued, true); err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, p.dir)
	path, _ := p.triggerFile(name)
	readVersion := func() string {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return version(data)
	}
	original := readVersion()
	row := waitTrigger(t, client, name, func(row Trigger) bool { return row.Waiting == 1 })
	if row.State != "off" || row.Version != original {
		t.Fatalf("initial row: %+v", row)
	}
	flow := triggerFlow("schedule.every", Values{"interval": 0.05}, "text.upper", Values{"text": "new"})
	flow.Doc = "  updated  "
	reject := func(basedOn string, draft Workflow) *CallError {
		t.Helper()
		err := client.Call(t.Context(), "trigger save", []any{name, basedOn, draft}, func(json.RawMessage) error { return nil })
		var issue *CallError
		if !errors.As(err, &issue) {
			t.Fatalf("expected save error, got %v", err)
		}
		return issue
	}
	for _, stale := range []string{"", "stale"} {
		if issue := reject(stale, flow); issue.Kind != "conflict" {
			t.Fatalf("version %q: %+v", stale, issue)
		}
	}
	for _, invalid := range []Workflow{{}, triggerFlow("schedule.every", nil, "missing", nil)} {
		if issue := reject(original, invalid); len(issue.Problems) == 0 {
			t.Fatalf("unstructured trigger error: %+v", issue)
		}
	}
	if readVersion() != original {
		t.Fatal("rejected draft changed the file")
	}
	var saved Trigger
	if err := json.Unmarshal(request(t, client, "trigger save", name, original, flow)[0], &saved); err != nil {
		t.Fatal(err)
	}
	if saved.Name != name || saved.State != "off" || saved.Waiting != 1 || saved.Version == original || saved.Version != readVersion() || saved.Workflow.Doc != "updated" {
		t.Fatalf("saved trigger: %+v", saved)
	}
	if issue := reject(original, flow); issue.Kind != "conflict" {
		t.Fatal(issue)
	}
	request(t, client, "trigger on", name)
	if issue := reject(saved.Version, *row.Workflow); !strings.Contains(issue.Message, "turn it off") || readVersion() != saved.Version {
		t.Fatalf("edit while on: %+v", issue)
	}
	latest := waitTrigger(t, client, name, func(row Trigger) bool { return row.Last != nil && row.Last.ID != queued.ID })
	request(t, client, "trigger off", name)
	for id, want := range map[string]string{queued.ID: "OLD", latest.Last.ID: "NEW"} {
		run, err := p.ShowRun(id)
		if err != nil || run.Outputs["text"] != want {
			t.Fatalf("run %s: %+v, %v", id, run, err)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if issue := reject(saved.Version, flow); issue.Kind != "conflict" {
		t.Fatal(issue)
	}
}

func TestTriggerSaveBrokenAndSymlink(t *testing.T) {
	p := fileProject(t, map[string]string{"triggers/bad.flow": "[", "other": "steps: {}"})
	b := &backend{triggers: &triggerService{}}
	rows, err := p.triggerDefinitions()
	if err != nil || len(rows) != 1 || rows[0].Version != version([]byte("[")) || rows[0].Error == "" {
		t.Fatalf("broken trigger: %+v, %v", rows, err)
	}
	flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "ok"})
	if _, err := b.saveTrigger(p, "bad", rows[0].Version, flow); err != nil {
		t.Fatal(err)
	}
	path, _ := p.triggerFile("link")
	if err := os.Symlink("../other", path); err != nil {
		t.Fatal(err)
	}
	if _, err := b.saveTrigger(p, "link", version([]byte("steps: {}")), flow); err == nil {
		t.Fatal("saved through a symlink")
	}
}

func TestTriggerMissingFile(t *testing.T) {
	p := fileProject(t, map[string]string{".inode/triggers.json": `{"schedule.every-1":true,"schedule.every-2":true}`})
	const name = "schedule.every-1"
	for _, id := range []string{"waiting", "cancel"} {
		if err := p.save(&Record{ID: id, State: "waiting", Trigger: name}, true); err != nil {
			t.Fatal(err)
		}
	}
	client := runningBackend(t, p.dir)
	rows := func() []Trigger {
		t.Helper()
		var list []Trigger
		if err := json.Unmarshal(request(t, client, "trigger list")[0], &list); err != nil {
			t.Fatal(err)
		}
		return list
	}
	if got := rows(); len(got) != 2 || got[0].Name != name || got[0].State != "on" || got[0].Workflow != nil ||
		!strings.Contains(got[0].Error, "missing") || got[0].Waiting != 2 || got[1].Name != "schedule.every-2" {
		t.Fatalf("missing triggers: %+v", got)
	}
	flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "hi"})
	added := addTestTrigger(t, client, flow)
	if added != "schedule.every-3" {
		t.Fatalf("reused remembered name: %s", added)
	}
	request(t, client, "trigger on", added)
	path, _ := p.triggerFile(added)
	if err := os.Rename(path, filepath.Join(p.dir, "triggers", "renamed.flow")); err != nil {
		t.Fatal(err)
	}
	// An unreadable catalog must not prevent listing or disabling a watcher.
	writeFiles(t, p.dir, map[string]string{"plugins": "["})
	if got := rows(); len(got) != 4 || got[0].Name != "renamed" || got[3].Name != added || got[3].State != "on" || got[3].Error == "" {
		t.Fatalf("renamed trigger: %+v", got)
	}
	request(t, client, "trigger off", added)
	request(t, client, "trigger off", name)
	if got := rows(); len(got) != 3 || got[1].Name != name || got[1].State != "off" || got[1].Waiting != 2 {
		t.Fatalf("disabled with queue: %+v", got)
	}
	request(t, client, "runs stop", "cancel")
	stopped, err := p.ShowRun("cancel")
	if err != nil || stopped.State != "interrupted" || stopped.Finished.IsZero() || !stopped.Started.IsZero() {
		t.Fatalf("stopped waiting event: %+v, %v", stopped, err)
	}
	if got := rows(); got[1].Waiting != 1 || got[1].Last == nil || got[1].Last.ID != "cancel" {
		t.Fatalf("stop not published: %+v", got)
	}
	request(t, client, "trigger remove", name)
	request(t, client, "trigger remove", "schedule.every-2")
	if got := rows(); len(got) != 1 || got[0].Name != "renamed" {
		t.Fatalf("removed triggers: %+v", got)
	}
	if _, err := p.ShowRun("waiting"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pending run survived removal: %v", err)
	}
	var remaining []Record
	if err := json.Unmarshal(request(t, client, "runs")[0], &remaining); err != nil || len(remaining) != 1 || remaining[0].ID != "cancel" {
		t.Fatalf("remaining summaries: %+v, %v", remaining, err)
	}
	var on map[string]bool
	if err := readYAML(filepath.Join(p.dir, ".inode", "triggers.json"), &on); err != nil || len(on) != 0 {
		t.Fatalf("remembered switches: %v, %v", on, err)
	}
}

func TestTriggerMissingWithListenerError(t *testing.T) {
	p := project(t, nil)
	b := &backend{triggers: &triggerService{active: map[string]*triggerActivation{"gone": {error: "listener stopped"}}}}
	rows, err := b.triggerList(p)
	if err != nil || len(rows) != 1 || !strings.Contains(rows[0].Error, "listener stopped") || !strings.Contains(rows[0].Error, "trigger file missing") {
		t.Fatalf("missing listener diagnostics: %+v, %v", rows, err)
	}
}

func TestTriggerSwitchSyncError(t *testing.T) {
	if os.Geteuid() == 0 {
		runPermissionProbe(t)
		return
	}
	for _, on := range []bool{true, false} {
		t.Run(fmt.Sprintf("on=%t", on), func(t *testing.T) {
			p := fileProject(t, map[string]string{".inode/triggers.json": "{}"})
			b := &backend{dir: p.dir, ctx: t.Context(), watcher: newProjectWatcher(t.Context(), p.dir, nil)}
			if err := b.openTriggers(p, nil); err != nil {
				t.Fatal(err)
			}
			flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "hi"})
			name, err := b.addTrigger(p, flow)
			if err != nil {
				t.Fatal(err)
			}
			var listener context.Context
			if !on {
				node := p.nodes["schedule.every"]
				node.watch = func(ctx context.Context, in Values) (watch, error) {
					listener = ctx
					return every(ctx, in)
				}
				p.nodes["schedule.every"] = node
				if err := b.setTrigger(p, name, true); err != nil {
					t.Fatal(err)
				}
			}
			events, initial, _ := b.watcher.subscribe()
			defer b.watcher.unsubscribe(events)
			// Permit the rename but deny the subsequent directory sync.
			dir := filepath.Join(p.dir, ".inode")
			if err := os.Chmod(dir, 0300); err != nil {
				t.Fatal(err)
			}
			err = b.setTrigger(p, name, on)
			if chmodErr := os.Chmod(dir, 0700); chmodErr != nil {
				t.Fatal(chmodErr)
			}
			var syncErr dirSyncError
			if !errors.As(err, &syncErr) || !errors.Is(err, os.ErrPermission) {
				t.Fatalf("expected directory sync failure: %v", err)
			}
			var disk map[string]bool
			if readErr := readYAML(filepath.Join(dir, "triggers.json"), &disk); readErr != nil || disk[name] != on || b.triggers.on[name] != on {
				t.Fatalf("disk %v, memory %v, read error %v", disk, b.triggers.on, readErr)
			}
			if event := watchEvent(t, events); event.Runs != initial.Runs+1 {
				t.Fatalf("switch notification: %+v", event)
			}
			rows, listErr := b.triggerList(p)
			if listErr != nil || len(rows) != 1 {
				t.Fatalf("trigger list: %+v, %v", rows, listErr)
			}
			row := rows[0]
			if on {
				if row.State != "on" || row.Error != err.Error() {
					t.Fatalf("missing enabled error: %+v", row)
				}
				if _, err := b.saveTrigger(p, name, row.Version, flow); err == nil || !strings.Contains(err.Error(), "turn it off") {
					t.Fatalf("save while enabled: %v", err)
				}
				if err := b.setTrigger(p, name, false); err != nil {
					t.Fatal(err)
				}
			} else if row.State != "off" || row.Error != "" || listener.Err() != context.Canceled || b.triggers.active[name] != nil {
				t.Fatalf("listener not retired: %+v, %v", row, listener.Err())
			}
			b.wg.Wait()
			if _, err := b.saveTrigger(p, name, row.Version, flow); err != nil {
				t.Fatalf("save after disabling: %v", err)
			}
		})
	}
}

func TestTriggerAdmissionSyncError(t *testing.T) {
	if os.Geteuid() == 0 {
		runPermissionProbe(t)
		return
	}
	p := project(t, nil)
	b := &backend{active: map[string]*activeRun{}, runs: map[string]Record{}}
	b.triggers = &triggerService{backend: b}
	p.publish = b.publish
	flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "=event.time"})
	plan, tree, err := p.triggerPlan("clock", &flow)
	if err != nil {
		t.Fatal(err)
	}
	// Allow creating and renaming the file, but deny opening the directory for sync.
	dir := filepath.Join(p.dir, ".inode", "runs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0300); err != nil {
		t.Fatal(err)
	}
	err = b.triggers.accept(t.Context(), p, "clock", plan, tree, Values{"time": "now"}, nil)
	if chmodErr := os.Chmod(dir, 0700); chmodErr != nil {
		t.Fatal(chmodErr)
	}
	var syncErr dirSyncError
	if !errors.As(err, &syncErr) || !errors.Is(err, os.ErrPermission) {
		t.Fatalf("expected directory sync failure: %v", err)
	}
	rows, err := b.triggerList(p)
	if err != nil || len(rows) != 1 || rows[0].Waiting != 1 || len(b.active) != 1 {
		t.Fatalf("lost waiting event: %+v, %v", rows, err)
	}
	pending, _ := b.triggers.nextEvent("clock")
	if pending == nil {
		t.Fatal("waiting event was retired")
	}
	if stored, err := p.ShowRun(pending.ID); err != nil || !stored.pending() {
		t.Fatalf("stored event: %+v, %v", stored, err)
	}
	if err := b.clearTrigger(p, "clock"); err != nil || len(b.active) != 0 || len(b.runs) != 0 {
		t.Fatalf("queue after clear: %+v, %v", b.runs, err)
	}
	if runs, err := reload(t, p).Runs(); err != nil || len(runs) != 0 {
		t.Fatalf("cleared event survived restart: %+v, %v", runs, err)
	}
}

func TestTriggerLaunchSyncError(t *testing.T) {
	if os.Geteuid() == 0 {
		runPermissionProbe(t)
		return
	}
	for _, failCleanup := range []bool{false, true} {
		p := project(t, nil)
		b := &backend{dir: p.dir, ctx: t.Context(), active: map[string]*activeRun{}, runs: map[string]Record{}}
		s := &triggerService{backend: b}
		b.triggers = s
		p.publish = b.publish
		flow := triggerFlow("schedule.every", Values{"interval": 60.0}, "text.upper", Values{"text": "=event.time"})
		plan, tree, err := p.triggerPlan("clock", &flow)
		if err != nil {
			t.Fatal(err)
		}
		for _, text := range []string{"first", "second"} {
			if err := s.accept(t.Context(), p, "clock", plan, tree, Values{"time": text}, nil); err != nil {
				t.Fatal(err)
			}
		}
		first, _ := s.nextEvent("clock")
		first, err = p.ShowRun(first.ID)
		if err != nil {
			t.Fatal(err)
		}
		e, err := p.begin(first)
		if err != nil {
			t.Fatal(err)
		}
		dir := filepath.Dir(p.runFile(first.ID))
		if failCleanup {
			// Deny the terminal write only after the running snapshot is visible.
			p.publish = func(r Record, frame json.RawMessage) {
				b.publish(r, frame)
				if r.State == "running" {
					if err := os.Chmod(dir, 0500); err != nil {
						t.Fatal(err)
					}
				}
			}
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		var frames []Record
		err = b.followRun(ctx, p, first.ID, func(frame any) error {
			var record Record
			if err := json.Unmarshal(frame.(json.RawMessage), &record); err != nil {
				return err
			}
			frames = append(frames, record)
			if len(frames) == 1 {
				if err := os.Chmod(dir, 0300); err != nil {
					return err
				}
				_, launchErr := b.launch(e)
				if err := os.Chmod(dir, 0700); err != nil {
					return err
				}
				var syncErr dirSyncError
				if !errors.As(launchErr, &syncErr) || !errors.Is(launchErr, os.ErrPermission) {
					t.Fatalf("lost start sync error: %v", launchErr)
				}
			}
			return nil
		})
		cancel()
		if err != nil || len(frames) != 2 || !frames[0].pending() || frames[1].State != "failed" || frames[1].Finished.IsZero() ||
			b.active[first.ID] != nil || b.runs[first.ID].State != "failed" {
			t.Fatalf("failed launch (cleanup failure %v): %+v, %v", failCleanup, frames, err)
		}
		stored, err := p.ShowRun(first.ID)
		if err != nil || (failCleanup && stored.State != "running") || (!failCleanup && (stored.State != "failed" || stored.Finished.IsZero())) {
			t.Fatalf("stored launch (cleanup failure %v): %+v, %v", failCleanup, stored, err)
		}
		next, _ := s.nextEvent("clock")
		if next == nil || next.ID == first.ID {
			t.Fatalf("next event blocked: %+v", next)
		}
		b.catalog.RLock()
		s.mu.Lock()
		err = s.startPending(next)
		s.mu.Unlock()
		b.catalog.RUnlock()
		if err != nil {
			t.Fatal(err)
		}
		b.wg.Wait()
		if done, err := p.ShowRun(next.ID); err != nil || done.State != "done" || done.Outputs["text"] != "SECOND" {
			t.Fatalf("next event: %+v, %v", done, err)
		}
	}
}

func TestTriggerClearAfterUnlink(t *testing.T) {
	p := project(t, nil)
	b := &backend{active: map[string]*activeRun{}, runs: map[string]Record{}}
	b.triggers = &triggerService{backend: b}
	run := &Record{ID: "queued", Trigger: "clock", State: "waiting"}
	if err := p.save(run, true); err != nil {
		t.Fatal(err)
	}
	syncErr := errors.New("sync failed")
	// The first clear unlinks the file. The second finds it already gone.
	for _, want := range []error{syncErr, nil} {
		frame, _ := json.Marshal(run)
		b.publish(runSummary(run), frame)
		changed := b.active[run.ID].changed
		err := b.triggers.clear(p, "clock", func(string) error { return syncErr })
		if !errors.Is(err, want) || len(b.active) != 0 || len(b.runs) != 0 {
			t.Fatalf("clear: %v, %v, %v", b.active, b.runs, err)
		}
		select {
		case <-changed:
		default:
			t.Fatal("follower did not wake")
		}
	}
}

func TestTriggerClearWhileFollowing(t *testing.T) {
	p := project(t, nil)
	b := &backend{active: map[string]*activeRun{}}
	b.triggers = &triggerService{backend: b}
	p.publish = b.publish
	run := &Record{ID: "queued", Trigger: "clock", State: "waiting"}
	e := execution{project: p, root: run}
	if err := e.update(run, nil, true, func() {}); err != nil {
		t.Fatal(err)
	}
	frames := 0
	err := b.followRun(t.Context(), p, run.ID, func(frame any) error {
		frames++
		var record Record
		if err := json.Unmarshal(frame.(json.RawMessage), &record); err != nil {
			return err
		}
		if record.State != "waiting" {
			t.Fatalf("unexpected frame: %+v", record)
		}
		return b.clearTrigger(p, run.Trigger)
	})
	if frames != 1 || !errors.Is(err, os.ErrNotExist) || !strings.HasPrefix(err.Error(), `run "queued" not found`) {
		t.Fatalf("cleared follower: %d frames, %v", frames, err)
	}
}

func TestTriggerQueue(t *testing.T) {
	entered := make(chan struct{}, 8)
	release := make(chan struct{})
	var active, maximum atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := active.Add(1)
		defer active.Add(-1)
		for old := maximum.Load(); n > old && !maximum.CompareAndSwap(old, n); old = maximum.Load() {
		}
		entered <- struct{}{}
		select {
		case <-release:
			io.WriteString(w, "ok")
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	job := func(divisor int) string {
		return fmt.Sprintf("inputs: {text: text}\nsteps:\n  gate: {use: http.get, in: {url: %s}}\n  divide: {use: number.divide, in: {a: 1, b: %d}, after: [gate]}\n  upper: {use: text.upper, in: {text: =inputs.text}, after: [divide]}\noutputs: {text: =upper.text}", server.URL, divisor)
	}
	p := fileProject(t, map[string]string{"job.flow": job(0)})
	client := runningBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0.002}, "job", Values{"text": "=event.time"}))
	row := waitTrigger(t, client, name, func(row Trigger) bool { return row.State == "off" })
	if row.Waiting != 0 || row.Current != nil {
		t.Fatalf("new trigger is not off and empty: %+v", row)
	}
	request(t, client, "trigger on", name)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("trigger did not start its first run")
	}
	row = waitTrigger(t, client, name, func(row Trigger) bool { return row.Current != nil && row.Waiting >= 2 })
	first := row.Current.ID
	request(t, client, "trigger off", name)
	waiting := waitTrigger(t, client, name, func(row Trigger) bool { return row.State == "off" }).Waiting
	request(t, client, "trigger on", name)
	waitTrigger(t, client, name, func(row Trigger) bool { return row.Waiting > waiting })
	request(t, client, "trigger off", name)
	runs, err := p.Runs()
	if err != nil {
		t.Fatal(err)
	}
	var queued []Record
	for i := len(runs) - 1; i >= 0; i-- {
		if runs[i].Trigger == name && runs[i].ID != first && !runs[i].Started.IsZero() {
			t.Fatalf("off then on overlapped the current run: %+v", runs[i])
		}
		if runs[i].Trigger == name && runs[i].pending() {
			queued = append(queued, runs[i])
		}
	}
	if len(queued) < 2 {
		t.Fatal("off discarded accepted events")
	}
	for _, id := range []string{first, queued[0].ID} {
		err := client.Call(t.Context(), "runs remove", []any{[]string{id}}, func(json.RawMessage) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "cannot remove active run") {
			t.Fatalf("expected off trigger's running and queued events to be protected: %v", err)
		}
	}
	// The started run keeps its definition; queued runs check the new definition.
	writeFiles(t, p.dir, map[string]string{"job.flow": job(1)})
	release <- struct{}{}
	frames := request(t, client, "runs follow", first)
	var failed Record
	json.Unmarshal(frames[len(frames)-1], &failed)
	if failed.State != "failed" || !strings.Contains(failed.Error, "non-zero divisor") {
		t.Fatalf("first run did not fail as checked: %+v", failed)
	}
	row = waitTrigger(t, client, name, func(row Trigger) bool { return row.Current == nil })
	if row.State != "off" || row.Waiting != len(queued) || (row.LastFailure == nil || row.LastFailure.ID != first) {
		t.Fatalf("off did not retain the queue and failure: %+v", row)
	}
	request(t, client, "trigger on", name)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("queued event did not resume")
	}
	request(t, client, "trigger off", name)
	row = waitTrigger(t, client, name, func(row Trigger) bool { return row.Current != nil })
	if row.Current.ID != queued[0].ID {
		t.Fatalf("queue ran out of order: got %s, want %s", row.Current.ID, queued[0].ID)
	}
	request(t, client, "trigger clear", name)
	row = waitTrigger(t, client, name, func(row Trigger) bool { return row.Waiting == 0 })
	if row.Current.ID != queued[0].ID {
		t.Fatal("clear stopped the current run")
	}
	release <- struct{}{}
	frames = request(t, client, "runs follow", queued[0].ID)
	var done Record
	json.Unmarshal(frames[len(frames)-1], &done)
	if done.State != "done" || done.Inputs["text"] != queued[0].Inputs["text"] || done.Outputs["text"] != strings.ToUpper(queued[0].Inputs["text"].(string)) || done.Started.Before(failed.Finished) || maximum.Load() != 1 {
		t.Fatalf("run after failure/order/overlap: %+v; maximum active %d", done, maximum.Load())
	}
	request(t, client, "trigger remove", name)
	if data := string(request(t, client, "trigger list")[0]); data != "[]" {
		t.Fatalf("remove left a trigger: %s", data)
	}
}

func TestTriggerContinuesAfterRunRemoval(t *testing.T) {
	p := project(t, nil)
	client := runningBackend(t, p.dir)
	flow := triggerFlow("schedule.every", Values{"interval": 0.3}, "text.upper", Values{"text": "=event.time"})
	flow.Doc = "  Morning digest  "
	name := addTestTrigger(t, client, flow)
	request(t, client, "trigger on", name)
	var removed time.Time
	for i := range 3 {
		row := waitTrigger(t, client, name, func(row Trigger) bool {
			return row.Error != "" || row.Last != nil && row.Last.Created.After(removed)
		})
		if row.Error != "" || row.State != "on" || row.Last == nil || row.Last.State != "done" || row.Workflow.Doc != "Morning digest" {
			t.Fatalf("watcher after %d removals: %+v", i, row)
		}
		request(t, client, "runs remove", []string{row.Last.ID})
		removed = time.Now()
	}
	request(t, client, "trigger off", name)
	flow.Doc = " \t "
	blank := addTestTrigger(t, client, flow)
	data, err := os.ReadFile(filepath.Join(p.dir, "triggers", blank+".flow"))
	if err != nil || strings.Contains(string(data), "doc:") {
		t.Fatalf("blank trigger note: %s, %v", data, err)
	}
}

func TestTriggerListNewestPerTrigger(t *testing.T) {
	p := project(t, nil)
	b := &backend{triggers: &triggerService{}}
	flow := triggerFlow("schedule.every", Values{"interval": 1.0}, "text.upper", Values{"text": "hi"})
	a, err := b.addTrigger(p, flow)
	if err != nil {
		t.Fatal(err)
	}
	bName, err := b.addTrigger(p, flow)
	if err != nil {
		t.Fatal(err)
	}
	for i, r := range []Record{
		{ID: "old", Trigger: a, State: "failed"}, {ID: "other", Trigger: bName, State: "failed"},
		{ID: "failure", Trigger: a, State: "interrupted"}, {ID: "recent", Trigger: a, State: "done"},
		{ID: "current", Trigger: a, State: "running"}, {ID: "queued", Trigger: a, State: "waiting"},
	} {
		r.Created = time.Unix(int64(i), 0)
		if err := p.save(&r, false); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := b.triggerList(p)
	if err != nil || len(rows) != 2 {
		t.Fatalf("trigger list: %+v, %v", rows, err)
	}
	if rows[0].Waiting != 1 || rows[0].Current.ID != "current" || rows[0].Last.ID != "recent" || rows[0].LastFailure.ID != "failure" ||
		rows[1].Waiting != 0 || rows[1].Current != nil || rows[1].Last.ID != "other" || rows[1].LastFailure.ID != "other" {
		t.Fatalf("trigger summaries: %+v", rows)
	}
}

func TestTriggerRestart(t *testing.T) {
	p := fileProject(t, map[string]string{"upper.flow": "inputs: {text: text}\nsteps: {u: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =u.text}"})
	client, stop := startBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0.02}, "upper", Values{"text": "=event.time"}))
	stop()
	queued := newRun(Definition{Name: "upper"}, Values{"text": "hi"}, "")
	queued.Trigger, queued.Created = name, time.Now().Add(time.Hour).UTC()
	if err := p.save(queued, true); err != nil {
		t.Fatal(err)
	}
	started := newRun(Definition{Name: "file.write"}, Values{"path": "marker", "text": "bad"}, "")
	started.Trigger, started.Started = name, time.Now().UTC()
	if err := p.save(started, true); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(map[string]bool{name: true})
	if err := writeFile(filepath.Join(p.dir, ".inode", "triggers.json"), data, 0600, true); err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	client, stop = startBackend(t, p.dir)
	frames := request(t, client, "runs follow", queued.ID)
	var done Record
	json.Unmarshal(frames[len(frames)-1], &done)
	if done.State != "done" || done.Outputs["text"] != "HI" || done.ID != queued.ID {
		t.Fatalf("accepted event did not run after restart: %+v", done)
	}
	waitTrigger(t, client, name, func(row Trigger) bool {
		return row.Last != nil && row.Last.ID != queued.ID && row.Last.ID != started.ID
	})
	request(t, client, "trigger off", name)
	stop()
	client = runningBackend(t, p.dir)
	runs, err := p.Runs()
	if err != nil {
		t.Fatal(err)
	}
	hi := 0
	for _, run := range runs {
		if run.Inputs["text"] == "hi" {
			hi++
			if run.ID != queued.ID || !run.Finished.Equal(done.Finished) {
				t.Fatal("queued run was replayed")
			}
		} else if run.Node == "upper" {
			at, err := time.Parse(time.RFC3339Nano, run.Inputs["text"].(string))
			if err != nil || at.Before(before) || !run.Created.After(queued.Created) {
				t.Fatalf("replayed a missed schedule time: %+v", run)
			}
		}
	}
	if hi != 1 {
		t.Fatalf("accepted event ran %d times", hi)
	}
	old, err := p.ShowRun(started.ID)
	if err != nil || old.State != "interrupted" {
		t.Fatalf("started record was not interrupted: %+v, %v", old, err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "marker")); !os.IsNotExist(err) {
		t.Fatal("replayed a started outside action")
	}
}

func TestTriggerCheckerAndCopy(t *testing.T) {
	p := project(t, nil)
	client := runningBackend(t, p.dir)
	valid := triggerFlow("schedule.every", Values{"interval": 0.002}, "text.upper", Values{"text": "=event.time"})
	for _, flow := range []Workflow{
		triggerFlow("absent", Values{}, "text.upper", Values{"text": "hi"}),
		triggerFlow("schedule.every", Values{}, "text.upper", Values{"text": "hi"}),
		triggerFlow("schedule.every", Values{"interval": "bad"}, "text.upper", Values{"text": "hi"}),
		triggerFlow("schedule.every", Values{"interval": 0.002}, "text.upper", Values{"text": "=event.missing"}),
		triggerFlow("schedule.every", Values{"interval": 0.002}, "number.add", Values{"a": "=event.time", "b": 1}),
		triggerFlow("text.upper", Values{"text": "hi"}, "text.upper", Values{"text": "=event.text"}),
	} {
		if err := client.Call(t.Context(), "trigger add", []any{flow}, func(json.RawMessage) error { return nil }); err == nil {
			t.Fatalf("invalid trigger accepted: %+v", flow)
		}
	}
	name := addTestTrigger(t, client, valid)
	missingAfter := triggerFlow("schedule.every", Values{"interval": 0.002}, "text.upper", Values{"text": "hi"})
	step := missingAfter.Steps["run"]
	step.After = nil
	missingAfter.Steps["run"] = step
	if err := client.Call(t.Context(), "trigger add", []any{missingAfter}, func(json.RawMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "after") {
		t.Fatalf("missing event dependency: %v", err)
	}
	path, _ := p.triggerFile(name)
	var saved Workflow
	if err := readYAML(path, &saved); err != nil || saved.Steps["event"].Use.Name != "schedule.every" {
		t.Fatalf("trigger file did not reopen: %+v, %v", saved, err)
	}
	var raw Values
	if err := readYAML(path, &raw); err != nil || len(raw) != 1 || len(saved.Steps["run"].After) != 1 {
		t.Fatalf("trigger file contains extra fields or dependencies: %+v, %v", raw, err)
	}
	request(t, client, "trigger on", name)
	copy := fileProject(t, nil)
	if err := os.CopyFS(filepath.Join(copy.dir, "triggers"), os.DirFS(filepath.Join(p.dir, "triggers"))); err != nil {
		t.Fatal(err)
	}
	other := runningBackend(t, copy.dir)
	row := waitTrigger(t, other, name, func(row Trigger) bool { return row.State == "off" })
	if row.Current != nil || row.Waiting != 0 {
		t.Fatalf("copied project activated a trigger: %+v", row)
	}
	request(t, client, "trigger off", name)
}

func TestTriggerQueuedCheckFailure(t *testing.T) {
	p := fileProject(t, map[string]string{"bad.flow": "outputs: {text: hi}"})
	client, stop := startBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0.02}, "text.upper", Values{"text": "=event.time"}))
	stop()
	first := newRun(Definition{Name: "missing"}, Values{}, "")
	bad := newRun(Definition{Name: "bad"}, Values{}, "")
	second := newRun(Definition{Name: "text.upper"}, Values{"text": "hi"}, "")
	for _, record := range []*Record{first, bad, second} {
		record.Trigger = name
		if err := p.save(record, true); err != nil {
			t.Fatal(err)
		}
	}
	writeFiles(t, p.dir, map[string]string{"bad.flow": "inputs: {text: nonexistent}"})
	data, _ := json.Marshal(map[string]bool{name: true})
	if err := writeFile(filepath.Join(p.dir, ".inode", "triggers.json"), data, 0600, true); err != nil {
		t.Fatal(err)
	}
	client = runningBackend(t, p.dir)
	frames := request(t, client, "runs follow", second.ID)
	var done Record
	json.Unmarshal(frames[len(frames)-1], &done)
	failed, err := p.ShowRun(first.ID)
	if err != nil || failed.State != "failed" || !strings.Contains(failed.Error, "unknown node") || done.State != "done" || done.Outputs["text"] != "HI" {
		t.Fatalf("check failure stopped the queue: %+v, %+v, %v", failed, done, err)
	}
	invalid, err := p.ShowRun(bad.ID)
	if err != nil || invalid.State != "failed" || !strings.Contains(invalid.Error, "unsupported type") {
		t.Fatalf("unparseable definition stopped the queue: %+v, %v", invalid, err)
	}
	request(t, client, "trigger off", name)
}

func TestFolderTriggerAndWatchCancellation(t *testing.T) {
	interval := folderInterval
	folderInterval = time.Millisecond
	t.Cleanup(func() { folderInterval = interval })
	p := fileProject(t, map[string]string{"in/old": "hi"})
	client := runningBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("folder.new_file", Values{"path": "in"}, "text.upper", Values{"text": "=event.name"}))
	request(t, client, "trigger on", name)
	writeFiles(t, p.dir, map[string]string{"in/yo": "hi"})
	row := waitTrigger(t, client, name, func(row Trigger) bool { return row.Last != nil })
	request(t, client, "trigger off", name)
	run, err := p.ShowRun(row.Last.ID)
	if err != nil || run.Inputs["text"] != "yo" || run.Outputs["text"] != "YO" {
		t.Fatalf("folder event: %+v, %v", run, err)
	}
	runs, _ := p.Runs()
	if len(runs) != 1 {
		t.Fatalf("existing files were emitted: %+v", runs)
	}
	for _, test := range []struct {
		name   string
		inputs Values
	}{
		{"schedule.every", Values{"interval": 60}}, {"schedule.daily", Values{"at": "08:00"}}, {"folder.new_file", Values{"path": "in"}},
	} {
		ctx, cancel := context.WithCancel(t.Context())
		node := p.nodes[test.name]
		data, _ := normalise(test.inputs)
		listen, err := node.watch(ctx, data.(Values))
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- listen(func(Values) error { return nil }) }()
		cancel()
		select {
		case err := <-done:
			if err != context.Canceled {
				t.Fatalf("%s: %v", test.name, err)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s did not stop promptly", test.name)
		}
	}
	run, err = p.Start(t.Context(), "schedule.every", Values{"interval": 0.001})
	if err != nil || run.State != "done" || run.Outputs["time"] == nil {
		t.Fatalf("kind did not run as an ordinary node: %+v, %v", run, err)
	}
}

func TestTriggerProcess(t *testing.T) {
	if dir := os.Getenv("INODE_TRIGGER_PROCESS"); dir != "" {
		if err := Serve(context.Background(), dir); err != nil {
			t.Fatal(err)
		}
	} else {
		t.Skip("backend subprocess")
	}
}

func TestTriggerProcessCrash(t *testing.T) {
	entered := make(chan int32, 32)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		select {
		case entered <- n:
		case <-r.Context().Done():
			return
		}
		if n == 1 {
			<-r.Context().Done()
		} else {
			io.WriteString(w, "ok")
		}
	}))
	t.Cleanup(server.Close)
	p := fileProject(t, map[string]string{"job.flow": "inputs: {text: text}\nsteps: {gate: {use: http.get, in: {url: " + server.URL + "}}}\noutputs: {text: =inputs.text}"})
	cmd := exec.Command(os.Args[0], "-test.run=^TestTriggerProcess$")
	cmd.Env = append(os.Environ(), "INODE_TRIGGER_PROCESS="+p.dir)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	})
	var client *Client
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(time.Millisecond)
	defer tick.Stop()
	for client == nil {
		client, _, _ = Connect(t.Context(), p.dir, false)
		if client == nil {
			select {
			case <-tick.C:
			case <-deadline:
				t.Fatal("backend subprocess did not start")
			}
		}
	}
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0.005}, "job", Values{"text": "=event.time"}))
	request(t, client, "trigger on", name)
	select {
	case <-entered:
	case <-deadline:
		t.Fatal("subprocess run did not start")
	}
	row := waitTrigger(t, client, name, func(row Trigger) bool { return row.Current != nil && row.Waiting > 0 })
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	cmd.Wait()
	runs, err := p.Runs()
	if err != nil {
		t.Fatal(err)
	}
	var queued Record
	for i := len(runs) - 1; i >= 0; i-- {
		if runs[i].pending() {
			queued = runs[i]
			break
		}
	}
	if queued.ID == "" {
		t.Fatal("crash lost the accepted event")
	}
	client = runningBackend(t, p.dir)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("accepted event did not resume after process crash")
	}
	request(t, client, "trigger off", name)
	frames := request(t, client, "runs follow", queued.ID)
	var done Record
	json.Unmarshal(frames[len(frames)-1], &done)
	old, err := p.ShowRun(row.Current.ID)
	if err != nil || old.State != "interrupted" || done.State != "done" || done.Outputs["text"] != queued.Inputs["text"] {
		t.Fatalf("crash recovery: old=%+v, queued=%+v, error=%v", old, done, err)
	}
	runs, err = p.Runs()
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, run := range runs {
		if run.Inputs["text"] == queued.Inputs["text"] {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("accepted event became %d runs", count)
	}
}

func TestTriggerCatalogLockOrderNoDeadlock(t *testing.T) {
	p := fileProject(t, map[string]string{
		"job.flow": "inputs: {text: text}\nsteps: {u: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =u.text}\n",
	})
	client := runningBackend(t, p.dir)
	var wg sync.WaitGroup
	errs := make(chan error, 2)

	wg.Add(1)
	go func() {
		defer wg.Done()
		flow := triggerFlow("schedule.every", Values{"interval": 0.005}, "job", Values{"text": "=event.time"})
		for range 12 {
			var name string
			if err := client.Call(t.Context(), "trigger add", []any{flow}, func(data json.RawMessage) error { return json.Unmarshal(data, &name) }); err != nil {
				errs <- err
				return
			}
			if err := client.Call(t.Context(), "trigger on", []any{name}, func(json.RawMessage) error { return nil }); err != nil {
				errs <- err
				return
			}
			time.Sleep(15 * time.Millisecond)
			if err := client.Call(t.Context(), "trigger remove", []any{name}, func(json.RawMessage) error { return nil }); err != nil {
				errs <- err
				return
			}
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 20 {
			var node Node
			if err := client.Call(t.Context(), "show", []any{"job"}, func(data json.RawMessage) error { return json.Unmarshal(data, &node) }); err != nil {
				errs <- err
				return
			}
			draft := Workflow{
				Inputs:  node.Inputs,
				Steps:   map[string]Step{"u": {Use: Definition{Name: "text.upper"}, In: Values{"text": "=inputs.text"}}},
				Outputs: Values{"text": "=u.text"},
			}
			if err := client.Call(t.Context(), "save", []any{"job", node.Version, draft}, func(json.RawMessage) error { return nil }); err != nil {
				errs <- err
				return
			}
			if err := client.Call(t.Context(), "trigger list", nil, func(json.RawMessage) error { return nil }); err != nil {
				errs <- err
				return
			}
		}
	}()

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("deadlock or stall under concurrent trigger add/remove/save/list")
	}
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent trigger/catalog op failed: %v", err)
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		request(t, client, "stop")
	}()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("backend stop hung after concurrent trigger stress test")
	}
}

func TestTriggerResumeDuringCompletionNoRace(t *testing.T) {
	entered := make(chan struct{}, 16)
	release := make(chan struct{}, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		select {
		case <-release:
			io.WriteString(w, "ok")
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	p := fileProject(t, map[string]string{
		"job.flow": "inputs: {text: text}\nsteps:\n  g: {use: http.get, in: {url: " + server.URL + "}}\noutputs: {text: =g.body}\n",
	})
	client := runningBackend(t, p.dir)
	name := addTestTrigger(t, client, triggerFlow("schedule.every", Values{"interval": 0.005}, "job", Values{"text": "=event.time"}))
	request(t, client, "trigger on", name)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("trigger run did not start")
	}
	waitTrigger(t, client, name, func(row Trigger) bool { return row.Current != nil && row.Waiting >= 1 })
	for range 12 {
		request(t, client, "trigger off", name)
		select {
		case release <- struct{}{}:
		default:
		}
		request(t, client, "trigger on", name)
	}
	close(release)
	request(t, client, "trigger off", name)
	request(t, client, "stop")
}

func TestTriggerCancelDuringCatalogContention(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	p := fileProject(t, map[string]string{
		"job.flow": "steps:\n  w: {use: file.write, in: {path: " + marker + ", text: ran}}\noutputs: {path: =w.path}\n",
	})
	bCtx, bCancel := context.WithCancel(t.Context())
	defer bCancel()
	b := &backend{
		dir:     p.dir,
		ctx:     bCtx,
		cancel:  bCancel,
		offline: make(chan struct{}),
		active:  map[string]*activeRun{},
	}
	b.host = &pluginHost{ctx: bCtx, processes: map[string]*pluginProcess{}}
	defer b.host.close()
	b.triggers = &triggerService{backend: b, on: map[string]bool{}, active: map[string]*triggerActivation{}}
	p.publish = b.publish

	record := newRun(Definition{Name: "job"}, Values{}, "job")
	record.Trigger = "t1"
	e := execution{project: p, root: record}
	if err := e.update(record, nil, true, func() {}); err != nil {
		t.Fatal(err)
	}

	actCtx, actCancel := context.WithCancel(bCtx)
	entry := &triggerActivation{cancel: actCancel}
	b.triggers.active["t1"] = entry
	wake := make(chan struct{}, 1)

	b.catalog.Lock()
	errCh := make(chan error, 1)
	go func() {
		errCh <- b.triggers.loop(actCtx, entry, "t1", wake)
	}()
	time.Sleep(25 * time.Millisecond)
	// Cancel activation context while leaving entry in s.active (listener failure path).
	actCancel()
	b.catalog.Unlock()

	select {
	case err := <-errCh:
		if err != context.Canceled {
			t.Fatalf("expected context.Canceled from canceled loop, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("trigger loop did not exit after cancel")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("canceled trigger still started queued run: %v", err)
	}
	stored, err := p.ShowRun(record.ID)
	if err != nil || stored.State != "waiting" || !stored.Started.IsZero() {
		t.Fatalf("queued run should remain waiting: %+v, %v", stored, err)
	}

	// Re-enabling starts and completes the queued run cleanly.
	actCtx2, actCancel2 := context.WithCancel(bCtx)
	defer actCancel2()
	entry2 := &triggerActivation{cancel: actCancel2}
	b.triggers.mu.Lock()
	b.triggers.active["t1"] = entry2
	b.triggers.mu.Unlock()
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- b.triggers.loop(actCtx2, entry2, "t1", wake)
	}()
	deadline := time.After(3 * time.Second)
	for {
		done, err := p.ShowRun(record.ID)
		if err != nil {
			t.Fatal(err)
		}
		if done.State == "done" {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("re-enabled trigger did not finish queued run: %+v", done)
		default:
			time.Sleep(10 * time.Millisecond)
		}
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("re-enabled trigger did not write marker: %v", err)
	}
	actCancel2()
	<-loopDone
	b.wg.Wait()
}

func TestTriggerDamagedQueueHead(t *testing.T) {
	for _, damage := range []string{"missing", "corrupt"} {
		t.Run(damage, func(t *testing.T) {
			p := project(t, nil)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			b := &backend{dir: p.dir, ctx: ctx, active: map[string]*activeRun{}, runs: map[string]Record{}}
			b.watcher = newProjectWatcher(ctx, p.dir, nil)
			events, initial, _ := b.watcher.subscribe()
			defer b.watcher.unsubscribe(events)
			entry := &triggerActivation{cancel: cancel}
			s := &triggerService{backend: b, active: map[string]*triggerActivation{"clock": entry}}
			b.triggers = s
			p.publish = b.publish
			prior := &Record{ID: "prior", Trigger: "clock", State: "running", Started: time.Now().UTC()}
			e := execution{project: p, root: prior}
			if err := e.update(prior, nil, false, func() {}); err != nil {
				t.Fatal(err)
			}
			for i, id := range []string{"first", "second"} {
				r := &Record{ID: id, Trigger: "clock", State: "waiting", Node: "text.upper", Inputs: Values{"text": id}, Created: prior.Started.Add(time.Duration(i+1) * time.Second)}
				frame, err := p.saveFrame(r, true)
				if err != nil {
					t.Fatal(err)
				}
				b.publish(runSummary(r), frame)
			}
			changed := b.active["first"].changed
			done := make(chan error, 1)
			go func() { done <- s.loop(ctx, entry, "clock", nil) }()
			if damage == "missing" {
				if err := os.Remove(p.runFile("first")); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(p.runFile("first"), []byte("{"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := e.update(prior, nil, false, func() { prior.State = "done"; prior.Finished = time.Now().UTC() }); err != nil {
				t.Fatal(err)
			}
			if err := b.followRun(ctx, p, "second", func(any) error { return nil }); err != nil {
				t.Fatal(err)
			}
			cancel()
			if err := <-done; err != context.Canceled {
				t.Fatalf("activation ended: %v", err)
			}
			b.wg.Wait()
			// Three initial summaries, prior completion, retired head,
			// then second running and done.
			if got := watchEvent(t, events); got.Runs != initial.Runs+7 || got.Revision != initial.Revision {
				t.Fatalf("queue transitions: %+v", got)
			}
			select {
			case <-changed:
			default:
				t.Fatal("head follower did not wake")
			}
			second, err := p.ShowRun("second")
			if err != nil || second.State != "done" || second.Outputs["text"] != "SECOND" {
				t.Fatalf("second event: %+v, %v", second, err)
			}
			first, exists := b.runs["first"]
			if b.active["first"] != nil || exists != (damage == "corrupt") || exists && (first.State != "corrupt" || first.Error == "") {
				t.Fatalf("damaged head: %+v", first)
			}
		})
	}
}
