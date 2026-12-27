package inode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func runningBackend(t *testing.T, dir string) *Client {
	client, _ := startBackend(t, dir)
	return client
}

func startBackend(t *testing.T, dir string) (*Client, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	var serveErr error
	go func() { serveErr = Serve(ctx, dir); close(done) }()
	stopBackend := func() {
		stopCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if client, _, err := Connect(stopCtx, dir, false); err == nil {
			client.Call(stopCtx, "stop", nil, func(json.RawMessage) error { return nil })
		}
		cancel()
		select {
		case <-done:
			if serveErr != nil {
				t.Error(serveErr)
			}
		case <-stopCtx.Done():
			t.Error("backend did not stop")
		}
	}
	t.Cleanup(stopBackend)
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		if client, _, err := Connect(ctx, dir, false); err == nil {
			return client, stopBackend
		}
		select {
		case <-done:
			t.Fatalf("backend failed: %v", serveErr)
		case <-deadline:
			t.Fatal("backend did not start")
		case <-tick.C:
		}
	}
}

func request(t *testing.T, client *Client, name string, args ...any) []json.RawMessage {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var results []json.RawMessage
	if err := client.Call(ctx, name, args, func(data json.RawMessage) error { results = append(results, data); return nil }); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return results
}

func TestHelp(t *testing.T) {
	text, err := os.ReadFile("docs/tutorial.md")
	if err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, t.TempDir())
	before := Adapters
	t.Cleanup(func() { Adapters = before })
	for _, test := range []struct {
		adapters []Adapter
		labels   []string
	}{
		{nil, []string{}},
		{[]Adapter{{Label: "Example source"}, {Label: "Another source"}}, []string{"Example source", "Another source"}},
	} {
		Adapters = test.adapters
		var received struct {
			Tutorial string
			Sources  []string
		}
		if err := json.Unmarshal(request(t, client, "help")[0], &received); err != nil {
			t.Fatal(err)
		}
		if received.Tutorial != string(text) || received.Tutorial != Help() || received.Sources == nil || !slices.Equal(received.Sources, test.labels) {
			t.Fatalf("help must carry the embedded tutorial and registered source labels: %+v", received)
		}
	}
}

func TestStopWithUnusedConnection(t *testing.T) {
	var unused net.Conn
	// Keep the connection open until the fixture has checked shutdown.
	t.Cleanup(func() {
		if unused != nil {
			unused.Close()
		}
	})
	client := runningBackend(t, t.TempDir())
	var err error
	unused, err = net.Dial("tcp", client.Address)
	if err != nil {
		t.Fatal(err)
	}
	request(t, client, "nodes")
	request(t, client, "stop")
}

func TestBackendOperations(t *testing.T) {
	p := fileProject(t, map[string]string{
		"upper.flow": "inputs: {text: text}\nsteps: {upper: {use: text.upper, in: {text: =inputs.text}}}\noutputs: {text: =upper.text}",
		"bad.flow":   "steps: {bad: {use: absent}}",
	})
	client := runningBackend(t, p.dir)
	if err := Serve(context.Background(), p.dir); err == nil || !strings.Contains(err.Error(), "already holds") {
		t.Fatalf("second backend: %v", err)
	}
	if nodes := string(request(t, client, "nodes")[0]); !strings.Contains(nodes, `"name":"upper"`) {
		t.Fatal(nodes)
	}
	if node := string(request(t, client, "show", "upper")[0]); !strings.Contains(node, `"no_outside_effect":true`) {
		t.Fatal(node)
	}
	for _, name := range []string{"upper", "bad"} {
		var report CheckReport
		if err := json.Unmarshal(request(t, client, "check", name)[0], &report); err != nil || (len(report.Problems) == 0) != (name == "upper") {
			t.Fatalf("check %s: %+v, %v", name, report, err)
		}
	}
	var id string
	if err := json.Unmarshal(request(t, client, "run", "upper", Values{"text": "hi"}, "", "")[0], &id); err != nil {
		t.Fatal(err)
	}
	frames := request(t, client, "runs follow", id)
	var run Record
	if err := json.Unmarshal(frames[len(frames)-1], &run); err != nil || run.State != "done" || run.Outputs["text"] != "HI" {
		t.Fatalf("run: %+v, %v", run, err)
	}
	request(t, client, "runs stop", id)
	if rows := string(request(t, client, "runs")[0]); !strings.Contains(rows, id) {
		t.Fatal(rows)
	}
	if row := string(request(t, client, "runs show", id)[0]); !strings.Contains(row, id) {
		t.Fatal(row)
	}
	writeFiles(t, p.dir, map[string]string{"upper.flow": "outputs: {text: changed}"})
	if node := string(request(t, client, "show", "upper")[0]); !strings.Contains(node, "changed") {
		t.Fatal("request used an old workflow definition")
	}
	var disclosure string
	for _, data := range request(t, client, "add", pluginFolder(t)) {
		disclosure += string(data)
	}
	if !strings.Contains(disclosure, "Reads and writes") {
		t.Fatal("access disclosure not returned")
	}
	var plugins []Plugin
	if err := json.Unmarshal(request(t, client, "plugins")[0], &plugins); err != nil || len(plugins) != 1 || plugins[0].State != "installed" {
		t.Fatalf("plugins: %+v, %v", plugins, err)
	}
	if plugins[0].Doc != "Add a short greeting" || !slices.Equal(plugins[0].Accesses, []string{"Reads and writes its own greeting file."}) {
		t.Fatalf("plugin description missing from list: %+v", plugins[0])
	}
	request(t, client, "remove", "tiny")
	if data := string(request(t, client, "plugins")[0]); data != "null" && data != "[]" {
		t.Fatal(data)
	}
	for _, test := range []struct {
		op   string
		args []any
	}{
		{"absent", nil}, {"show", nil}, {"show", []any{2}}, {"run", []any{"upper", Values{"extra": 1}, "", ""}},
		{"runs show", []any{"absent"}}, {"runs stop", []any{"absent"}}, {"runs follow", []any{"absent"}}, {"runs again", []any{"absent"}},
	} {
		if err := client.Call(context.Background(), test.op, test.args, func(json.RawMessage) error { return nil }); err == nil {
			t.Fatalf("invalid request succeeded: %+v", test)
		}
	}
	writeFiles(t, p.dir, map[string]string{"plugins": "["})
	request(t, client, "stop")
}

func TestShowRunMismatchedID(t *testing.T) {
	p := project(t, nil)
	writeFiles(t, p.dir, map[string]string{
		".inode/runs/old.json": `{"id":"recent","state":"done"}`,
	})
	const want = `run file "old" contains mismatched id "recent"`
	if run, err := p.ShowRun("old"); run != nil || err == nil || err.Error() != want {
		t.Fatalf("show mismatched run: %+v, %v", run, err)
	}
	if runs, err := p.Runs(); err != nil || len(runs) != 1 || runs[0].ID != "old" || runs[0].State != "corrupt" || runs[0].Error != want {
		t.Fatalf("list mismatched run: %+v, %v", runs, err)
	}
}

func TestShowRunMissing(t *testing.T) {
	p := project(t, nil)
	if _, err := p.ShowRun("gone"); !errors.Is(err, os.ErrNotExist) || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("missing run: %v", err)
	}
	if err := p.save(&Record{ID: "kept", State: "done"}, false); err != nil {
		t.Fatal(err)
	}
	// A dangling entry deterministically simulates a file gone by the time it is read.
	if err := os.Symlink("missing", p.runFile("vanished")); err != nil {
		t.Fatal(err)
	}
	if runs, err := p.Runs(); err != nil || len(runs) != 1 || runs[0].ID != "kept" {
		t.Fatalf("runs with a vanished entry: %+v, %v", runs, err)
	}
	if err := os.WriteFile(p.runFile("broken"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if runs, err := p.Runs(); err != nil || len(runs) != 2 || runs[0].ID != "broken" || runs[0].State != "corrupt" || runs[0].Created.IsZero() {
		t.Fatalf("broken record was treated as missing: %+v, %v", runs, err)
	}
}

func TestCorruptRunStartup(t *testing.T) {
	files := map[string]string{
		".inode/runs/zone.json":       `{"id":"zone","state":"waiting","trigger":"clock","created":"2026-01-01T00:00:00+24:00"}`,
		".inode/runs/childzone.json":  `{"id":"childzone","state":"running","steps":{"x":{"state":"running","started":"2026-01-01T00:00:00+24:00"}}}`,
		".inode/runs/finishzone.json": `{"id":"finishzone","state":"done","finished":"2026-01-01T00:00:00+24:00"}`,
		".inode/runs/broken.json":     "{",
		".inode/runs/wrong.json":      `{"id":"good","state":"done"}`,
		".inode/runs/null.json":       `{"id":"null","state":"running","steps":{"x":null}}`,
		".inode/runs/deep.json":       `{"id":"deep","state":"running","steps":{"x":{"state":"waiting","steps":{"y":null}}}}`,
		".inode/runs/empty.json":      `{"id":"empty"}`,
		".inode/runs/unknown.json":    `{"id":"unknown","state":"invented"}`,
		".inode/runs/child.json":      `{"id":"child","state":"done","steps":{"x":{"state":"bogus"}}}`,
		".inode/runs/finished.json":   `{"id":"finished","state":"waiting","trigger":"clock","finished":"2026-01-01T00:00:00Z"}`,
		".inode/runs/badchild.json":   `{"id":"badchild","state":"done","steps":{"x":{"state":"running","finished":"2026-01-01T00:00:00Z"}}}`,
		".inode/runs/good.json":       `{"id":"good","state":"running","node":"work"}`,
	}
	p := fileProject(t, files)
	writeFiles(t, p.dir, map[string]string{".inode/runs/.json": "{}"})
	if err := syscall.Mkfifo(p.runFile("fifo"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("fifo.json", p.runFile("alias")); err != nil {
		t.Fatal(err)
	}
	client := runningBackend(t, p.dir)
	var runs []Record
	if err := json.Unmarshal(request(t, client, "runs")[0], &runs); err != nil || len(runs) != len(files)+2 {
		t.Fatalf("startup: %+v, %v", runs, err)
	}
	if got := string(request(t, client, "trigger list")[0]); got != "[]" {
		t.Fatalf("invalid waiting event was queued: %s", got)
	}
	var damaged []string
	for _, run := range runs {
		if run.ID == "good" {
			if run.State != "interrupted" {
				t.Fatalf("stale run: %+v", run)
			}
			continue
		}
		_, err := p.ShowRun(run.ID)
		if err == nil || run.State != "corrupt" || run.Error != err.Error() || run.Node != "" || run.Created.IsZero() {
			t.Fatalf("corrupt run: %+v, %v", run, err)
		}
		if run.ID == "deep" && !strings.Contains(run.Error, "x.y") {
			t.Fatal(run.Error)
		}
		err = client.Call(t.Context(), "runs show", []any{run.ID}, func(json.RawMessage) error { return nil })
		var call *CallError
		if !errors.As(err, &call) || call.Kind != "corrupt" {
			t.Fatalf("show %q: %#v", run.ID, err)
		}
		damaged = append(damaged, run.ID)
	}
	request(t, client, "runs remove", damaged)
	if remaining, err := p.Runs(); err != nil || len(remaining) != 1 || remaining[0].ID != "good" {
		t.Fatalf("remaining records: %+v, %v", remaining, err)
	}
	if err := json.Unmarshal(request(t, client, "runs")[0], &runs); err != nil || len(runs) != 1 || runs[0].ID != "good" {
		t.Fatalf("remaining summaries: %+v, %v", runs, err)
	}
}

func TestRunMissingEvictsSummary(t *testing.T) {
	p := project(t, nil)
	lookups := []struct {
		op   string
		args []any
	}{
		{"runs show", []any{"show"}}, {"runs follow", []any{"follow"}},
		{"runs again", []any{"again"}}, {"runs stop", []any{"stop"}},
		{"runs from", []any{"from", "a", false}}, {"runs remove", []any{[]string{"keep", "remove"}}},
	}
	for _, id := range []string{"show", "follow", "again", "stop", "from", "remove", "keep"} {
		if err := p.save(&Record{ID: id, State: "done"}, false); err != nil {
			t.Fatal(err)
		}
	}
	client := runningBackend(t, p.dir)
	list := func() []Record {
		t.Helper()
		var runs []Record
		if err := json.Unmarshal(request(t, client, "runs")[0], &runs); err != nil {
			t.Fatal(err)
		}
		return runs
	}
	if len(list()) != len(lookups)+1 {
		t.Fatal("missing startup summaries")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	events, done := startWatcher(t, ctx, client)
	expected := watchEvent(t, events)
	for i, lookup := range lookups {
		id := strings.TrimPrefix(lookup.op, "runs ")
		if err := os.Remove(p.runFile(id)); err != nil {
			t.Fatal(err)
		}
		err := client.Call(t.Context(), lookup.op, lookup.args, func(json.RawMessage) error { return nil })
		var call *CallError
		if !errors.As(err, &call) || call.Kind != "not_found" {
			t.Fatalf("%s: %#v", lookup.op, err)
		}
		expected.Runs++
		if got := watchEvent(t, events); got != expected {
			t.Fatalf("%s eviction: got %+v, want %+v", lookup.op, got, expected)
		}
		if runs := list(); len(runs) != len(lookups)-i || slices.ContainsFunc(runs, func(r Record) bool { return r.ID == id }) {
			t.Fatalf("%s left stale summaries: %+v", lookup.op, runs)
		}
	}
	cancel()
	<-done
	request(t, client, "runs remove", []string{"keep"})
	if runs := list(); len(runs) != 0 {
		t.Fatalf("remaining runs: %+v", runs)
	}
}

func TestRunInitialSaveFailure(t *testing.T) {
	p := fileProject(t, map[string]string{".inode/runs": "blocked"})
	b := &backend{active: map[string]*activeRun{}, runs: map[string]Record{}}
	p.publish = b.publish
	e, err := p.begin(newRun(Definition{Name: "text.upper"}, Values{"text": "hi"}, ""))
	if err == nil || e == nil || len(b.runs) != 0 || len(b.active) != 0 {
		t.Fatalf("failed first save: %v, %+v, %+v", err, b.runs, b.active)
	}
}

func TestStopPendingSaveFailure(t *testing.T) {
	for _, afterRename := range []bool{false, true} {
		p := project(t, nil)
		b := &backend{active: map[string]*activeRun{}, runs: map[string]Record{}}
		b.triggers = &triggerService{backend: b}
		waiting := &Record{ID: "event", State: "waiting", Trigger: "clock"}
		frame, err := p.saveFrame(waiting, true)
		if err != nil {
			t.Fatal(err)
		}
		b.publish(runSummary(waiting), frame)
		changed := b.active[waiting.ID].changed
		record, err := p.ShowRun(waiting.ID)
		if err != nil {
			t.Fatal(err)
		}
		failure := errors.New("sync failed")
		path := p.runFile(waiting.ID)
		err = b.stopPending(record, func(r *Record, durable bool) (json.RawMessage, error) {
			if !durable || r.State != "interrupted" || !waiting.pending() {
				t.Fatalf("stop mutated live event before durable save: %+v, %+v", r, waiting)
			}
			if afterRename {
				frame, err := p.saveFrame(r, false)
				if err != nil {
					t.Fatal(err)
				}
				// Make a follow-up read unavailable until Stop has returned.
				if err := os.Rename(path, path+".hidden"); err != nil {
					t.Fatal(err)
				}
				return frame, dirSyncError{failure}
			}
			return nil, failure
		})
		if !errors.Is(err, failure) {
			t.Fatalf("lost durability error: %v", err)
		}
		if afterRename {
			if next, changed := b.triggers.nextEvent(waiting.Trigger); next != nil || changed != nil {
				t.Fatalf("cancelled event still dispatchable: %+v", next)
			}
			if err := os.Rename(path+".hidden", path); err != nil {
				t.Fatal(err)
			}
			if err := b.stopRun(p, waiting.ID); err != nil {
				t.Fatalf("retry while off: %v", err)
			}
		}
		stored, err := p.ShowRun(waiting.ID)
		if err != nil || b.runs[waiting.ID].State != stored.State || stored.pending() == afterRename {
			t.Fatalf("after rename %v: %+v, %+v, %v", afterRename, stored, b.runs, err)
		}
		if afterRename {
			if stored.State != "interrupted" || b.active[waiting.ID] != nil {
				t.Fatalf("stop not reconciled: %+v", stored)
			}
			select {
			case <-changed:
			default:
				t.Fatal("follower missed persisted stop")
			}
		} else {
			if active := b.active[waiting.ID]; active == nil || active.changed != changed || !active.summary.pending() {
				t.Fatal("failed stop hid pending event")
			}
			if err := b.clearTrigger(p, waiting.Trigger); err != nil || len(b.runs) != 0 {
				t.Fatalf("clear after failed stop: %v, %+v", err, b.runs)
			}
		}
	}
}

func TestRunSummaries(t *testing.T) {
	p := fileProject(t, map[string]string{"triggers/clock.flow": "steps: {}"})
	r := Record{ID: "past", State: "done", Trigger: "clock", Node: "flow", Step: "s", Unsaved: true,
		Inputs: Values{"x": "large input"}, Outputs: Values{"y": "large output"},
		Steps: map[string]*Record{"s": {State: "done"}}, Workflow: &Workflow{Doc: "large definition"},
		Source: &RunSource{Run: "previous", Step: "s", Inputs: map[string][]string{"x": {"s", "out"}}}}
	if err := p.save(&r, false); err != nil {
		t.Fatal(err)
	}
	summary := runSummary(&r)
	summary.Source.Inputs["x"][0] = "edited"
	if r.Source.Inputs["x"][0] != "s" {
		t.Fatal("source aliases the original record")
	}
	client := runningBackend(t, p.dir)
	check := func(row Record) {
		t.Helper()
		if row.ID != r.ID || row.Node != r.Node || row.Step != r.Step || !row.Unsaved || row.Source == nil || row.Source.Run != "previous" ||
			row.Inputs != nil || row.Outputs != nil || row.Workflow != nil || row.Steps != nil {
			t.Fatalf("summary: %+v", row)
		}
	}
	var runs []Record
	if err := json.Unmarshal(request(t, client, "runs")[0], &runs); err != nil || len(runs) != 1 {
		t.Fatalf("runs: %+v, %v", runs, err)
	}
	check(runs[0])
	var full Record
	if err := json.Unmarshal(request(t, client, "runs show", r.ID)[0], &full); err != nil || full.Inputs["x"] != "large input" ||
		full.Outputs["y"] != "large output" || full.Workflow == nil || full.Steps["s"] == nil {
		t.Fatalf("show: %+v, %v", full, err)
	}
	// Listing uses the startup snapshot even if a file changes externally.
	writeFiles(t, p.dir, map[string]string{".inode/runs/past.json": "{"})
	var triggers []Trigger
	if err := json.Unmarshal(request(t, client, "trigger list")[0], &triggers); err != nil || len(triggers) != 1 || triggers[0].Last == nil {
		t.Fatalf("trigger list: %+v, %v", triggers, err)
	}
	check(*triggers[0].Last)
	request(t, client, "runs remove", []string{r.ID})
	if got := string(request(t, client, "runs")[0]); got != "[]" {
		t.Fatalf("removed summary: %s", got)
	}
}

func TestCallError(t *testing.T) {
	p := fileProject(t, map[string]string{"sample.flow": "steps: {s: {use: text.upper, in: {text: hi}}}"})
	client := runningBackend(t, p.dir)
	check := func(kind, op string, args ...any) *CallError {
		t.Helper()
		err := client.Call(t.Context(), op, args, func(json.RawMessage) error { return nil })
		var call *CallError
		if !errors.As(err, &call) || call.Kind != kind || call.Message == "" || call.Error() != call.Message {
			t.Fatalf("%s: expected kind %q, got %#v", op, kind, err)
		}
		return call
	}
	for _, name := range []string{"runs show", "runs follow", "runs stop", "runs again"} {
		check("not_found", name, "gone")
	}
	check("not_found", "runs remove", []string{"gone"})
	check("not_found", "runs from", "gone", "s", false)
	check("conflict", "save", "sample", "stale", Workflow{})
	check("conflict", "run", "sample", Values{}, "", "stale")
	check("conflict", "run part", "sample", "s", Values{}, "", "stale")
	check("exists", "save", "sample", "", Workflow{})
	if err := os.Remove(filepath.Join(p.dir, "sample.flow")); err != nil {
		t.Fatal(err)
	}
	check("conflict", "run part", "sample.flow", "s", Values{}, "", p.nodes["sample"].Version)
	check("conflict", "run", "sample", Values{}, "", p.nodes["sample"].Version)
	request(t, client, "secret create", "key", "first")
	check("exists", "secret create", "key", "second")
	if got := check("", "run", "text.upper", Values{}, "", ""); len(got.Problems) == 0 || got.Problems[0].Input != "text" {
		t.Fatalf("missing problems: %+v", got)
	}
	if got := check("", "trigger on", "missing"); len(got.Problems) != 0 {
		t.Fatalf("unrelated missing file: %+v", got)
	}
	ref := Values{"$file": "sha256:" + strings.Repeat("0", 64), "name": "lost.bin", "size": 5}
	got := check("", "run", "file.save", Values{"file": ref, "path": "copy"}, "", "")
	if len(got.Problems) == 0 || !strings.Contains(got.Message, `stored file "lost.bin" is missing`) || strings.Contains(got.Message, p.dir) {
		t.Fatalf("missing blob: %+v", got)
	}
	issue := Problem{Input: "item", Message: "required"}
	for _, err := range []error{issue, Problems{issue}} {
		if got := errorReply(fmt.Errorf("wrapped: %w", err)); !slices.Equal(got.Problems, []Problem{issue}) {
			t.Fatalf("wrapped issue: %+v", got)
		}
	}
}

func TestRemoveRunsWatchBatch(t *testing.T) {
	for _, partial := range []bool{false, true} {
		p := project(t, nil)
		b := &backend{runs: map[string]Record{}, watcher: newProjectWatcher(t.Context(), p.dir, nil)}
		ids := []string{"one", "two", "three"}
		for _, id := range ids {
			r := Record{ID: id, State: "done"}
			if err := p.save(&r, false); err != nil {
				t.Fatal(err)
			}
			b.runs[id] = r
		}
		ch, base, _ := b.watcher.subscribe()
		var err error
		if partial {
			// Simulate a file disappearing after the preflight.
			if err := os.Remove(p.runFile("two")); err != nil {
				t.Fatal(err)
			}
			err = b.unlinkRuns(p, ids)
		} else {
			err = b.removeRuns(p, ids)
		}
		b.watcher.unsubscribe(ch)
		if (err != nil) != partial || partial && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("partial %v: %v", partial, err)
		}
		if got := watchEvent(t, ch); got.Runs != base.Runs+1 {
			t.Fatalf("partial %v: expected one notification, got %+v", partial, got)
		}
		if _, remains := b.runs["three"]; remains != partial {
			t.Fatalf("partial %v: remaining runs %+v", partial, b.runs)
		}
	}
}

func TestRemoveRuns(t *testing.T) {
	p := project(t, nil)
	b := &backend{active: map[string]*activeRun{"active": {}}, triggers: &triggerService{}}
	file, err := p.storeFile(strings.NewReader("keep"), "keep.txt")
	if err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"done", "failed", "interrupted", "running", "waiting"} {
		if err := p.save(&Record{ID: state, State: state, Inputs: Values{"file": file}}, false); err != nil {
			t.Fatal(err)
		}
	}
	writeFiles(t, p.dir, map[string]string{
		".inode/runs/wrong.json":       `{"id":"different","state":"done"}`,
		".inode/runs/broken.json":      "{",
		".inode/runs/active.json":      "{",
		".inode/runs/null.json":        `{"id":"null","steps":{"x":null}}`,
		".inode/runs/folder.json/keep": "keep",
	})
	if err := b.removeRuns(p, nil); err == nil {
		t.Fatal("accepted an empty batch")
	}
	for _, id := range []string{"", "../done", "sub/file", "gone", "active", "running", "waiting", "folder"} {
		if err := b.removeRuns(p, []string{"done", id}); err == nil {
			t.Fatalf("accepted %q", id)
		}
		if _, err := p.ShowRun("done"); err != nil {
			t.Fatalf("removed first run before checking %q: %v", id, err)
		}
	}
	ids := []string{"done", "failed", "done", "interrupted", "wrong", "broken", "null"}
	if err := b.removeRuns(p, ids); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if _, err := p.ShowRun(id); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s survived removal: %v", id, err)
		}
	}
	if data, err := os.ReadFile(p.blob(file)); err != nil || string(data) != "keep" {
		t.Fatalf("stored file changed: %q, %v", data, err)
	}
}

func TestRemoveRunSource(t *testing.T) {
	p := project(t, map[string]string{"tiny": `steps:
  a: {use: text.upper, in: {text: hi}}
  b: {use: text.upper, in: {text: =a.text}}
outputs: {text: =b.text}`})
	client := runningBackend(t, p.dir)
	finish := func(op string, args ...any) Record {
		t.Helper()
		var id string
		if err := json.Unmarshal(request(t, client, op, args...)[0], &id); err != nil {
			t.Fatal(err)
		}
		frames := request(t, client, "runs follow", id)
		var record Record
		if err := json.Unmarshal(frames[len(frames)-1], &record); err != nil || record.State != "done" || record.Outputs["text"] != "HI" {
			t.Fatalf("%s: %+v, %v", op, record, err)
		}
		return record
	}
	source := finish("run", "tiny", Values{}, "", "")
	child := finish("runs from", source.ID, "b", true)
	request(t, client, "runs remove", []string{source.ID})
	if _, err := p.ShowRun(source.ID); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("source still present: %v", err)
	}
	again := finish("runs again", child.ID)
	if again.Source == nil || again.Source.Run != source.ID || again.Inputs["copy1"] != "HI" {
		t.Fatalf("lost provenance or copied value: %+v", again)
	}
}

func TestFollowRunRemovedBeforeFinalFrame(t *testing.T) {
	p := project(t, nil)
	b := &backend{active: map[string]*activeRun{}}
	p.publish = b.publish
	run := &Record{ID: "attached", State: "running"}
	e := execution{project: p, root: run}
	if err := e.update(run, nil, false, func() {}); err != nil {
		t.Fatal(err)
	}
	var states []string
	err := b.followRun(t.Context(), p, run.ID, func(frame any) error {
		var record Record
		if err := json.Unmarshal(frame.(json.RawMessage), &record); err != nil {
			return err
		}
		states = append(states, record.State)
		if len(states) == 1 {
			if err := e.update(run, nil, false, func() { run.State = "done" }); err != nil {
				return err
			}
			return b.removeRuns(p, []string{run.ID})
		}
		return nil
	})
	if err != nil || !slices.Equal(states, []string{"running", "done"}) {
		t.Fatalf("attached follower: %v, %v", states, err)
	}
	if err := b.followRun(t.Context(), p, run.ID, func(any) error { return nil }); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late follower: %v", err)
	}
}

func TestFollowRunOrder(t *testing.T) {
	entered := make(chan string, 2)
	release := map[string]chan struct{}{"/a": make(chan struct{}), "/b": make(chan struct{})}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- r.URL.Path
		select {
		case <-release[r.URL.Path]:
			io.WriteString(w, "hi")
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	p := fileProject(t, map[string]string{"x.flow": "steps:\n  a: {use: http.get, in: {url: " + server.URL + "/a}}\n  b: {use: http.get, after: [a], in: {url: " + server.URL + "/b}}\noutputs: {text: =b.body}"})
	client := runningBackend(t, p.dir)
	var id string
	json.Unmarshal(request(t, client, "run", "x", Values{}, "", "")[0], &id)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	select {
	case path := <-entered:
		if path != "/a" {
			t.Fatal(path)
		}
	case <-ctx.Done():
		t.Fatal("first step did not start")
	}
	type result struct {
		states []string
		err    error
	}
	done := make(chan result, 2)
	for range 2 {
		initial := make(chan struct{})
		go func() {
			var states []string
			err := client.Call(ctx, "runs follow", []any{id}, func(data json.RawMessage) error {
				if bytes.ContainsAny(data, "\r\n") {
					return fmt.Errorf("a record spans more than one line")
				}
				var run Record
				if err := json.Unmarshal(data, &run); err != nil {
					return err
				}
				states = append(states, run.State+"/"+run.Steps["a"].State+"/"+run.Steps["b"].State)
				if len(states) == 1 {
					close(initial)
				}
				return nil
			})
			done <- result{states, err}
		}()
		select {
		case <-initial:
		case <-ctx.Done():
			t.Fatal("follow did not send the current record")
		}
	}
	close(release["/a"])
	select {
	case path := <-entered:
		if path != "/b" {
			t.Fatal(path)
		}
	case <-ctx.Done():
		t.Fatal("second step did not start")
	}
	close(release["/b"])
	want := []string{"running/running/waiting", "running/done/waiting", "running/done/running", "running/done/done", "done/done/done"}
	for range 2 {
		select {
		case result := <-done:
			if result.err != nil || len(result.states) == 0 || result.states[len(result.states)-1] != want[len(want)-1] {
				t.Fatalf("follow: %v, %v", result.states, result.err)
			}
			previous := -1
			for _, state := range result.states {
				i := slices.Index(want, state)
				if i <= previous {
					t.Fatalf("snapshots out of order: %v", result.states)
				}
				previous = i
			}
		case <-ctx.Done():
			stack := make([]byte, 1<<20)
			n := runtime.Stack(stack, true)
			t.Fatalf("follow did not finish\n%s", stack[:n])
		}
	}
}

func TestStopRunsAndBackend(t *testing.T) {
	entered := make(chan struct{}, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { entered <- struct{}{}; <-r.Context().Done() }))
	t.Cleanup(server.Close)
	p := fileProject(t, map[string]string{"x.flow": "steps: {wait: {use: http.get, in: {url: " + server.URL + "}}}"})
	client := runningBackend(t, p.dir)
	for _, operation := range []string{"runs stop", "stop"} {
		var id string
		json.Unmarshal(request(t, client, "run", "x", Values{}, "", "")[0], &id)
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("run did not start")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		initial, done := make(chan struct{}), make(chan error, 1)
		var final Record
		go func() {
			first := true
			done <- client.Call(ctx, "runs follow", []any{id}, func(data json.RawMessage) error {
				if err := json.Unmarshal(data, &final); err != nil {
					return err
				}
				if first {
					close(initial)
					first = false
				}
				return nil
			})
		}()
		select {
		case <-initial:
		case <-ctx.Done():
			t.Fatal("follow did not start")
		}
		if operation == "runs stop" {
			request(t, client, operation, id)
		} else {
			request(t, client, operation)
		}
		select {
		case err := <-done:
			if operation == "runs stop" && (err != nil || final.State != "interrupted") {
				t.Fatalf("interruption was not delivered: %+v, %v", final, err)
			}
			if operation == "stop" && err != nil && err.Error() != context.Canceled.Error() {
				t.Fatalf("backend shutdown did not cancel its request: %v", err)
			}
		case <-ctx.Done():
			stack := make([]byte, 1<<20)
			n := runtime.Stack(stack, true)
			t.Fatalf("follow did not finish\n%s", stack[:n])
		}
		run, err := p.ShowRun(id)
		if err != nil || run.State != "interrupted" || run.Steps["wait"].State != "interrupted" || !strings.Contains(run.Error, "outcome unknown") {
			t.Fatalf("%s: %+v, %v", operation, run, err)
		}
	}
}

func TestStartupInterruptsRecords(t *testing.T) {
	p := project(t, nil)
	run := &Record{ID: "old", Node: "file.write", State: "running", Inputs: Values{"path": "marker", "text": "hi"}, Steps: map[string]*Record{
		"running": {Node: "text.upper", State: "running"}, "done": {Node: "text.upper", State: "done", Outputs: Values{"text": "HI"}}, "waiting": {Node: "text.upper", State: "waiting"},
	}}
	if err := p.save(run, true); err != nil {
		t.Fatal(err)
	}
	pending, err := p.begin(newRun(Definition{Name: "file.write"}, Values{"path": "marker", "text": "hi"}, ""))
	if err != nil {
		t.Fatal(err)
	}
	if saved, err := p.ShowRun(pending.root.ID); err != nil || saved.State != "waiting" || saved.Inputs["text"] != "hi" {
		t.Fatalf("begin did not save the bound record: %+v, %v", saved, err)
	}
	client := runningBackend(t, p.dir)
	var restored Record
	if err := json.Unmarshal(request(t, client, "runs show", "old")[0], &restored); err != nil || restored.State != "interrupted" || restored.Finished.IsZero() || restored.Steps["running"].State != "interrupted" || restored.Steps["done"].State != "done" || restored.Steps["waiting"].State != "waiting" {
		t.Fatalf("restored: %+v, %v", restored, err)
	}
	if _, err := os.Stat(filepath.Join(p.dir, "marker")); !os.IsNotExist(err) {
		t.Fatal("startup replayed the operation")
	}
	if err := json.Unmarshal(request(t, client, "runs show", pending.root.ID)[0], &restored); err != nil || restored.State != "interrupted" {
		t.Fatalf("startup left the begun run waiting: %+v, %v", restored, err)
	}
}

func TestBackendReach(t *testing.T) {
	p := project(t, nil)
	client := runningBackend(t, p.dir)
	host, _, err := net.SplitHostPort(client.Address)
	if err != nil || host != "127.0.0.1" {
		t.Fatalf("listener is not loopback: %s, %v", client.Address, err)
	}
	info, err := os.Stat(backendFile(p.dir))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("credential file permissions: %v, %v", info, err)
	}
	for _, test := range []struct {
		credential, origin, host string
		status                   int
	}{
		{"", "", client.Address, 403}, {"wrong", "", client.Address, 403},
		{client.Credential, "http://elsewhere.invalid", client.Address, 403},
		{client.Credential, "", "elsewhere.invalid", 403},
		{client.Credential, "http://" + client.Address, client.Address, 200},
		{client.Credential, "", client.Address, 200},
	} {
		req, err := http.NewRequest(http.MethodPost, "http://"+client.Address, strings.NewReader(`["nodes"]`))
		if err != nil {
			t.Fatal(err)
		}
		req.Host = test.host
		req.Header.Set("Authorization", "Bearer "+test.credential)
		req.Header.Set("Origin", test.origin)
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
		if response.StatusCode != test.status {
			t.Fatalf("reach %+v: %s", test, response.Status)
		}
	}
}

func TestConcurrentPluginRequests(t *testing.T) {
	p := project(t, nil)
	client := runningBackend(t, p.dir)
	first, second := pluginFolder(t), pluginFolder(t)
	manifest, err := os.ReadFile(filepath.Join(second, "plugin"))
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, second, map[string]string{"plugin": strings.Replace(string(manifest), "name: tiny", "name: other", 1)})
	done := make(chan error, 2)
	for _, source := range []string{first, second} {
		go func() {
			done <- client.Call(context.Background(), "add", []any{source}, func(json.RawMessage) error { return nil })
		}()
	}
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	var plugins []Plugin
	if err := json.Unmarshal(request(t, client, "plugins")[0], &plugins); err != nil || len(plugins) != 2 || plugins[0].State != "installed" || plugins[1].State != "installed" || plugins[0].Name == plugins[1].Name {
		t.Fatalf("one install overwrote the other: %+v, %v", plugins, err)
	}
}

func TestStopDuringPluginSetup(t *testing.T) {
	p := fileProject(t, map[string]string{"nodes/wait.node": "doc: Wait\nrun: python3 wait.py", "nodes/wait.py": "import signal\nsignal.pause()\n"})
	client := runningBackend(t, p.dir)
	var id string
	json.Unmarshal(request(t, client, "run", "wait", Values{}, "", "")[0], &id)
	source := pluginFolder(t)
	manifest, err := os.ReadFile(filepath.Join(source, "plugin"))
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, source, map[string]string{
		"plugin":  strings.Replace(string(manifest), `[python3, "setup count.py"]`, "python3 wait.py", 1),
		"wait.py": "import signal\nopen('ready', 'w').close()\nsignal.pause()\n",
	})
	done := make(chan error, 1)
	go func() {
		done <- client.Call(context.Background(), "add", []any{source}, func(json.RawMessage) error { return nil })
	}()
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		if _, err := os.Stat(filepath.Join(p.pluginDir("tiny"), "ready")); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("setup exited before stopping: %v", err)
		case <-deadline:
			t.Fatal("setup did not start")
		case <-tick.C:
		}
	}
	request(t, client, "runs stop", id)
	frames := request(t, client, "runs follow", id)
	var run Record
	if err := json.Unmarshal(frames[len(frames)-1], &run); err != nil || run.State != "interrupted" {
		t.Fatalf("setup blocked stopping a run: %+v, %v", run, err)
	}
	request(t, client, "stop")
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "context canceled") {
			t.Fatalf("setup was not cancelled: %v", err)
		}
	case <-deadline:
		t.Fatal("setup blocked shutdown")
	}
	if _, err := os.Stat(p.pluginDir("tiny")); !os.IsNotExist(err) {
		t.Fatal("interrupted setup kept its installed folder")
	}
}

func startupProject(t *testing.T, delays ...int) *Project {
	t.Helper()
	p := fileProject(t, nil)
	plugins := []Plugin{}
	for i, delay := range delays {
		name := []string{"first", "second"}[i]
		manifest := Plugin{Name: name, Version: "1", Doc: "Delayed plugin", Process: []any{"python3", "plugin.py"}}
		data, _ := json.Marshal(manifest)
		body := strings.Replace(fakePlugin, "for line in sys.stdin:", fmt.Sprintf("Path('started').write_text(json.dumps({'pid': os.getpid(), 'at': time.time()}))\ntime.sleep(%d)\nfor line in sys.stdin:", delay), 1)
		body = strings.Replace(body, " if m['method']=='describe':", " if m['method']=='describe':\n  Path('described').write_text(json.dumps(time.time()))", 1)
		writeFiles(t, p.dir, map[string]string{
			".inode/plugins/" + name + "/plugin":    string(data),
			".inode/plugins/" + name + "/plugin.py": body,
		})
		plugins = append(plugins, Plugin{Name: name, Version: "1", Source: name})
	}
	if err := p.savePlugins(plugins); err != nil {
		t.Fatal(err)
	}
	return p
}

func startupReply(t *testing.T, client *Client, operation string) json.RawMessage {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	var result json.RawMessage
	if err := client.Call(ctx, operation, nil, func(data json.RawMessage) error { result = append(json.RawMessage(nil), data...); return nil }); err != nil {
		t.Fatalf("%s did not answer within 300ms: %v", operation, err)
	}
	return result
}

func TestBackendStartupServesAndWaits(t *testing.T) {
	p := startupProject(t, 3, 3)
	client := runningBackend(t, p.dir)
	startupReply(t, client, "help")
	var rows []Plugin
	if err := json.Unmarshal(startupReply(t, client, "plugins"), &rows); err != nil || len(rows) != 2 || rows[0].State != "starting" || rows[1].State != "starting" {
		t.Fatalf("startup status: %+v, %v", rows, err)
	}
	pageCtx, cancelPage := context.WithTimeout(t.Context(), 300*time.Millisecond)
	req, _ := http.NewRequestWithContext(pageCtx, http.MethodGet, "http://"+client.Address+"/", nil)
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal("page did not answer during startup:", err)
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()
	cancelPage()
	if response.StatusCode != http.StatusOK {
		t.Fatal(response.Status)
	}
	cancelled, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	err = client.Call(cancelled, "run", []any{"first.probe", Values{"mode": "echo", "value": "must not run"}, "", ""}, func(json.RawMessage) error { return nil })
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("request did not cancel its startup wait: %v", err)
	}
	ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
	defer stop()
	type acknowledged struct {
		id  string
		err error
	}
	ack := make(chan acknowledged, 1)
	go func() {
		var id string
		err := client.Call(ctx, "run", []any{"first.probe", Values{"mode": "echo", "value": "ready"}, "", ""}, func(data json.RawMessage) error { return json.Unmarshal(data, &id) })
		ack <- acknowledged{id, err}
	}()
	select {
	case value := <-ack:
		t.Fatalf("run did not wait for the complete catalog: %+v", value)
	case <-time.After(100 * time.Millisecond):
	}
	var value acknowledged
	select {
	case value = <-ack:
	case <-ctx.Done():
		t.Fatal("run stayed blocked after startup")
	}
	if value.err != nil {
		t.Fatal(value.err)
	}
	run := finishProcessRun(t, client, value.id)
	if run.State != "done" || run.Outputs["text"] != "ready" {
		t.Fatalf("run after startup: %+v", run)
	}
	runs, err := p.Runs()
	if err != nil || len(runs) != 1 {
		t.Fatalf("cancelled request was accepted later: %+v, %v", runs, err)
	}
	latestStart, earliestDescription := float64(0), float64(1e20)
	for _, name := range []string{"first", "second"} {
		var started struct {
			At float64
		}
		data, _ := os.ReadFile(filepath.Join(p.pluginDir(name), "started"))
		if err := json.Unmarshal(data, &started); err != nil {
			t.Fatal(err)
		}
		var described float64
		data, _ = os.ReadFile(filepath.Join(p.pluginDir(name), "described"))
		if err := json.Unmarshal(data, &described); err != nil {
			t.Fatal(err)
		}
		latestStart, earliestDescription = max(latestStart, started.At), min(earliestDescription, described)
	}
	if latestStart >= earliestDescription {
		t.Fatal("plugin startup was sequential")
	}
}

func TestBackendStopDuringInitialization(t *testing.T) {
	p := startupProject(t, 3, 3)
	client, stop := startBackend(t, p.dir)
	startupReply(t, client, "help")
	for _, name := range []string{"first", "second"} {
		waitProcess(t, func() bool { _, err := os.Stat(filepath.Join(p.pluginDir(name), "started")); return err == nil })
	}
	pids := []int{processPID(t, p.pluginDir("first")), processPID(t, p.pluginDir("second"))}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if err := client.Call(ctx, "stop", nil, func(json.RawMessage) error { return nil }); err != nil {
		t.Fatal("stop did not promptly cancel initialization:", err)
	}
	stop()
	for _, pid := range pids {
		if pid == 0 || syscall.Kill(pid, 0) == nil {
			t.Fatalf("plugin process survived stop: %d", pid)
		}
	}
	if _, err := os.Stat(backendFile(p.dir)); !os.IsNotExist(err) {
		t.Fatal("stop left the backend credential")
	}
}

func TestBackendStartupDefersTriggers(t *testing.T) {
	interval := folderInterval
	folderInterval = 10 * time.Millisecond
	t.Cleanup(func() { folderInterval = interval })
	p := startupProject(t, 0, 3)
	flow := triggerFlow("folder.new_file", Values{"path": "in"}, "first.probe", Values{"mode": "echo", "value": "=event.name"})
	data, _ := json.Marshal(flow)
	writeFiles(t, p.dir, map[string]string{
		"in/old": "old", "triggers/folder.new_file-1.flow": string(data), ".inode/triggers.json": `{"folder.new_file-1":true}`,
	})
	client := runningBackend(t, p.dir)
	waitProcess(t, func() bool {
		var rows []Plugin
		json.Unmarshal(startupReply(t, client, "plugins"), &rows)
		return len(rows) == 2 && rows[0].State == "running" && rows[1].State == "starting"
	})
	writeFiles(t, p.dir, map[string]string{"in/during-startup": "early"})
	time.Sleep(100 * time.Millisecond)
	if runs, err := p.Runs(); err != nil || len(runs) != 0 {
		t.Fatalf("an event was handled before the catalog was complete: %+v, %v", runs, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := client.Call(ctx, "nodes", nil, func(json.RawMessage) error { return nil }); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, p.dir, map[string]string{"in/one": "new"})
	row := waitTrigger(t, client, "folder.new_file-1", func(row Trigger) bool { return row.Last != nil })
	last, err := p.ShowRun(row.Last.ID)
	if err != nil || row.State != "on" || row.Error != "" || row.Last.State != "done" || last.Outputs["text"] != "one" {
		t.Fatalf("persisted trigger did not start after initialization: %+v, %+v, %v", row, last, err)
	}
	time.Sleep(3 * folderInterval)
	request(t, client, "trigger off", "folder.new_file-1")
	if runs, err := p.Runs(); err != nil || len(runs) != 1 {
		t.Fatalf("trigger was activated more than once or emitted old files: %+v, %v", runs, err)
	}
}

func TestBackendInitializationError(t *testing.T) {
	p := fileProject(t, map[string]string{".inode/triggers.json": "["})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := Serve(ctx, p.dir); err == nil || !strings.Contains(err.Error(), "triggers.json") {
		t.Fatalf("initialization error was lost: %v", err)
	}
	if _, err := os.Stat(backendFile(p.dir)); !os.IsNotExist(err) {
		t.Fatal("initialization failure left the credential file")
	}
}

func TestClientReplyEnvelope(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "{\"value\":{\"error\":\"data\"}}\n{\"value\":null}\n{\"error\":\"\"}\n")
	}))
	defer server.Close()
	client := Client{Address: strings.TrimPrefix(server.URL, "http://")}
	var values []string
	err := client.Call(context.Background(), "nodes", nil, func(data json.RawMessage) error { values = append(values, string(data)); return nil })
	if err == nil || err.Error() != "" || !slices.Equal(values, []string{`{"error":"data"}`, `null`}) {
		t.Fatalf("wire envelopes: %v, %v", values, err)
	}
}

func TestRunConcurrentPublication(t *testing.T) {
	p := project(t, nil)
	b := &backend{ctx: t.Context(), active: map[string]*activeRun{}, runs: map[string]Record{}}
	b.triggers = &triggerService{backend: b}
	p.publish = b.publish
	steps := map[string]Step{}
	for i := range 12 {
		steps[fmt.Sprintf("step%d", i)] = Step{Use: Definition{Name: "text.upper"}, In: Values{"text": "ok"}}
	}
	e, err := p.begin(newRun(Definition{Workflow: &Workflow{Steps: steps}}, nil, "parallel"))
	if err != nil {
		t.Fatal(err)
	}
	id := e.root.ID
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var previous json.RawMessage
	completed := 0
	err = b.followRun(ctx, p, id, func(value any) error {
		frame := value.(json.RawMessage)
		var r Record
		if err := json.Unmarshal(frame, &r); err != nil {
			return err
		}
		if r.ID != id || len(r.Steps) != len(steps) {
			return fmt.Errorf("incomplete frame: %s", frame)
		}
		n := 0
		for _, step := range r.Steps {
			if step.State == "done" {
				n++
				if step.Outputs["text"] != "OK" {
					return fmt.Errorf("partial step: %+v", step)
				}
			}
		}
		if n < completed {
			return fmt.Errorf("stale frame")
		}
		completed = n
		if previous == nil {
			if _, err := b.launch(e); err != nil {
				return err
			}
		}
		previous = frame
		if _, err := b.triggerList(p); err != nil {
			return err
		}
		if r.State != "done" && n < len(steps) {
			b.removeRuns(p, []string{id}) // May race the final publish and unlink before the follower wakes.
		}
		return nil
	})
	b.wg.Wait()
	if err != nil || completed != len(steps) {
		t.Fatalf("followed %d steps: %v", completed, err)
	}
	want, _ := json.MarshalIndent(e.root, "", "  ")
	if !bytes.Equal(previous, want) {
		t.Fatal("final frame differed from stored transition")
	}
}
