package inode

import (
	"embed"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

//go:embed examples/agy/plugin examples/agy/review_folder.flow
//go:embed examples/agy/nodes/ask.node examples/agy/nodes/extract.node examples/agy/nodes/edit.node examples/agy/nodes/agent.py examples/agy/nodes/agent_common.py
//go:embed examples/claude/plugin examples/claude/review_folder.flow
//go:embed examples/claude/nodes/ask.node examples/claude/nodes/extract.node examples/claude/nodes/edit.node examples/claude/nodes/agent.py examples/claude/nodes/agent_common.py
//go:embed examples/codex/plugin examples/codex/review_folder.flow
//go:embed examples/codex/nodes/ask.node examples/codex/nodes/extract.node examples/codex/nodes/edit.node examples/codex/nodes/agent.py examples/codex/nodes/agent_common.py
//go:embed examples/omp/plugin examples/omp/review_folder.flow
//go:embed examples/omp/nodes/ask.node examples/omp/nodes/extract.node examples/omp/nodes/edit.node examples/omp/nodes/agent.py examples/omp/nodes/agent_common.py
//go:embed examples/openai/plugin examples/openai/summarize_page.flow
//go:embed examples/openai/nodes/ask.node examples/openai/nodes/chat.node examples/openai/nodes/chat.py
var starterFS embed.FS

var starterPlugins = map[string]string{
	"starter:agy":    "examples/agy",
	"starter:claude": "examples/claude",
	"starter:codex":  "examples/codex",
	"starter:omp":    "examples/omp",
	"starter:openai": "examples/openai",
}

type PluginEntry struct {
	Name      string `json:"name"`
	Doc       string `json:"doc"`
	Source    string `json:"source"`
	Origin    string `json:"origin"`
	Installed bool   `json:"installed"`
}

func isStarterSource(source string) bool {
	return !strings.HasPrefix(source, "./") && strings.HasPrefix(source, "starter:")
}

// Cleaning an absolute path can change its target when ".." follows a symlink.
func ambiguousPluginPath(path string) bool {
	return filepath.IsAbs(path) && (strings.Contains(path, "/../") || strings.HasSuffix(path, "/.."))
}

func canonicalPluginSource(dir, source string) string {
	if isStarterSource(source) || strings.Contains(source, "://") || strings.HasPrefix(source, "git@") {
		return source
	}
	if ambiguousPluginPath(source) {
		return source
	}
	if rel, err := filepath.Rel(dir, LocalPath(dir, source)); err == nil && filepath.IsLocal(rel) {
		return EscapeLocalSource(filepath.ToSlash(filepath.Clean(rel)), false)
	}
	return filepath.ToSlash(filepath.Clean(source))
}

func extractStarter(source, stage string) error {
	root, ok := starterPlugins[source]
	if !ok {
		return fmt.Errorf("unknown starter plugin %q; run inode search", source)
	}
	return fs.WalkDir(starterFS, root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(path, root), "/")
		if rel == "" {
			return nil
		}
		target := filepath.Join(stage, filepath.FromSlash(rel))
		if d.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		data, err := starterFS.ReadFile(path)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		return writeFile(target, data, 0644, false)
	})
}

func (b *backend) search(query string) ([]PluginEntry, error) {
	listed, err := readPlugins(b.dir)
	if err != nil {
		return nil, err
	}
	isInstalled := func(plugin Plugin, source string) bool {
		want := canonicalPluginSource(b.dir, source)
		for _, item := range listed {
			if item.State != "missing" && item.Name == plugin.Name && item.Version == plugin.Version && canonicalPluginSource(b.dir, item.Source) == want {
				return true
			}
		}
		return false
	}
	q := strings.ToLower(strings.TrimSpace(query))
	matches := func(entry PluginEntry) bool {
		return q == "" || strings.Contains(strings.ToLower(entry.Name), q) || strings.Contains(strings.ToLower(entry.Doc), q) || strings.Contains(strings.ToLower(entry.Source), q)
	}
	results := []PluginEntry{}
	dirRoot, err := openConfinedRoot(b.dir)
	if err != nil {
		return nil, err
	}
	defer dirRoot.close()
	secretIDs, _ := secretFileIDs(dirRoot)
	names, err := dirRoot.readdirnames()
	if err != nil {
		return nil, err
	}
	for _, name := range names {
		if strings.HasPrefix(name, ".") || name == "nodes" || name == "triggers" {
			continue
		}
		sub, err := dirRoot.openSubdir(name)
		if err != nil {
			continue
		}
		status, data, _, _, _ := sub.readRegularFile("plugin", 1<<20, secretIDs)
		sub.close()
		if status != "file" {
			continue
		}
		plugin, err := decodePluginManifest(data)
		if err != nil || plugin.validate() != nil || plugin.Doc == "" {
			continue
		}
		entrySource := EscapeLocalSource(filepath.ToSlash(name), false)
		item := PluginEntry{Name: plugin.Name, Doc: plugin.Doc, Source: entrySource, Origin: "local", Installed: isInstalled(plugin, entrySource)}
		if matches(item) {
			results = append(results, item)
		}
	}
	for _, source := range keys(starterPlugins) {
		root := starterPlugins[source]
		data, err := starterFS.ReadFile(root + "/plugin")
		if err != nil {
			return nil, err
		}
		plugin, err := decodePluginManifest(data)
		if err != nil {
			return nil, err
		}
		item := PluginEntry{Name: plugin.Name, Doc: plugin.Doc, Source: source, Origin: "starter", Installed: isInstalled(plugin, source)}
		if matches(item) {
			results = append(results, item)
		}
	}
	slices.SortFunc(results, func(a, b PluginEntry) int {
		if a.Origin != b.Origin {
			if a.Origin == "local" {
				return -1
			}
			return 1
		}
		if c := strings.Compare(a.Name, b.Name); c != 0 {
			return c
		}
		return strings.Compare(a.Source, b.Source)
	})
	return results, nil
}
