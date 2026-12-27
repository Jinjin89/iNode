package inode

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func projectRevision(dir string, host *pluginHost) string {
	return projectRevisionState(dir, host, &watchState{})
}

func watchEvent(t *testing.T, ch <-chan WatchEvent) WatchEvent {
	t.Helper()
	select {
	case ev := <-ch:
		return ev
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for watch event")
		return WatchEvent{}
	}
}

func startWatcher(t *testing.T, ctx context.Context, client *Client) (<-chan WatchEvent, <-chan error) {
	t.Helper()
	events := make(chan WatchEvent, 16)
	done := make(chan error, 1)
	go func() {
		done <- client.Call(ctx, "watch", nil, func(data json.RawMessage) error {
			var ev WatchEvent
			if err := json.Unmarshal(data, &ev); err != nil {
				return err
			}
			events <- ev
			return nil
		})
	}()
	return events, done
}

func TestWatchRunTransitions(t *testing.T) {
	p := project(t, map[string]string{"chain": `steps:
  a: {use: text.upper, in: {text: hello}}
  b: {use: text.upper, in: {text: =a.text}}
  c: {use: text.upper, in: {text: =b.text}}`})
	client := runningBackend(t, p.dir)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	events, done := startWatcher(t, ctx, client)
	base := watchEvent(t, events)
	last := base
	advance := func(n uint64) {
		t.Helper()
		for last.Runs < n {
			next := watchEvent(t, events)
			if next.Revision != base.Revision || next.Runs <= last.Runs || next.Runs > n {
				t.Fatalf("unexpected transition %+v -> %+v, want up to %d", last, next, n)
			}
			last = next
		}
	}
	id := startProcessRun(t, client, "chain", nil)
	if r := finishProcessRun(t, client, id); r.State != "done" || len(r.Steps) != 3 {
		t.Fatalf("run: %+v", r)
	}
	advance(3) // waiting, running, done
	request(t, client, "runs remove", []string{id})
	advance(4)
	cancel()
	<-done
}

func TestWatchCoalescesRuns(t *testing.T) {
	w := newProjectWatcher(t.Context(), t.TempDir(), nil)
	w.notifyRuns()
	ch, initial, _ := w.subscribe()
	defer w.unsubscribe(ch)
	if initial.Runs != 1 {
		t.Fatalf("lost count before subscription: %+v", initial)
	}
	done := make(chan struct{})
	go func() {
		for range 1000 {
			w.notifyRuns()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("unread event blocked publisher")
	}
	if event := watchEvent(t, ch); event.Runs != 1001 || event.Revision != initial.Revision {
		t.Fatalf("lost latest event: %+v", event)
	}
	w.notifyRuns()
	writeFiles(t, w.dir, map[string]string{"new.flow": "steps: {}"})
	for {
		event := watchEvent(t, ch)
		if event.Runs != 1002 {
			t.Fatalf("revision lost runs: %+v", event)
		}
		if event.Revision != initial.Revision {
			break
		}
	}
}

func TestWatchTriggerTransitions(t *testing.T) {
	p := fileProject(t, map[string]string{"triggers/clock.flow": `steps:
  event: {use: schedule.every, in: {interval: 60}}
  run: {use: text.upper, in: {text: hi}, after: [event]}`})
	b := &backend{dir: p.dir, ctx: t.Context(), active: map[string]*activeRun{}, runs: map[string]Record{}}
	b.watcher = newProjectWatcher(b.ctx, p.dir, nil)
	if err := b.openTriggers(p, nil); err != nil {
		t.Fatal(err)
	}
	ch, base, _ := b.watcher.subscribe()
	defer b.watcher.unsubscribe(ch)
	next := func() {
		t.Helper()
		base.Runs++
		if got := watchEvent(t, ch); got != base {
			t.Fatalf("got %+v, want %+v", got, base)
		}
	}
	run := &Record{ID: "event", Trigger: "clock", State: "waiting"}
	if err := (&execution{project: p, root: run}).update(run, nil, true, func() {}); err != nil {
		t.Fatal(err)
	}
	next()
	if err := b.clearTrigger(p, "clock"); err != nil {
		t.Fatal(err)
	}
	next()
	fail := make(chan struct{})
	node := p.nodes["schedule.every"]
	node.watch = func(context.Context, Values) (watch, error) {
		return func(func(Values) error) error {
			<-fail
			return os.ErrInvalid
		}, nil
	}
	p.nodes["schedule.every"] = node
	if err := b.setTrigger(p, "clock", true); err != nil {
		t.Fatal(err)
	}
	next()
	close(fail)
	next()
	b.wg.Wait()
	if err := b.setTrigger(p, "clock", false); err != nil {
		t.Fatal(err)
	}
	next()
	if rev := projectRevision(p.dir, nil); rev != base.Revision {
		t.Fatal("switching a trigger changed the project revision")
	}
}

func TestWatchProject(t *testing.T) {
	prev := folderInterval
	folderInterval = 25 * time.Millisecond
	t.Cleanup(func() { folderInterval = prev })

	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"hello.flow": "outputs: {text: hi}\n",
	})
	client := runningBackend(t, dir)

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()
	ev1, done1 := startWatcher(t, ctx1, client)
	ev2, done2 := startWatcher(t, ctx2, client)

	base1 := watchEvent(t, ev1)
	base2 := watchEvent(t, ev2)
	if base1.Revision == "" || base1.Revision != base2.Revision {
		t.Fatalf("expected matching non-empty baseline revisions: %+v vs %+v", base1, base2)
	}
	drain := func(ch <-chan WatchEvent, cur string) string {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case ev := <-ch:
				if ev.Revision != cur {
					return ev.Revision
				}
			case <-deadline:
				t.Fatalf("timed out waiting for revision change from %q", cur)
			}
		}
	}
	waitNext := func(label string, last string) string {
		t.Helper()
		a := drain(ev1, last)
		b := drain(ev2, last)
		deadline := time.After(3 * time.Second)
		for a != b {
			select {
			case ev := <-ev1:
				a = ev.Revision
			case ev := <-ev2:
				b = ev.Revision
			case <-deadline:
				t.Fatalf("%s: expected matching revision != %q, got %q and %q", label, last, a, b)
			}
		}
		return a
	}

	// .flow create, edit, delete
	writeFiles(t, dir, map[string]string{"extra.flow": "outputs: {text: one}\n"})
	rev := waitNext("create .flow", base1.Revision)
	writeFiles(t, dir, map[string]string{"extra.flow": "outputs: {text: two}\n"})
	rev = waitNext("edit .flow", rev)
	if err := os.Remove(filepath.Join(dir, "extra.flow")); err != nil {
		t.Fatal(err)
	}
	rev = waitNext("delete .flow", rev)

	// .node edit
	writeFiles(t, dir, map[string]string{"nodes/say.node": "doc: Say\noutputs: {text: text}\nrun: [echo, hi]\n"})
	rev = waitNext("create .node", rev)
	writeFiles(t, dir, map[string]string{"nodes/say.node": "doc: Say updated\noutputs: {text: text}\nrun: [echo, yo]\n"})
	rev = waitNext("edit .node", rev)

	// Secret add, value update (must NOT change revision), remove.
	request(t, client, "secret set", "tok", "value-1")
	rev = waitNext("secret add", rev)
	request(t, client, "secret set", "tok", "value-2")
	select {
	case ev := <-ev1:
		t.Fatalf("updating secret value alone must not change revision: %q -> %q", rev, ev.Revision)
	case <-time.After(150 * time.Millisecond):
	}
	request(t, client, "secret remove", "tok")
	rev = waitNext("secret remove", rev)

	// Raw writes to the runs directory are not summary publications.
	writeFiles(t, dir, map[string]string{".inode/runs/external.json": "{}"})
	select {
	case ev := <-ev1:
		t.Fatalf("activity under .inode/runs must not emit watch event: %q -> %q", rev, ev.Revision)
	case <-time.After(150 * time.Millisecond):
	}

	// Plugin process state change emits a revision.
	script := `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m['method'] == 'describe':
        print(json.dumps({'id': m['id'], 'nodes': {'ping': {'doc': 'Ping', 'inputs': {}, 'outputs': {'ok': 'text'}}}}), flush=True)
`
	writeFiles(t, dir, map[string]string{
		"wp/plugin": "name: wp\nversion: '1'\ndoc: Watch plugin\nprocess: [python3, wp.py]\n",
		"wp/wp.py":  script,
	})
	rev = waitNext("candidate plugin manifest", rev)
	request(t, client, "add", "wp")
	waitProcess(t, func() bool {
		for _, row := range processRows(t, client) {
			if row.Name == "wp" {
				return row.State == "running"
			}
		}
		return false
	})
	rev1 := drain(ev1, rev)
	rev2 := drain(ev2, rev)
	quiet := time.NewTimer(folderInterval * 4)
	defer quiet.Stop()
	for settled := false; !settled; {
		select {
		case ev := <-ev1:
			rev1 = ev.Revision
			if !quiet.Stop() {
				select {
				case <-quiet.C:
				default:
				}
			}
			quiet.Reset(folderInterval * 4)
		case ev := <-ev2:
			rev2 = ev.Revision
			if !quiet.Stop() {
				select {
				case <-quiet.C:
				default:
				}
			}
			quiet.Reset(folderInterval * 4)
		case <-quiet.C:
			settled = true
		}
	}
	if rev1 != rev2 {
		t.Fatalf("subscribers did not settle on matching plugin-running revision: %q vs %q", rev1, rev2)
	}
	rev = rev1

	// Disconnect first watcher; second keeps receiving updates.
	cancel1()
	<-done1
	writeFiles(t, dir, map[string]string{"after.flow": "outputs: {text: still}\n"})
	afterRev := drain(ev2, rev)
	if afterRev == rev {
		t.Fatalf("second watcher missed update after first disconnected")
	}

	// Stop backend promptly while second watcher is still connected.
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		request(t, client, "stop")
	}()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("backend stop hung with active watcher")
	}
	<-done2
}

func TestProgramFilesRelativeScripts(t *testing.T) {
	helper := `import sys
from pathlib import Path
script = sys.argv[0]
mode = sys.argv[1]
if mode == "copy":
    Path(sys.argv[3]).write_text(Path(sys.argv[2]).read_text() + "|" + str(Path(script).is_absolute()))
elif mode == "echo":
    Path(sys.argv[3]).write_text(sys.argv[2])
`
	outside := filepath.Join(t.TempDir(), "escape.py")
	if err := os.WriteFile(outside, []byte(helper), 0644); err != nil {
		t.Fatal(err)
	}
	p := fileProject(t, map[string]string{
		"nodes/helper.py": helper,
		"nodes/in.txt":    "FROM_NODES",
		"nodes/bare.node": `doc: Bare helper with staged files
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, helper.py, copy, in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/explicit.node": `doc: Explicit ./ helper with staged files
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, ./helper.py, copy, in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/optflag.node": `doc: Optional flag before helper.py
inputs: {prefix: {type: text, optional: true}, src: file}
outputs: {out: file}
run:
  args: [python3, {flag: --prefix, value: =inputs.prefix}, helper.py, copy, in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/runtime.node": `doc: Runtime input containing ./helper.py must not be rewritten
inputs: {x: text, src: file}
outputs: {out: file}
run:
  args: [python3, helper.py, echo, =inputs.x, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/collide.node": `doc: Explicit ./in.txt collides with staged in.txt and nodes/in.txt
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, helper.py, echo, ./in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/missing.node": `doc: Missing explicit ./missing.py
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, ./missing.py, in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/escape.node": `doc: Symlink escaping nodes directory
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, ./escape.py, copy, in.txt, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
		"nodes/bare_escape.node": `doc: Bare symlink escaping nodes directory is not rewritten
inputs: {src: file}
outputs: {out: file}
run:
  args: [python3, helper.py, echo, escape.py, out.txt]
  files: {in.txt: =inputs.src, out.txt: =outputs.out}
`,
	})
	if err := os.Symlink(outside, filepath.Join(p.dir, "nodes", "escape.py")); err != nil {
		t.Fatal(err)
	}
	inputPath := filepath.Join(p.dir, "sample.txt")
	if err := os.WriteFile(inputPath, []byte("STAGED"), 0644); err != nil {
		t.Fatal(err)
	}

	// Bare helper.py, explicit ./helper.py, and omitted optional flag before helper.py.
	for _, name := range []string{"bare", "explicit", "optflag"} {
		run, err := p.Start(t.Context(), name, Values{"src": inputPath})
		if err != nil {
			t.Fatalf("%s failed: %v", name, err)
		}
		if got := string(storedBytes(t, p, run.Outputs["out"])); got != "STAGED|True" {
			t.Fatalf("%s: got %q, want %q", name, got, "STAGED|True")
		}
	}

	// Runtime input containing "./helper.py" is never rewritten.
	run, err := p.Start(t.Context(), "runtime", Values{"x": "./helper.py", "src": inputPath})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(storedBytes(t, p, run.Outputs["out"])); got != "./helper.py" {
		t.Fatalf("runtime input was rewritten: got %q", got)
	}

	// Bare escape.py is NOT rewritten to the escaping symlink.
	run, err = p.Start(t.Context(), "bare_escape", Values{"src": inputPath})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(storedBytes(t, p, run.Outputs["out"])); got != "escape.py" {
		t.Fatalf("bare escaping symlink was rewritten: got %q", got)
	}

	// Explicit ./in.txt collision, missing ./missing.py, and ./escape.py symlink escape fail clearly.
	for _, tc := range []struct {
		name, want string
	}{
		{"collide", "rename the staged file in run.files"},
		{"missing", "was not found"},
		{"escape", "points outside"},
	} {
		if _, err := p.Start(t.Context(), tc.name, Values{"src": inputPath}); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: want error containing %q, got %v", tc.name, tc.want, err)
		}
	}

	// Concurrent runs stay isolated.
	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for i := range 6 {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			payload := strings.Repeat("X", n+1)
			file := filepath.Join(t.TempDir(), "in.txt")
			if err := os.WriteFile(file, []byte(payload), 0644); err != nil {
				errs <- err
				return
			}
			run, err := p.Start(t.Context(), "explicit", Values{"src": file})
			if err != nil {
				errs <- err
				return
			}
			if got := string(storedBytes(t, p, run.Outputs["out"])); got != payload+"|True" {
				errs <- &runFailure{step: "concurrent", err: textError("got " + got + " want " + payload + "|True")}
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestJsonReportExample(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("examples", "json_report.flow"))
	if err != nil {
		t.Fatal(err)
	}
	p := fileProject(t, map[string]string{"json_report.flow": string(data)})

	run, err := p.Start(t.Context(), "json_report", nil)
	if err != nil {
		t.Fatalf("default json_report failed: %v", err)
	}
	want := Values{"report": "- Alpha: Ready\n- Gamma: Live", "count": float64(2)}
	if !reflect.DeepEqual(run.Outputs, want) {
		t.Fatalf("default json_report: got %#v, want %#v", run.Outputs, want)
	}

	run, err = p.Start(t.Context(), "json_report", Values{"items_json": "[]"})
	if err != nil {
		t.Fatalf("empty json_report failed: %v", err)
	}
	if !reflect.DeepEqual(run.Outputs, Values{"report": "", "count": float64(0)}) {
		t.Fatalf("empty json_report: got %#v", run.Outputs)
	}

	if _, err := p.Start(t.Context(), "json_report", Values{"items_json": "{bad"}); err == nil || !strings.Contains(err.Error(), "supply valid JSON") {
		t.Fatalf("malformed json_report: want valid JSON error, got %v", err)
	}
}

func TestWatchContainmentAndLargeRegistry(t *testing.T) {
	dir := t.TempDir()
	extDir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"ok.flow":                    "outputs: {text: ok}\n",
		".inode/secrets/fake.secret": "secret-one",
	})
	if err := os.Symlink(filepath.Join(dir, ".inode", "secrets", "fake.secret"), filepath.Join(dir, "alias.flow")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(extDir, filepath.Join(dir, "nodes")); err != nil {
		t.Fatal(err)
	}
	base := projectRevision(dir, nil)

	// Changing secret value behind alias.flow symlink must not change revision.
	writeFiles(t, dir, map[string]string{".inode/secrets/fake.secret": "secret-two"})
	if got := projectRevision(dir, nil); got != base {
		t.Fatalf("symlinked alias.flow leaked secret value change: %q -> %q", base, got)
	}

	// Creating a .node file inside symlinked external nodes/ dir must not change revision.
	writeFiles(t, extDir, map[string]string{"ext.node": "doc: Ext\noutputs: {text: text}\nrun: [echo, hi]\n"})
	if got := projectRevision(dir, nil); got != base {
		t.Fatalf("symlinked nodes/ directory was traversed: %q -> %q", base, got)
	}

	// Creating an empty unrelated directory (no plugin file) must not change revision.
	if err := os.Mkdir(filepath.Join(dir, "notes"), 0755); err != nil {
		t.Fatal(err)
	}
	if got := projectRevision(dir, nil); got != base {
		t.Fatalf("empty unrelated directory changed revision: %q -> %q", base, got)
	}

	// Valid plugins registry > 1 MiB still tracks changes inside installed plugin .flow files.
	hugeComment := "# " + strings.Repeat("x", (1<<20)+1024) + "\n"
	writeFiles(t, dir, map[string]string{
		"plugins":                      hugeComment + "- name: big\n  version: '1'\n  source: big\n",
		".inode/plugins/big/plugin":    "name: big\nversion: '1'\ndoc: Big plugin\n",
		".inode/plugins/big/demo.flow": "outputs: {text: one}\n",
	})
	beforeFlow := projectRevision(dir, nil)
	writeFiles(t, dir, map[string]string{".inode/plugins/big/demo.flow": "outputs: {text: two}\n"})
	if afterFlow := projectRevision(dir, nil); afterFlow == beforeFlow {
		t.Fatalf("installed plugin .flow edit was missed with >1 MiB plugins registry")
	}

	// Hard-linked alias.flow -> .inode/secrets/fake.secret must not leak in-place secret updates.
	secretPath := filepath.Join(dir, ".inode", "secrets", "fake.secret")
	hardAlias := filepath.Join(dir, "hard.flow")
	if err := os.Link(secretPath, hardAlias); err != nil {
		t.Fatal(err)
	}
	beforeHard := projectRevision(dir, nil)
	if err := os.WriteFile(secretPath, []byte("secret-three"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := projectRevision(dir, nil); got != beforeHard {
		t.Fatalf("hard-linked hard.flow leaked secret value change: %q -> %q", beforeHard, got)
	}

	// Relative in-root symlink rel.flow -> real.flow must never be opened or hashed.
	writeFiles(t, dir, map[string]string{"real.flow": "outputs: {text: real}\n"})
	if err := os.Symlink("real.flow", filepath.Join(dir, "rel.flow")); err != nil {
		t.Fatal(err)
	}
	dirRoot, err := openConfinedRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer dirRoot.close()
	if status, _, _, _, _ := dirRoot.readRegularFile("rel.flow", maxWatchHashSize, nil); status != "symlink" {
		t.Fatalf("relative in-root symlink: got status %q, want %q", status, "symlink")
	}

	// Named pipe (FIFO) pipe.flow must be skipped without blocking.
	if err := unix.Mkfifo(filepath.Join(dir, "pipe.flow"), 0644); err != nil {
		t.Fatal(err)
	}
	done := make(chan string, 1)
	go func() {
		status, _, _, _, _ := dirRoot.readRegularFile("pipe.flow", maxWatchHashSize, nil)
		_ = projectRevision(dir, nil)
		done <- status
	}()
	select {
	case status := <-done:
		if status != "skip" {
			t.Fatalf("FIFO pipe.flow: got status %q, want %q", status, "skip")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("projectRevision / readRegularFile blocked on FIFO")
	}

	// Candidate path that is a FIFO or relative symlink dir never blocks openSubdir / projectRevision.
	if err := unix.Mkfifo(filepath.Join(dir, "candfifo"), 0644); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, dir, map[string]string{"realdir/plugin": "name: realdir\nversion: '1'\ndoc: Real\n"})
	if err := os.Symlink("realdir", filepath.Join(dir, "symcand")); err != nil {
		t.Fatal(err)
	}
	candDone := make(chan struct{}, 1)
	go func() {
		if sub, err := dirRoot.openSubdir("candfifo"); err == nil {
			sub.close()
			t.Error("openSubdir accepted FIFO candidate")
		}
		if sub, err := dirRoot.openSubdir("symcand"); err == nil {
			sub.close()
			t.Error("openSubdir accepted symlink candidate dir")
		}
		_ = projectRevision(dir, nil)
		candDone <- struct{}{}
	}()
	select {
	case <-candDone:
	case <-time.After(2 * time.Second):
		t.Fatal("openSubdir / projectRevision blocked on candidate FIFO or symlink dir")
	}

	// unlink removes single local child and treats ENOENT as nil while rejecting traversal names.
	writeFiles(t, dir, map[string]string{"unlinkme.txt": "bye"})
	if err := dirRoot.unlink("unlinkme.txt"); err != nil {
		t.Fatalf("unlink existing file: %v", err)
	}
	if err := dirRoot.unlink("unlinkme.txt"); err != nil {
		t.Fatalf("unlink ENOENT should return nil: %v", err)
	}
	if err := dirRoot.unlink("../escape"); err == nil {
		t.Fatal("unlink must reject non-local name")
	}

	// L1: Large >1 MiB file returns "large" with metadata only and nil data;
	// repeated polls with a >8 MiB plugins registry reuse cached names while catching edits.
	bigFile := filepath.Join(dir, "huge.flow")
	if err := os.WriteFile(bigFile, make([]byte, (1<<20)+16), 0644); err != nil {
		t.Fatal(err)
	}
	status, data, size, _, _ := dirRoot.readRegularFile("huge.flow", maxWatchHashSize, nil)
	if status != "large" || data != nil || size != (1<<20)+16 {
		t.Fatalf("large file early metadata return: status=%q len(data)=%d size=%d", status, len(data), size)
	}
	hugeRegComment := "# " + strings.Repeat("y", (8<<20)+1024) + "\n"
	writeFiles(t, dir, map[string]string{
		"plugins":                       hugeRegComment + "- name: big\n  version: '1'\n  source: big\n",
		".inode/plugins/big/demo.flow":  "outputs: {text: v1}\n",
		".inode/plugins/big2/plugin":    "name: big2\nversion: '1'\ndoc: Big2\n",
		".inode/plugins/big2/demo.flow": "outputs: {text: v1}\n",
	})
	var state watchState
	r1 := projectRevisionState(dir, nil, &state)
	if !strings.HasPrefix(state.pluginsKey, "large:") || !reflect.DeepEqual(state.pluginsNames, []string{"big"}) {
		t.Fatalf("unexpected cached watch state: %+v", state)
	}
	// Same key reuses cached names slice while still noticing installed plugin .flow edits.
	firstSlice := &state.pluginsNames[0]
	writeFiles(t, dir, map[string]string{".inode/plugins/big/demo.flow": "outputs: {text: v2}\n"})
	r2 := projectRevisionState(dir, nil, &state)
	if r2 == r1 || &state.pluginsNames[0] != firstSlice {
		t.Fatalf("expected cached plugin names reuse and revision bump: r1=%q r2=%q", r1, r2)
	}
	// Updating plugins invalidates cache and picks up big2.
	writeFiles(t, dir, map[string]string{
		"plugins": hugeRegComment + "- name: big\n  version: '1'\n  source: big\n- name: big2\n  version: '1'\n  source: big2\n",
	})
	r3 := projectRevisionState(dir, nil, &state)
	if !reflect.DeepEqual(state.pluginsNames, []string{"big", "big2"}) {
		t.Fatalf("cache did not refresh after plugins edit: %+v", state.pluginsNames)
	}
	writeFiles(t, dir, map[string]string{".inode/plugins/big2/demo.flow": "outputs: {text: v2}\n"})
	if r4 := projectRevisionState(dir, nil, &state); r4 == r3 {
		t.Fatalf("edit in newly listed big2 plugin .flow was missed")
	}
}

func TestWatchConcurrentDirFIFOSwap(t *testing.T) {
	prev := folderInterval
	folderInterval = 2 * time.Millisecond
	t.Cleanup(func() { folderInterval = prev })

	dir := t.TempDir()
	swapDir := filepath.Join(dir, "candswap")
	dirStaging := filepath.Join(dir, ".dir-stage")
	fifoStaging := filepath.Join(dir, ".fifo-stage")
	writeFiles(t, dirStaging, map[string]string{"plugin": "name: candswap\nversion: '1'\ndoc: Swap\n"})
	if err := unix.Mkfifo(fifoStaging, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dirStaging, swapDir); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	w := newProjectWatcher(ctx, dir, nil)
	ch, _, ok := w.subscribe()
	if !ok {
		t.Fatal("subscribe failed")
	}
	stopSwap := make(chan struct{})
	swapDone := make(chan struct{})
	go func() {
		defer close(swapDone)
		isDir := true
		for {
			select {
			case <-stopSwap:
				return
			default:
			}
			if isDir {
				_ = os.Rename(swapDir, dirStaging)
				_ = os.Rename(fifoStaging, swapDir)
			} else {
				_ = os.Rename(swapDir, fifoStaging)
				_ = os.Rename(dirStaging, swapDir)
			}
			isDir = !isDir
		}
	}()
	time.Sleep(150 * time.Millisecond)
	close(stopSwap)
	<-swapDone
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		w.unsubscribe(ch)
		w.close()
	}()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("watcher close blocked after concurrent dir<->FIFO swap")
	}
}

func TestWatchLargeRegistryReplacement(t *testing.T) {
	dir := t.TempDir()
	padding := "# " + strings.Repeat("x", maxWatchHashSize) + "\n"
	writeFiles(t, dir, map[string]string{
		"plugins":                      padding + "- name: old\n  version: '1'\n  source: old\n",
		"replacement":                  padding + "- name: new\n  version: '1'\n  source: new\n",
		".inode/plugins/new/demo.flow": "outputs: {text: one}\n",
	})
	// An atomic replacement can preserve both size and modification time.
	registry := filepath.Join(dir, "plugins")
	replacement := filepath.Join(dir, "replacement")
	stamp := time.Unix(1700000000, 0)
	for _, path := range []string{registry, replacement} {
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	var state watchState
	projectRevisionState(dir, nil, &state)
	if err := os.Rename(replacement, registry); err != nil {
		t.Fatal(err)
	}
	before := projectRevisionState(dir, nil, &state)
	writeFiles(t, dir, map[string]string{".inode/plugins/new/demo.flow": "outputs: {text: two}\n"})
	if projectRevisionState(dir, nil, &state) == before {
		t.Fatalf("missed flow edit after registry replacement, watching %v", state.pluginsNames)
	}
}

func TestWatchTransientPluginsFailureRetries(t *testing.T) {
	for _, tc := range []struct {
		name   string
		prefix string
	}{
		{"small", ""},
		{"large", "# " + strings.Repeat("z", (1<<20)+1024) + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			pluginsContent := tc.prefix + "- name: retryplug\n  version: '1'\n  source: retryplug\n"
			pluginsPath := filepath.Join(dir, "plugins")
			writeFiles(t, dir, map[string]string{
				"plugins":                            pluginsContent,
				".inode/plugins/retryplug/plugin":    "name: retryplug\nversion: '1'\ndoc: Retry\n",
				".inode/plugins/retryplug/demo.flow": "outputs: {text: v1}\n",
			})
			var state watchState
			_ = projectRevisionState(dir, nil, &state)
			if state.pluginsKey == "" || !reflect.DeepEqual(state.pluginsNames, []string{"retryplug"}) {
				t.Fatalf("expected valid cached state, got %+v", state)
			}

			// Transiently replace plugins with malformed YAML; must NOT cache invalid result.
			writeFiles(t, dir, map[string]string{"plugins": tc.prefix + "[\n"})
			_ = projectRevisionState(dir, nil, &state)
			if state.pluginsKey != "" || len(state.pluginsNames) != 0 {
				t.Fatalf("malformed plugins must reset cache validity: %+v", state)
			}

			// Transiently replace plugins with a non-regular file (FIFO -> "skip"); must NOT cache.
			if err := os.Remove(pluginsPath); err != nil {
				t.Fatal(err)
			}
			if err := unix.Mkfifo(pluginsPath, 0644); err != nil {
				t.Fatal(err)
			}
			_ = projectRevisionState(dir, nil, &state)
			if state.pluginsKey != "" || len(state.pluginsNames) != 0 {
				t.Fatalf("skipped/unreadable plugins must reset cache validity: %+v", state)
			}

			// Restore valid plugins and verify next poll retries and tracks installed plugin flow edits.
			if err := os.Remove(pluginsPath); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(pluginsPath, []byte(pluginsContent), 0644); err != nil {
				t.Fatal(err)
			}
			before := projectRevisionState(dir, nil, &state)
			if state.pluginsKey == "" || !reflect.DeepEqual(state.pluginsNames, []string{"retryplug"}) {
				t.Fatalf("expected cache recovery after restore, got %+v", state)
			}
			writeFiles(t, dir, map[string]string{".inode/plugins/retryplug/demo.flow": "outputs: {text: v2}\n"})
			if after := projectRevisionState(dir, nil, &state); after == before {
				t.Fatalf("installed plugin .flow edit was missed after transient plugins failure")
			}
		})
	}
}

func TestRunBasedOnVersionGuard(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	p := fileProject(t, map[string]string{
		"job.flow": "outputs: {text: v1}\n",
	})
	client := runningBackend(t, p.dir)
	var node Node
	if err := json.Unmarshal(request(t, client, "show", "job")[0], &node); err != nil || node.Version == "" {
		t.Fatalf("show job: %+v, %v", node, err)
	}
	var id string
	if err := json.Unmarshal(request(t, client, "run", "job", Values{}, "", node.Version)[0], &id); err != nil {
		t.Fatal(err)
	}
	if run := finishProcessRun(t, client, id); run.State != "done" || run.Outputs["text"] != "v1" {
		t.Fatalf("run with matching basedOn: %+v", run)
	}

	// Overwrite job.flow with a side effect; stale basedOn must fail without running it.
	writeFiles(t, p.dir, map[string]string{
		"job.flow": "steps:\n  w: {use: file.write, in: {path: " + marker + ", text: boom}}\noutputs: {text: =w.path}\n",
	})
	err := client.Call(t.Context(), "run", []any{"job", Values{}, "", node.Version}, func(json.RawMessage) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "changed on disk") {
		t.Fatalf("expected changed on disk error for stale basedOn, got %v", err)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatalf("stale basedOn run still executed disk side effect: %v", statErr)
	}
}
