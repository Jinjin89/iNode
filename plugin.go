package inode

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"

	"go.yaml.in/yaml/v3"
	"golang.org/x/sys/unix"
)

type pluginManifest struct {
	Name     string            `json:"name" yaml:"name"`
	Version  string            `json:"version" yaml:"version"`
	Source   string            `json:"source,omitempty" yaml:"source,omitempty"`
	Doc      string            `json:"doc,omitempty" yaml:"doc,omitempty"`
	Accesses []string          `json:"accesses,omitempty" yaml:"accesses,omitempty"`
	Setup    any               `json:"setup,omitempty" yaml:"setup,omitempty"`
	Process  any               `json:"process,omitempty" yaml:"process,omitempty"`
	Env      map[string]string `json:"env,omitempty" yaml:"env,omitempty"`
	Adapter  Values            `json:"adapter,omitempty" yaml:"adapter,omitempty"`
}

func decodePluginManifest(data []byte) (Plugin, error) {
	var m pluginManifest
	if err := decodeYAML(data, &m); err != nil {
		return Plugin{}, err
	}
	return Plugin{
		Name:     m.Name,
		Version:  m.Version,
		Source:   m.Source,
		Doc:      m.Doc,
		Accesses: m.Accesses,
		Setup:    m.Setup,
		Process:  m.Process,
		Env:      m.Env,
		Adapter:  m.Adapter,
	}, nil
}

func readPluginManifest(store *confinedDir, name string) (Plugin, []byte, error) {
	dir, err := store.openSubdir(name)
	if err != nil {
		return Plugin{}, nil, err
	}
	defer dir.close()
	status, data, _, _, _ := dir.readRegularFile("plugin", 1<<20, nil)
	if status != "file" {
		return Plugin{}, nil, fmt.Errorf("use a readable regular file up to 1 MiB for the plugin manifest (found %s)", status)
	}
	plugin, err := decodePluginManifest(data)
	if err != nil {
		return Plugin{}, nil, fmt.Errorf("%s/plugin: %w", name, err)
	}
	return plugin, data, nil
}

// SanitizeTerminal escapes control runes (including CR, LF, tab, and ANSI escapes)
// so untrusted plugin metadata cannot spoof or overwrite terminal output.
func SanitizeTerminal(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if unicode.IsControl(r) {
			quoted := strconv.QuoteRune(r)
			b.WriteString(quoted[1 : len(quoted)-1])
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type Plugin struct {
	Revision    string            `json:"revision,omitempty" yaml:"-"`
	Name        string            `json:"name" yaml:"name"`
	Version     string            `json:"version" yaml:"version"`
	Source      string            `json:"source,omitempty" yaml:"source,omitempty"`
	Doc         string            `json:"doc,omitempty" yaml:"doc,omitempty"`
	Accesses    []string          `json:"accesses,omitempty" yaml:"accesses,omitempty"`
	Setup       any               `json:"setup,omitempty" yaml:"setup,omitempty"`
	Process     any               `json:"process,omitempty" yaml:"process,omitempty"`
	Env         map[string]string `json:"env,omitempty" yaml:"env,omitempty"`
	Adapter     Values            `json:"adapter,omitempty" yaml:"adapter,omitempty"`
	State       string            `json:"state,omitempty" yaml:"-"`
	Error       string            `json:"error,omitempty" yaml:"-"`
	Preparation *Prepared         `json:"preparation,omitempty" yaml:"-"`
}

func (plugin *Plugin) validate() error {
	if !portName(plugin.Name) || !filepath.IsLocal(plugin.Name) || filepath.Base(plugin.Name) != plugin.Name {
		return fmt.Errorf("rename plugin %q to a nonempty name without dots, equals signs or path separators", plugin.Name)
	}
	if plugin.Version == "" {
		return fmt.Errorf("plugin %q: supply a version", plugin.Name)
	}
	for _, key := range []string{"setup", "process"} {
		value := plugin.Setup
		if key == "process" {
			value = plugin.Process
		}
		if value == nil {
			continue
		}
		args, err := argumentList(value, key)
		if err == nil {
			_, err = arguments(args, nil, key, true)
		}
		if err != nil {
			return err
		}
		argv, err := arguments(args, nil, key, false)
		if err != nil {
			return err
		}
		normalized, _ := jsonData[any](argv)
		if key == "process" {
			plugin.Process = normalized
		} else {
			plugin.Setup = normalized
		}
	}
	for name, secret := range plugin.Env {
		if plugin.Process == nil || name == "" || strings.ContainsAny(name, "=\x00") || secret == "" || !filepath.IsLocal(secret) || filepath.Base(secret) != secret {
			return fmt.Errorf("env.%s: bind an environment variable to a stored secret name for process", name)
		}
	}
	return nil
}

func (p *Project) pluginDir(name string) string {
	return filepath.Join(p.dir, ".inode", "plugins", name)
}

// Explain redirects before creating a wrapper or stopping a process. Actual
// writes and removals still open each directory without following links.
func checkPluginStorage(dir string) error {
	for _, name := range []string{".inode", ".inode/plugins"} {
		info, err := os.Lstat(filepath.Join(dir, name))
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s is a symbolic link; use a real folder in the project to manage plugins", name)
		}
	}
	return nil
}

func readPlugins(dir string) ([]Plugin, error) {
	records := []pluginManifest{}
	if err := readYAML(filepath.Join(dir, "plugins"), &records); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	store, _ := openPluginStorage(dir, "plugins", false)
	defer store.close()
	plugins := make([]Plugin, len(records))
	seen := map[string]bool{}
	for i, m := range records {
		plugin := Plugin{Name: m.Name, Version: m.Version, Source: m.Source, Doc: m.Doc, Accesses: m.Accesses, Setup: m.Setup, Process: m.Process, Env: m.Env, Adapter: m.Adapter}
		if err := plugin.validate(); err != nil {
			return nil, err
		}
		if plugin.Source == "" || seen[plugin.Name] {
			return nil, fmt.Errorf("plugins: list %q once, with its source", plugin.Name)
		}
		seen[plugin.Name] = true
		plugin.State = "missing"
		plugins[i] = plugin
		if store == nil {
			continue
		}
		installed, _, err := readPluginManifest(store, plugin.Name)
		if err == nil && installed.Name == plugin.Name && installed.Version == plugin.Version {
			if err := installed.validate(); err != nil {
				plugins[i].State, plugins[i].Error = "unavailable", fmt.Sprintf("Plugin %q is unavailable (%v). Add the plugin again.", plugin.Name, err)
				continue
			}
			installed.Source, installed.State = plugin.Source, "installed"
			plugins[i] = installed
		}
	}
	return plugins, nil
}

func (b *backend) plugins() ([]Plugin, error) {
	plugins, err := readPlugins(b.dir)
	for i, plugin := range plugins {
		if plugin.State == "installed" && plugin.Process != nil {
			plugins[i].State, plugins[i].Error = b.host.state(plugin.Name)
		}
	}
	return plugins, err
}

func (p *Project) lookup(name string) Node {
	if node, exists := p.nodes[name]; exists {
		return node
	}
	for _, plugin := range p.plugins {
		if plugin.State == "unavailable" && strings.HasPrefix(name, plugin.Name+".") {
			return Node{Name: name, problem: fmt.Errorf("%s", plugin.Error)}
		}
		if plugin.State == "missing" && strings.HasPrefix(name, plugin.Name+".") {
			return Node{Name: name, problem: fmt.Errorf("plugin %q version %s is listed but not installed; run inode add %s",
				plugin.Name, plugin.Version, plugin.Source)}
		}
	}
	return Node{Name: name, problem: fmt.Errorf("unknown node %q; choose a name from inode nodes", name)}
}

func (p *Project) Plugins() []Plugin { return p.plugins }

// A redirected .inode/plugins must never turn installation cleanup into
// recursive removal of a project folder.
func removePluginTree(parent *confinedDir, name string) error {
	if err := parent.unlink(name); err != unix.EISDIR && err != unix.EPERM {
		return err
	}
	sub, err := parent.openSubdir(name)
	if err != nil {
		return err
	}
	defer sub.close()
	// Setup may have left a populated read-only directory behind.
	var stat unix.Stat_t
	if err := unix.Fstat(sub.fd, &stat); err != nil {
		return err
	}
	if stat.Mode&0700 != 0700 {
		if err := unix.Fchmod(sub.fd, 0700); err != nil {
			return err
		}
	}
	names, err := sub.readdirnames()
	if err != nil {
		return err
	}
	for _, child := range names {
		if err := removePluginTree(sub, child); err != nil {
			return err
		}
	}
	return unix.Unlinkat(parent.fd, name, unix.AT_REMOVEDIR)
}

func (p *Project) removePluginFiles(name string) error {
	store, err := openPluginStorage(p.dir, "plugins", false)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		return err
	}
	defer store.close()
	return removePluginTree(store, name)
}

// The store may not exist yet. Its two components below the resolved
// project root cannot be redirects, even during plugin inspection.
func localPluginDir(dir, local string) (string, error) {
	if err := checkPluginStorage(dir); err != nil {
		return "", err
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	source, err := filepath.EvalSymlinks(local)
	if err != nil {
		return "", err
	}
	store := filepath.Join(root, ".inode", "plugins")
	rel, err := filepath.Rel(source, store)
	if err != nil {
		return "", err
	}
	if filepath.IsLocal(rel) {
		return "", errRecursivePlugin
	}
	info, err := os.Stat(source)
	if err != nil {
		return "", err
	}
	if err := checkPluginAncestors(info, store); err != nil {
		return "", err
	}
	return source, nil
}

var errRecursivePlugin = errors.New("choose a plugin folder that does not contain the project or its plugin store")

// A bind mount or case-insensitive filesystem can give one directory two names.
func checkPluginAncestors(source os.FileInfo, path string) error {
	for {
		info, err := os.Stat(path)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if err == nil && os.SameFile(source, info) {
			return errRecursivePlugin
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path = parent
	}
}

// Expose Open and symlink operations to CopyFS. Directory reads then go
// through Open too, including mounts nested below an otherwise safe source.
type pluginSourceFS struct {
	fs.ReadLinkFS
	store, stage os.FileInfo
}

func (src pluginSourceFS) Open(name string) (fs.File, error) {
	f, err := src.ReadLinkFS.Open(name)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && info.IsDir() && (os.SameFile(info, src.store) || os.SameFile(info, src.stage)) {
		err = errRecursivePlugin
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func copyPluginDir(local, stage string) error {
	storeInfo, err := os.Stat(filepath.Dir(stage))
	if err != nil {
		return err
	}
	stageInfo, err := os.Stat(stage)
	if err != nil {
		return err
	}
	return os.CopyFS(stage, pluginSourceFS{os.DirFS(local).(fs.ReadLinkFS), storeInfo, stageInfo})
}

// WalkDir orders siblings lexically and never follows a symlink. Frame each
// entry so that neither filenames nor contents can impersonate another entry.
func treeDigest(stage string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(stage, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || path == stage {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(stage, path)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%q %o ", filepath.ToSlash(rel), info.Mode())
		switch {
		case entry.IsDir():
		case info.Mode()&os.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			fmt.Fprintf(h, "%q", target)
		case info.Mode().IsRegular():
			file, err := os.Open(path)
			if err != nil {
				return err
			}
			defer file.Close()
			fmt.Fprintf(h, "%d:", info.Size())
			if _, err := io.CopyN(h, file, info.Size()); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unsupported plugin file %q", rel)
		}
		return nil
	})
	return fmt.Sprintf("sha256:%x", h.Sum(nil)), err
}

func (p *Project) fetchPlugin(ctx context.Context, source string) (Plugin, string, error) {
	store, err := openPluginStorage(p.dir, "plugins", true)
	if err != nil {
		return Plugin{}, "", err
	}
	defer store.close()
	temp := ".add-" + rand.Text()
	if err := unix.Mkdirat(store.fd, temp, 0700); err != nil {
		return Plugin{}, "", err
	}
	stage := p.pluginDir(temp)
	var revision string
	local := LocalPath(p.dir, source)
	if isStarterSource(source) {
		err = extractStarter(source, stage)
	} else if info, statErr := os.Stat(local); statErr == nil && info.IsDir() {
		if ambiguousPluginPath(local) {
			source = local
		} else {
			source, err = filepath.Rel(p.dir, local)
			source = EscapeLocalSource(filepath.ToSlash(source), false)
		}
		if err == nil {
			local, err = localPluginDir(p.dir, local)
		}
		if err == nil {
			err = copyPluginDir(local, stage)
		}
	} else {
		url, ref, _ := strings.Cut(source, "#")
		_, err = process(ctx, p.dir, nil, nil, nil, "git", "clone", "--", url, stage)
		if err == nil && ref != "" {
			var commit []byte
			commit, err = process(ctx, stage, nil, nil, nil, "git", "rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
			if err == nil {
				_, err = process(ctx, stage, nil, nil, nil, "git", "checkout", "--detach", strings.TrimSpace(string(commit)))
			}
		}
		if err == nil {
			var head []byte
			head, err = process(ctx, stage, nil, nil, nil, "git", "rev-parse", "HEAD")
			commit := strings.TrimSpace(string(head))
			if err == nil && len(commit) != 40 {
				err = fmt.Errorf("expected a 40-character git commit id")
			}
			revision = "git:" + commit
		}
	}
	if err == nil && revision == "" {
		revision, err = treeDigest(stage)
	}
	var plugin Plugin
	if err == nil {
		plugin, _, err = readPluginManifest(store, temp)
	}
	if err == nil {
		err = plugin.validate()
		if err != nil {
			err = fmt.Errorf("%s: %w", filepath.Join(stage, "plugin"), err)
		}
	}
	if err == nil && plugin.Doc == "" {
		err = fmt.Errorf("plugin %q: supply doc", plugin.Name)
	}
	if err != nil {
		removePluginTree(store, temp)
	}
	plugin.Source, plugin.Revision = source, revision
	return plugin, stage, err
}

func (p *Project) preparePlugin(ctx context.Context, source any) (Plugin, string, error) {
	if err := checkPluginStorage(p.dir); err != nil {
		return Plugin{}, "", err
	}
	if input, ok := source.(Values); ok {
		request := maps.Clone(input)
		delete(request, "revision")
		source = request
	}
	prepared, err := prepareSource(p.dir, source)
	if err != nil {
		return Plugin{}, "", err
	}
	if len(prepared.Editable) == 0 {
		location, _ := prepared.Input["source"].(string)
		return p.fetchPlugin(ctx, location)
	}
	name, _ := prepared.Input["name"].(string)
	plugin := Plugin{Preparation: &prepared, Source: name}
	if prepared.Manifest != nil {
		data, err := json.Marshal(prepared.Manifest)
		if err != nil {
			return Plugin{}, "", err
		}
		plugin, err = decodePluginManifest(data)
		plugin.Preparation, plugin.Source = &prepared, name
		plugin.Revision = "manifest:sha256:" + version(data)
		if err == nil {
			err = plugin.validate()
		}
		if err != nil {
			plugin.Error = err.Error()
		}
	}
	return plugin, "", nil
}

func (p *Project) InspectPlugin(ctx context.Context, source any) (Plugin, error) {
	plugin, stage, err := p.preparePlugin(ctx, source)
	if err == nil && stage != "" {
		err = p.removePluginFiles(filepath.Base(stage))
	}
	return plugin, err
}

// Moving within the confined parent preserves both directory and marker identity.
func movePluginEntry(parent *confinedDir, name, prefix string) (string, error) {
	aside := prefix + rand.Text()
	err := unix.Renameat(parent.fd, name, parent.fd, aside)
	if errors.Is(err, unix.ENOENT) {
		return "", nil
	}
	return aside, err
}

func backupPluginEntry(parent *confinedDir, name string) (func(bool) error, error) {
	backup, err := movePluginEntry(parent, name, ".backup-")
	if err != nil {
		return nil, err
	}
	return func(commit bool) error {
		if backup == "" {
			if !commit {
				return parent.unlink(name)
			}
			return nil
		}
		if commit {
			return removePluginTree(parent, backup)
		}
		return unix.Renameat(parent.fd, backup, parent.fd, name)
	}, nil
}

func (p *Project) Add(ctx context.Context, source any, out io.Writer) (result error) {
	input, _ := source.(Values)
	revision, pinned := input["revision"]
	changed := errors.New("plugin changed since inspection; inspect it again before installing")
	plugin, stage, err := p.preparePlugin(ctx, source)
	if err != nil {
		if pinned {
			return fmt.Errorf("%v: %w", changed, err)
		}
		return err
	}
	defer func() {
		if stage != "" {
			result = errors.Join(result, p.removePluginFiles(filepath.Base(stage)))
		}
	}()
	if pinned && (plugin.Revision == "" || revision != plugin.Revision) {
		return changed
	}
	store, err := openPluginStorage(p.dir, "plugins", true)
	if err != nil {
		return err
	}
	defer store.close()
	// Restore the previous installation, marker and wrapper before cleanup.
	var rejected string
	defer func() {
		if rejected != "" {
			if err := removePluginTree(store, rejected); err != nil {
				result = errors.Join(result, fmt.Errorf("clean up rejected plugin %q: %w", rejected, err))
			}
		}
	}()
	committed := false
	var generated []byte
	if draft := plugin.Preparation; draft != nil {
		if plugin.Error != "" {
			return errors.New(plugin.Error)
		}
		written, previous, err := draft.writeWrapper()
		if err != nil {
			return err
		}
		defer func() {
			if !committed {
				result = errors.Join(result, draft.restoreWrapper(written, previous))
			}
		}()
		generated = written
		plugin, stage, err = p.fetchPlugin(ctx, draft.Directory)
		if err != nil {
			return err
		}
	}
	temp := filepath.Base(stage)
	if _, err := fmt.Fprintf(out, "%s\t%s\n%s\nAccesses:\n", SanitizeTerminal(plugin.Name), SanitizeTerminal(plugin.Version), SanitizeTerminal(plugin.Doc)); err != nil {
		return err
	}
	for _, access := range plugin.Accesses {
		if _, err := fmt.Fprintf(out, "- %s\n", SanitizeTerminal(access)); err != nil {
			return err
		}
	}
	if plugin.Setup != nil {
		if _, err := fmt.Fprintf(out, "Setup: %s\n", SanitizeTerminal(CommandText(plugin.Setup.([]any)))); err != nil {
			return err
		}
	}
	if plugin.Process != nil {
		if _, err := fmt.Fprintf(out, "Program: %s\n", SanitizeTerminal(CommandText(plugin.Process.([]any)))); err != nil {
			return err
		}
		for _, key := range keys(plugin.Env) {
			if _, err := fmt.Fprintf(out, "%s from secret %s\n", SanitizeTerminal(key), SanitizeTerminal(plugin.Env[key])); err != nil {
				return err
			}
		}
	}
	staged, copied, err := readPluginManifest(store, temp)
	if err != nil {
		return err
	}
	staged.Source, staged.Revision = plugin.Source, plugin.Revision
	if staged.validate() != nil || !same(staged, plugin) || generated != nil && !bytes.Equal(generated, copied) {
		return changed
	}
	if generated == nil {
		if data, _ := p.generatedManifest(plugin); bytes.Equal(data, copied) {
			generated = data
		}
	}
	markers, err := openPluginStorage(p.dir, "generated", len(generated) > 0)
	if err == nil {
		defer markers.close()
		var stat unix.Stat_t
		if unix.Fstatat(markers.fd, plugin.Name, &stat, unix.AT_SYMLINK_NOFOLLOW) == nil && stat.Mode&unix.S_IFMT == unix.S_IFDIR {
			return fmt.Errorf("expected a generated marker file for plugin %q", plugin.Name)
		}
		finishMarker, err := backupPluginEntry(markers, plugin.Name)
		if err != nil {
			return err
		}
		defer func() { result = errors.Join(result, finishMarker(committed)) }()
	} else if len(generated) > 0 || !errors.Is(err, unix.ENOENT) && !errors.Is(err, unix.ENOTDIR) && !errors.Is(err, unix.ELOOP) {
		return err
	}
	finish, err := backupPluginEntry(store, plugin.Name)
	if err != nil {
		return err
	}
	defer func() {
		if !committed && stage == "" {
			var moveErr error
			rejected, moveErr = movePluginEntry(store, plugin.Name, ".rejected-")
			if moveErr != nil {
				result = errors.Join(result, fmt.Errorf("move rejected plugin aside: %w", moveErr))
				rejected = ""
			}
		}
		result = errors.Join(result, finish(committed))
	}()
	destination := p.pluginDir(plugin.Name)
	if err := unix.Renameat(store.fd, temp, store.fd, plugin.Name); err != nil {
		return err
	}
	stage = ""
	if len(generated) > 0 {
		if err := writeGeneratedMarker(p.dir, plugin.Name, generated); err != nil {
			return err
		}
	}
	if plugin.Setup != nil {
		raw := plugin.Setup.([]any)
		args := make([]string, len(raw))
		for i, arg := range raw {
			args[i] = arg.(string)
		}
		if _, err = process(ctx, destination, nil, nil, nil, args...); err != nil {
			return fmt.Errorf("plugin %q setup: %w", plugin.Name, err)
		}
	}
	installed, _, err := readPluginManifest(store, plugin.Name)
	if err == nil {
		err = installed.validate()
	}
	if err != nil {
		return fmt.Errorf("plugin %q manifest after setup: %w", plugin.Name, err)
	}
	installed.Source, installed.Revision = plugin.Source, plugin.Revision
	if !same(plugin, installed) {
		return fmt.Errorf("plugin %q manifest changed during setup; inspect it again before installing", plugin.Name)
	}
	if err := p.savePlugins(append(p.withoutPlugin(plugin.Name), plugin)); err != nil {
		return err
	}
	committed = true
	p.stopPlugin(plugin.Name)
	var logErr error
	if plugin.Process != nil && p.host != nil {
		_, logErr = fmt.Fprintln(out, "Starting program…")
	}
	return errors.Join(logErr, p.load())
}

func (p *Project) generatedManifest(plugin Plugin) ([]byte, fileIdentity) {
	local := filepath.Join(p.dir, plugin.Name)
	if isStarterSource(plugin.Source) || LocalPath(p.dir, plugin.Source) != local {
		return nil, fileIdentity{}
	}
	data, _, id, ok := generatedAdapter(p.dir, local, false)
	if !ok {
		return nil, fileIdentity{}
	}
	return data, id
}

func (p *Project) Remove(name string) error {
	if err := checkPluginStorage(p.dir); err != nil {
		return err
	}
	for _, plugin := range p.plugins {
		if plugin.Name != name {
			continue
		}
		data, id := p.generatedManifest(plugin)
		if err := p.remove(name); err != nil || data == nil {
			return err
		}
		// Shutdown may have edited or replaced the manifest. Unlink only
		// through the directory used to recheck it.
		root, err := openConfinedRoot(p.dir)
		if err != nil {
			return err
		}
		defer root.close()
		sub, err := root.openSubdir(name)
		if err != nil {
			return nil
		}
		defer sub.close()
		if !sameWrapper(sub, data, id) {
			return nil
		}
		if err := sub.unlink("plugin"); err != nil {
			return err
		}
		// Keep the folder when extra user files exist inside it.
		unix.Unlinkat(root.fd, name, unix.AT_REMOVEDIR)
		return nil
	}
	return fmt.Errorf("unknown plugin %q; choose a name from inode plugins", name)
}

func (p *Project) stopPlugin(name string) {
	if p.host != nil {
		p.host.mu.Lock()
		process := p.host.processes[name]
		delete(p.host.processes, name)
		p.host.generation++
		p.host.mu.Unlock()
		if process != nil {
			if process.started != nil {
				<-process.started
			}
			process.close()
		}
	}
}

func (p *Project) withoutPlugin(name string) []Plugin {
	next := []Plugin{}
	for _, plugin := range p.plugins {
		if plugin.Name != name {
			next = append(next, plugin)
		}
	}
	return next
}

func (p *Project) remove(name string) error {
	p.stopPlugin(name)
	if err := p.removePluginFiles(name); err != nil {
		return err
	}
	if err := removeGeneratedMarker(p.dir, name); err != nil {
		return err
	}
	next := p.withoutPlugin(name)
	if len(next) == len(p.plugins) {
		return nil
	}
	if err := p.savePlugins(next); err != nil {
		return err
	}
	return p.load()
}

func (p *Project) savePlugins(plugins []Plugin) error {
	records := make([]Plugin, len(plugins))
	for i, plugin := range plugins {
		records[i] = Plugin{Name: plugin.Name, Version: plugin.Version, Source: plugin.Source}
	}
	data, err := yaml.Marshal(records)
	if err != nil {
		return err
	}
	return writeFile(filepath.Join(p.dir, "plugins"), data, 0644, false)
}
