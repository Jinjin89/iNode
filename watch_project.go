package inode

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type WatchEvent struct {
	Revision string `json:"revision"`
	Runs     uint64 `json:"runs"`
}

type watchState struct {
	pluginsKey   string
	pluginsNames []string
}

type projectWatcher struct {
	dir      string
	host     *pluginHost
	ctx      context.Context
	mu       sync.Mutex
	revision string
	runs     uint64
	running  bool
	subs     map[chan WatchEvent]struct{}
	stop     chan struct{}
	done     chan struct{}
}

func newProjectWatcher(ctx context.Context, dir string, host *pluginHost) *projectWatcher {
	return &projectWatcher{
		dir:  dir,
		host: host,
		ctx:  ctx,
		subs: map[chan WatchEvent]struct{}{},
	}
}

func (w *projectWatcher) subscribe() (chan WatchEvent, WatchEvent, bool) {
	ch := make(chan WatchEvent, 1)
	w.mu.Lock()
	if w.ctx.Err() != nil {
		w.mu.Unlock()
		return nil, WatchEvent{}, false
	}
	if !w.running {
		var state watchState
		w.revision = projectRevisionState(w.dir, w.host, &state)
		w.running = true
		w.stop = make(chan struct{})
		w.done = make(chan struct{})
		go w.loop(w.stop, w.done, state)
	}
	event := WatchEvent{Revision: w.revision, Runs: w.runs}
	w.subs[ch] = struct{}{}
	w.mu.Unlock()
	return ch, event, true
}

func (w *projectWatcher) unsubscribe(ch chan WatchEvent) {
	w.mu.Lock()
	delete(w.subs, ch)
	var done chan struct{}
	if len(w.subs) == 0 && w.running {
		w.running = false
		close(w.stop)
		done = w.done
	}
	w.mu.Unlock()
	if done != nil {
		<-done
	}
}

func (w *projectWatcher) close() {
	w.mu.Lock()
	var done chan struct{}
	if w.running {
		w.running = false
		close(w.stop)
		done = w.done
	}
	w.mu.Unlock()
	if done != nil {
		<-done
	}
}

func (w *projectWatcher) loop(stop <-chan struct{}, done chan struct{}, state watchState) {
	defer close(done)
	interval := folderInterval
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-w.ctx.Done():
			return
		case <-stop:
			return
		case <-ticker.C:
		}
		rev := projectRevisionState(w.dir, w.host, &state)
		w.mu.Lock()
		select {
		case <-stop:
			w.mu.Unlock()
			return
		default:
		}
		if rev != w.revision {
			w.revision = rev
			w.broadcastLocked(WatchEvent{Revision: rev, Runs: w.runs})
		}
		w.mu.Unlock()
	}
}

func (w *projectWatcher) broadcastLocked(event WatchEvent) {
	for sub := range w.subs {
		// All sends hold mu, so draining the single slot guarantees space.
		select {
		case <-sub:
		default:
		}
		sub <- event
	}
}

func (w *projectWatcher) notifyRuns() {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.runs++
	if w.running && len(w.subs) > 0 {
		w.broadcastLocked(WatchEvent{Revision: w.revision, Runs: w.runs})
	}
}

func (b *backend) watch(ctx context.Context, send func(any) error) error {
	ch, initial, ok := b.watcher.subscribe()
	if !ok {
		return b.ctx.Err()
	}
	defer b.watcher.unsubscribe(ch)
	if err := send(initial); err != nil {
		return err
	}
	for {
		select {
		case event := <-ch:
			if err := send(event); err != nil {
				return err
			}
		case <-ctx.Done():
			return ctx.Err()
		case <-b.ctx.Done():
			return b.ctx.Err()
		}
	}
}

const maxWatchHashSize = 1 << 20

type fileIdentity struct {
	dev uint64
	ino uint64
}

type confinedDir struct {
	fd int
}

func isSingleName(name string) bool {
	return name != "" && name != "." && name != ".." && filepath.IsLocal(name) && filepath.Base(name) == name
}

// openConfinedRoot opens dir itself with O_RDONLY|O_DIRECTORY|O_NONBLOCK|O_CLOEXEC.
func openConfinedRoot(dir string) (*confinedDir, error) {
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return &confinedDir{fd: fd}, nil
}

func (d *confinedDir) close() error {
	if d == nil || d.fd < 0 {
		return nil
	}
	fd := d.fd
	d.fd = -1
	return unix.Close(fd)
}

// openSubdir opens a single local child component relative to d.fd in ONE syscall.
func (d *confinedDir) openSubdir(name string) (*confinedDir, error) {
	if !isSingleName(name) {
		return nil, os.ErrInvalid
	}
	fd, err := unix.Openat(d.fd, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return &confinedDir{fd: fd}, nil
}

// readdirnames opens "." relative to d.fd and returns entry names via Readdirnames(-1).
func (d *confinedDir) readdirnames() ([]string, error) {
	dupFD, err := unix.Openat(d.fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(dupFD), ".")
	defer f.Close()
	return f.Readdirnames(-1)
}

// lstatRegularID stats a single child component via Fstatat(AT_SYMLINK_NOFOLLOW) without opening it.
func (d *confinedDir) lstatRegularID(name string) (fileIdentity, bool) {
	if !isSingleName(name) {
		return fileIdentity{}, false
	}
	var st unix.Stat_t
	if err := unix.Fstatat(d.fd, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return fileIdentity{}, false
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return fileIdentity{}, false
	}
	return fileIdentity{dev: uint64(st.Dev), ino: uint64(st.Ino)}, true
}

// readRegularFile opens a single child component relative to d.fd in ONE syscall
// without following symlinks or blocking on FIFOs.
func (d *confinedDir) readRegularFile(name string, limit int64, forbidden []fileIdentity) (status string, data []byte, size int64, modNano int64, id fileIdentity) {
	if !isSingleName(name) {
		return "skip", nil, 0, 0, fileIdentity{}
	}
	fd, err := unix.Openat(d.fd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		switch {
		case errors.Is(err, unix.ENOENT):
			return "absent", nil, 0, 0, fileIdentity{}
		case errors.Is(err, unix.ELOOP):
			return "symlink", nil, 0, 0, fileIdentity{}
		default:
			// Some BSDs report EMLINK or EFTYPE for O_NOFOLLOW.
			var st unix.Stat_t
			if unix.Fstatat(d.fd, name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFLNK {
				return "symlink", nil, 0, 0, fileIdentity{}
			}
			return "skip", nil, 0, 0, fileIdentity{}
		}
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		return "skip", nil, 0, 0, fileIdentity{}
	}
	id = fileIdentity{dev: uint64(st.Dev), ino: uint64(st.Ino)}
	if slices.Contains(forbidden, id) {
		return "skip", nil, 0, 0, fileIdentity{}
	}
	finfo, err := file.Stat()
	if err != nil || !finfo.Mode().IsRegular() {
		return "skip", nil, 0, 0, fileIdentity{}
	}
	size, modNano = finfo.Size(), finfo.ModTime().UnixNano()
	if limit > 0 && size > limit {
		return "large", nil, size, modNano, id
	}
	if limit > 0 {
		data, err = io.ReadAll(io.LimitReader(file, limit+1))
		if err != nil {
			return "skip", nil, 0, 0, fileIdentity{}
		}
		if int64(len(data)) > limit {
			return "large", nil, size, modNano, id
		}
		return "file", data, size, modNano, id
	}
	data, err = io.ReadAll(file)
	if err != nil {
		return "skip", nil, 0, 0, fileIdentity{}
	}
	return "file", data, size, modNano, id
}

// unlink removes a single child component relative to d.fd, treating ENOENT as nil.
func (d *confinedDir) unlink(name string) error {
	if !isSingleName(name) {
		return os.ErrInvalid
	}
	err := unix.Unlinkat(d.fd, name, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	return err
}

// secretFileIDs traverses dirRoot -> ".inode" -> "secrets" via openSubdir and collects
// regular non-symlink file identities (without opening them) plus sorted non-directory *.secret names.
func secretFileIDs(dirRoot *confinedDir) (ids []fileIdentity, names []string) {
	inodeDir, err := dirRoot.openSubdir(".inode")
	if err != nil {
		return nil, nil
	}
	defer inodeDir.close()
	secretsDir, err := inodeDir.openSubdir("secrets")
	if err != nil {
		return nil, nil
	}
	defer secretsDir.close()
	entries, err := secretsDir.readdirnames()
	if err != nil {
		return nil, nil
	}
	for _, name := range entries {
		if id, ok := secretsDir.lstatRegularID(name); ok {
			ids = append(ids, id)
		}
		if strings.HasSuffix(name, ".secret") {
			var st unix.Stat_t
			if err := unix.Fstatat(secretsDir.fd, name, &st, unix.AT_SYMLINK_NOFOLLOW); err == nil && st.Mode&unix.S_IFMT != unix.S_IFDIR {
				names = append(names, name)
			}
		}
	}
	slices.Sort(names)
	return ids, names
}

// Fingerprint project definitions, secret names and live plugin state without
// loading a Project or starting plugins. Each poller owns its registry cache.
func projectRevisionState(dir string, host *pluginHost, state *watchState) string {
	h := sha256.New()
	writeWatchRecord := func(parts ...string) {
		for _, part := range parts {
			_, _ = io.WriteString(h, strconv.Itoa(len(part)))
			_, _ = io.WriteString(h, ":")
			_, _ = io.WriteString(h, part)
			_, _ = io.WriteString(h, "\n")
		}
		_, _ = io.WriteString(h, "\x00")
	}

	if dirRoot, err := openConfinedRoot(dir); err == nil {
		defer dirRoot.close()

		inodeDir, inodeErr := dirRoot.openSubdir(".inode")
		if inodeErr == nil {
			defer inodeDir.close()
		}

		secretIDs, secretNames := secretFileIDs(dirRoot)

		hashFile := func(d *confinedDir, label, name string, emitAbsent bool) {
			status, data, size, mtime, _ := d.readRegularFile(name, maxWatchHashSize, secretIDs)
			switch status {
			case "absent":
				if emitAbsent {
					writeWatchRecord(label, "absent")
				}
			case "symlink":
				writeWatchRecord(label, "symlink")
			case "large":
				writeWatchRecord(label, "large", strconv.FormatInt(size, 10), strconv.FormatInt(mtime, 10))
			case "file":
				sum := sha256.Sum256(data)
				writeWatchRecord(label, "file", hex.EncodeToString(sum[:]))
			}
		}
		hashDirSuffix := func(d *confinedDir, label, suffix string) {
			entries, err := d.readdirnames()
			if err != nil {
				return
			}
			names := []string{}
			for _, name := range entries {
				if strings.HasSuffix(name, suffix) {
					names = append(names, name)
				}
			}
			slices.Sort(names)
			for _, name := range names {
				hashFile(d, label+"/"+name, name, false)
			}
		}

		// 1. Root workflows, nodes, triggers, and plugin listing.
		hashDirSuffix(dirRoot, "flow", ".flow")
		if nodesDir, err := dirRoot.openSubdir("nodes"); err == nil {
			hashDirSuffix(nodesDir, "node", ".node")
			nodesDir.close()
		}
		if triggersDir, err := dirRoot.openSubdir("triggers"); err == nil {
			hashDirSuffix(triggersDir, "trigger", ".flow")
			triggersDir.close()
		}

		// Parse the same bytes we hashed. For large registries, verify the
		// full read matches the file whose metadata we used.
		status, data, size, mtime, id := dirRoot.readRegularFile("plugins", maxWatchHashSize, secretIDs)
		key := ""
		switch status {
		case "absent", "symlink":
			writeWatchRecord("plugins", status)
		case "file":
			sum := sha256.Sum256(data)
			digest := hex.EncodeToString(sum[:])
			writeWatchRecord("plugins", "file", digest)
			key = "file:" + digest
		case "large":
			writeWatchRecord("plugins", "large", strconv.FormatInt(size, 10), strconv.FormatInt(mtime, 10))
			key = fmt.Sprintf("large:%d:%d:%d:%d", id.dev, id.ino, size, mtime)
			if key != state.pluginsKey {
				st, full, n, mod, current := dirRoot.readRegularFile("plugins", 0, secretIDs)
				if st == "file" && current == id && n == size && mod == mtime {
					data = full
				} else {
					key = ""
				}
			}
		}
		if key != state.pluginsKey {
			*state = watchState{}
			if key != "" {
				if names, ok := parseWatchPluginNames(data); ok {
					*state = watchState{pluginsKey: key, pluginsNames: names}
				}
			}
		}

		// 2. Installed plugin manifests, flows, and nodes (parsed directly without launching processes).
		if inodeDir != nil {
			if pluginsDir, err := inodeDir.openSubdir("plugins"); err == nil {
				for _, name := range state.pluginsNames {
					if pDir, err := pluginsDir.openSubdir(name); err == nil {
						hashFile(pDir, "plugin/"+name+"/manifest", "plugin", true)
						hashDirSuffix(pDir, "plugin/"+name+"/flow", ".flow")
						if pNodes, err := pDir.openSubdir("nodes"); err == nil {
							hashDirSuffix(pNodes, "plugin/"+name+"/node", ".node")
							pNodes.close()
						}
						pDir.close()
					}
				}
				pluginsDir.close()
			}
		}

		// 3. Shallow candidate local plugin manifests (skipping absent manifests so empty dirs emit nothing).
		if entries, err := dirRoot.readdirnames(); err == nil {
			names := make([]string, 0, len(entries))
			for _, name := range entries {
				if strings.HasPrefix(name, ".") || name == "nodes" || name == "triggers" {
					continue
				}
				names = append(names, name)
			}
			slices.Sort(names)
			for _, name := range names {
				subDir, err := dirRoot.openSubdir(name)
				if err != nil {
					continue
				}
				hashFile(subDir, "candidate/"+name, "plugin", false)
				subDir.close()
			}
		}

		// 4. Stored secret names only (never read secret values).
		for _, name := range secretNames {
			writeWatchRecord("secret", name)
		}
	}

	// 5. Live plugin host state snapshot.
	writeWatchRecord("host", host.snapshot())
	return hex.EncodeToString(h.Sum(nil))
}

func parseWatchPluginNames(data []byte) ([]string, bool) {
	var plugins []pluginManifest
	if err := decodeYAML(data, &plugins); err != nil {
		return nil, false
	}
	seen := map[string]bool{}
	names := []string{}
	for _, plugin := range plugins {
		if plugin.Name == "" || !filepath.IsLocal(plugin.Name) || filepath.Base(plugin.Name) != plugin.Name || seen[plugin.Name] {
			continue
		}
		seen[plugin.Name] = true
		names = append(names, plugin.Name)
	}
	slices.Sort(names)
	return names, true
}
