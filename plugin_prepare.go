package inode

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"golang.org/x/sys/unix"
)

// Adapters make a process plugin from a source that is not a plugin folder or git URL; the application lists them, most specific first.
var Adapters []Adapter

// Plugin drafts a manifest (name, doc, accesses, process and suggested env) with the adapter's own editable fields.
// Until input has its kind it returns no manifest unless the source is certainly its own.
type Adapter struct {
	Kind, Label string
	Program     string
	Plugin      func(dir string, input Values) (Values, []Editable, error)
	Resolve     func(dir string, args []string) ([]string, error)
}

type Prepared struct {
	Input      Values     `json:"input"`
	Editable   []Editable `json:"editable,omitempty"`
	Manifest   Values     `json:"manifest,omitempty"`
	Directory  string     `json:"directory,omitempty"`
	WorkingDir string     `json:"working_dir,omitempty"`
	Message    string     `json:"message,omitempty"`
}

type Editable struct {
	Name    string            `json:"name"`
	Label   string            `json:"label"`
	Kind    string            `json:"kind"`
	Value   any               `json:"value,omitempty"`
	Choices map[string]string `json:"choices,omitempty"`
}

// EscapeLocalSource prefixes project-relative paths that would otherwise be
// misread as home paths, starter IDs, or (when keepDotSlash is set) bare commands.
func EscapeLocalSource(rel string, keepDotSlash bool) string {
	if rel == "~" || strings.HasPrefix(rel, "~/") || strings.HasPrefix(rel, "starter:") || strings.HasPrefix(rel, "[") || strings.HasPrefix(rel, "{") || (keepDotSlash && rel != "." && !strings.HasPrefix(rel, "./")) {
		return "./" + rel
	}
	return rel
}

func sameAdapterSource(dir, kind, a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	if kind == "command" {
		argsA, errA := SplitCommand(a)
		argsB, errB := SplitCommand(b)
		if errA != nil || errB != nil || len(argsA) == 0 || len(argsA) != len(argsB) {
			return false
		}
		hasSep := func(s string) bool {
			return strings.ContainsFunc(s, func(r rune) bool { return r < 128 && os.IsPathSeparator(uint8(r)) })
		}
		if hasSep(argsA[0]) != hasSep(argsB[0]) {
			return false
		}
		if hasSep(argsA[0]) && dir != "" {
			argsA[0] = canonicalPluginSource(dir, argsA[0])
			argsB[0] = canonicalPluginSource(dir, argsB[0])
		}
		return slices.Equal(argsA, argsB)
	}
	return canonicalPluginSource(dir, a) == canonicalPluginSource(dir, b)
}

// Open both levels relative to their parents, including when creating them.
func openPluginStorage(dir, leaf string, create bool) (*confinedDir, error) {
	parent, err := openConfinedRoot(dir)
	if err != nil {
		return nil, err
	}
	for _, name := range []string{".inode", leaf} {
		child, err := parent.openSubdir(name)
		if create && os.IsNotExist(err) {
			if err = unix.Mkdirat(parent.fd, name, 0700); err == nil || os.IsExist(err) {
				child, err = parent.openSubdir(name)
			}
		}
		parent.close()
		if err != nil {
			return nil, fmt.Errorf("open %s: %w", name, err)
		}
		parent = child
	}
	return parent, nil
}

// A marker or wrapper linked to a second file can change through that alias.
func singleLink(d *confinedDir, name string, id fileIdentity) bool {
	var st unix.Stat_t
	return unix.Fstatat(d.fd, name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil &&
		st.Nlink == 1 && st.Mode&unix.S_IFMT == unix.S_IFREG &&
		id == (fileIdentity{dev: uint64(st.Dev), ino: uint64(st.Ino)})
}

func readGeneratedMarker(dir, name string, wrapperID fileIdentity) ([]byte, bool) {
	gen, err := openPluginStorage(dir, "generated", false)
	if err != nil {
		return nil, false
	}
	defer gen.close()
	status, data, _, _, id := gen.readRegularFile(name, 1<<20, []fileIdentity{wrapperID})
	return data, status == "file" && singleLink(gen, name, id)
}

// Only a wrapper in its own project folder can use the host's marker.
// Extra user files forbid regeneration, but need not prevent manifest cleanup.
func generatedAdapter(dir, local string, onlyManifest bool) ([]byte, Plugin, fileIdentity, bool) {
	if local != filepath.Join(dir, filepath.Base(local)) {
		return nil, Plugin{}, fileIdentity{}, false
	}
	root, err := openConfinedRoot(dir)
	if err != nil {
		return nil, Plugin{}, fileIdentity{}, false
	}
	defer root.close()
	name := filepath.Base(local)
	sub, err := root.openSubdir(name)
	if err != nil {
		return nil, Plugin{}, fileIdentity{}, false
	}
	defer sub.close()
	return verifiedAdapter(dir, name, sub, onlyManifest)
}

func verifiedAdapter(dir, name string, sub *confinedDir, onlyManifest bool) ([]byte, Plugin, fileIdentity, bool) {
	if onlyManifest {
		names, err := sub.readdirnames()
		if err != nil || len(names) != 1 || names[0] != "plugin" {
			return nil, Plugin{}, fileIdentity{}, false
		}
	}
	status, data, _, _, id := sub.readRegularFile("plugin", 1<<20, nil)
	if status != "file" || !singleLink(sub, "plugin", id) {
		return nil, Plugin{}, fileIdentity{}, false
	}
	plugin, err := decodePluginManifest(data)
	if err != nil || plugin.Name != name || len(plugin.Adapter) == 0 {
		return nil, Plugin{}, fileIdentity{}, false
	}
	marker, ok := readGeneratedMarker(dir, name, id)
	return data, plugin, id, ok && bytes.Equal(data, marker)
}

func sameWrapper(sub *confinedDir, data []byte, id fileIdentity) bool {
	status, fresh, _, _, current := sub.readRegularFile("plugin", 1<<20, nil)
	return status == "file" && current == id && bytes.Equal(data, fresh) && singleLink(sub, "plugin", id)
}

// Create a new file without following or replacing an existing entry.
func createGeneratedFile(d *confinedDir, name string, data []byte, mode uint32) error {
	if !isSingleName(name) {
		return os.ErrInvalid
	}
	fd, err := unix.Openat(d.fd, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, mode)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), name)
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		d.unlink(name)
	}
	return err
}

func writeGeneratedMarker(dir, name string, data []byte) error {
	if !isSingleName(name) {
		return os.ErrInvalid
	}
	gen, err := openPluginStorage(dir, "generated", true)
	if err != nil {
		return err
	}
	defer gen.close()
	tmp := ".inode-" + rand.Text()
	if err := createGeneratedFile(gen, tmp, data, 0600); err != nil {
		return err
	}
	defer gen.unlink(tmp)
	return unix.Renameat(gen.fd, tmp, gen.fd, name)
}

func removeGeneratedMarker(dir, name string) error {
	gen, err := openPluginStorage(dir, "generated", false)
	if err != nil {
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) {
			return nil
		}
		return err
	}
	defer gen.close()
	return gen.unlink(name)
}

func prepareSource(dir string, value any) (Prepared, error) {
	input, ok := value.(Values)
	if !ok {
		input = Values{"source": value}
	}
	source, _ := input["source"].(string)
	if strings.TrimSpace(source) == "" {
		return Prepared{Input: maps.Clone(input)}, fmt.Errorf("supply a plugin folder, URL or command")
	}
	kind, _ := input["kind"].(string)
	if isStarterSource(source) {
		if kind != "" && kind != "plugin" {
			return Prepared{Input: maps.Clone(input)}, fmt.Errorf("starter plugins are plugin folders; omit kind or use plugin")
		}
		if _, ok := starterPlugins[source]; !ok {
			return Prepared{Input: maps.Clone(input)}, fmt.Errorf("unknown starter plugin %q; run inode search", source)
		}
		return Prepared{Input: Values{"source": source}}, nil
	}
	_, callerSetEnv := input["env"]
	fromExisting := false
	var existingEnv Values
	result := Prepared{Input: maps.Clone(input)}
	local := LocalPath(dir, source)
	if info, _ := os.Stat(local); info != nil && info.IsDir() && (kind == "" || kind == "plugin") {
		if _, err := localPluginDir(dir, local); err != nil {
			return result, err
		}
		if kind == "plugin" || ambiguousPluginPath(local) {
			result.Input["source"] = local
			return result, nil
		}
		_, existing, _, ok := generatedAdapter(dir, filepath.Clean(local), true)
		if !ok {
			result.Input["source"] = local
			return result, nil
		}
		fromExisting = true
		merged := maps.Clone(existing.Adapter)
		if name, _ := merged["name"].(string); name == "" {
			merged["name"] = existing.Name
		}
		delete(merged, "env")
		if len(existing.Env) > 0 {
			existingEnv = Values{}
			for key, secret := range existing.Env {
				if secret != "" {
					existingEnv[key] = secret
				}
			}
			if len(existingEnv) == 0 {
				existingEnv = nil
			}
		}
		for key, val := range input {
			if key != "source" {
				merged[key] = val
			}
		}
		input = merged
		source, _ = input["source"].(string)
		kind, _ = input["kind"].(string)
		result.Input = maps.Clone(input)
	}
	address := !strings.ContainsFunc(source, unicode.IsSpace) && (strings.HasSuffix(strings.Split(source, "#")[0], ".git") || slices.ContainsFunc([]string{"git@", "git://", "ssh://", "file://"}, func(prefix string) bool { return strings.HasPrefix(source, prefix) }))
	var manifest Values
	var fields []Editable
	choices := map[string]string{"plugin": "Plugin folder or git URL"}
	for _, adapter := range Adapters {
		choices[adapter.Kind] = adapter.Label
		if manifest != nil || kind == "" && address || kind != "" && kind != adapter.Kind {
			continue
		}
		var err error
		if manifest, fields, err = adapter.Plugin(dir, input); err != nil {
			return result, err
		}
		if manifest != nil {
			result.Input["kind"] = adapter.Kind
		}
	}
	if manifest == nil {
		if choices[kind] == "" && kind != "" {
			return result, fmt.Errorf("choose one of the listed source types")
		}
		if kind == "" && !address && !strings.Contains(source, "://") {
			result.Message = "Choose how to use this source."
			result.Editable = []Editable{{Name: "kind", Label: "Source type", Kind: "choice", Choices: choices}}
		}
		return result, nil
	}
	if canonical, ok := manifest["source"].(string); ok && canonical != "" {
		result.Input["source"] = canonical
		delete(manifest, "source")
	}
	name, _ := input["name"].(string)
	if name == "" {
		name, _ = manifest["name"].(string)
		name = strings.Map(func(c rune) rune {
			if unicode.IsLetter(c) || unicode.IsDigit(c) || c == '_' || c == '-' {
				return c
			}
			return '-'
		}, name)
	}
	process, _ := manifest["process"].([]string)
	for i, arg := range process {
		if strings.HasPrefix(arg, "=") {
			process[i] = "=" + arg
		}
	}
	var manifestEnv any
	var editableEnv any = manifest["env"]
	switch {
	case callerSetEnv:
		manifestEnv = input["env"]
		editableEnv = input["env"]
	case fromExisting:
		if len(existingEnv) > 0 {
			manifestEnv = maps.Clone(existingEnv)
			result.Input["env"] = maps.Clone(existingEnv)
		}
		mergedEnv := Values{}
		if suggested, ok := manifest["env"].(Values); ok {
			maps.Copy(mergedEnv, suggested)
		}
		maps.Copy(mergedEnv, existingEnv)
		if len(mergedEnv) > 0 {
			editableEnv = mergedEnv
		}
	}
	manifest["name"], manifest["version"], manifest["env"] = name, "1", manifestEnv
	result.Input["name"], result.Manifest, result.Directory, result.WorkingDir = name, manifest, filepath.Join(dir, name), filepath.Join(dir, ".inode", "plugins", name)
	recipe := maps.Clone(result.Input)
	delete(recipe, "env")
	manifest["adapter"] = recipe
	result.Editable = append(append([]Editable{{Name: "name", Label: "Plugin name", Kind: "text", Value: name}}, fields...), Editable{Name: "env", Label: "Environment variables", Kind: "bindings", Value: editableEnv})
	return result, nil
}

func (p Prepared) Write() (string, error) {
	dir, _, err := p.write()
	return dir, err
}

func (p Prepared) write() (string, []byte, error) {
	written, _, err := p.writeWrapper()
	if err != nil {
		return "", nil, err
	}
	return p.Directory, written, nil
}

func (p Prepared) writeWrapper() ([]byte, []byte, error) {
	if p.Manifest == nil {
		return nil, nil, fmt.Errorf("choose whether this is a plugin or command before installing")
	}
	dir := filepath.Dir(p.Directory)
	name, _ := p.Manifest["name"].(string)
	refuse := kindError{"exists", fmt.Errorf("choose an unused plugin folder; %q already exists", p.Directory)}
	if !isSingleName(name) || !portName(name) || p.Directory != filepath.Join(dir, name) ||
		p.WorkingDir != "" && p.WorkingDir != filepath.Join(dir, ".inode", "plugins", name) {
		return nil, nil, refuse
	}
	data, err := json.MarshalIndent(p.Manifest, "", "  ")
	if err != nil {
		return nil, nil, err
	}
	written := append(data, '\n')
	root, err := openConfinedRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	defer root.close()
	err = unix.Mkdirat(root.fd, name, 0755)
	created := err == nil
	if !created && !os.IsExist(err) {
		return nil, nil, fmt.Errorf("choose an unused plugin folder: %w", err)
	}
	sub, err := root.openSubdir(name)
	if err != nil {
		return nil, nil, refuse
	}
	defer sub.close()
	var previous []byte
	if created {
		if err := createGeneratedFile(sub, "plugin", written, 0644); err != nil {
			unix.Unlinkat(root.fd, name, unix.AT_REMOVEDIR)
			return nil, nil, err
		}
	} else {
		old, existing, id, ok := verifiedAdapter(dir, name, sub, true)
		existingSrc, _ := existing.Adapter["source"].(string)
		inputSrc, _ := p.Input["source"].(string)
		kind, _ := p.Input["kind"].(string)
		if !ok || p.WorkingDir == "" || kind == "" || existing.Adapter["kind"] != kind || !sameAdapterSource(dir, kind, existingSrc, inputSrc) {
			return nil, nil, refuse
		}
		previous = old
		tmp := ".inode-" + rand.Text()
		if err := createGeneratedFile(sub, tmp, written, 0644); err != nil {
			return nil, nil, err
		}
		defer sub.unlink(tmp)
		if !sameWrapper(sub, old, id) {
			return nil, nil, refuse
		}
		if err := unix.Renameat(sub.fd, tmp, sub.fd, "plugin"); err != nil {
			return nil, nil, err
		}
	}
	return written, previous, nil
}

// Only undo our generated file. Never remove unrelated files or edits.
func (p Prepared) restoreWrapper(written, previous []byte) error {
	root, err := openConfinedRoot(filepath.Dir(p.Directory))
	if err != nil {
		return err
	}
	defer root.close()
	name := filepath.Base(p.Directory)
	sub, err := root.openSubdir(name)
	if err != nil {
		return err
	}
	defer sub.close()
	status, data, _, _, id := sub.readRegularFile("plugin", 1<<20, nil)
	if status != "file" || !bytes.Equal(data, written) || !singleLink(sub, "plugin", id) {
		return fmt.Errorf("wrapper %q changed during installation", name)
	}
	if previous == nil {
		if err := sub.unlink("plugin"); err != nil {
			return err
		}
		return unix.Unlinkat(root.fd, name, unix.AT_REMOVEDIR)
	}
	tmp := ".inode-" + rand.Text()
	if err := createGeneratedFile(sub, tmp, previous, 0644); err != nil {
		return err
	}
	defer sub.unlink(tmp)
	if !sameWrapper(sub, written, id) {
		return fmt.Errorf("wrapper %q changed during installation", name)
	}
	return unix.Renameat(sub.fd, tmp, sub.fd, "plugin")
}

func SplitCommand(text string) ([]string, error) {
	home, _ := os.UserHomeDir()
	args, word, quote, escaped, started := []string{}, strings.Builder{}, rune(0), false, false
	finish := func() {
		if started {
			value := word.String()
			if strings.HasPrefix(value, "~/") {
				value = filepath.Join(home, value[2:])
			}
			args = append(args, value)
			word.Reset()
			started = false
		}
	}
	for _, c := range text {
		switch {
		case escaped:
			word.WriteRune(c)
			escaped = false
		case c == '\\' && quote != '\'':
			escaped = true
			started = true
		case quote != 0:
			if c == quote {
				quote = 0
			} else if quote == '"' && strings.ContainsRune("$`", c) {
				return nil, fmt.Errorf("shell substitution is unsupported; use literal arguments")
			} else {
				word.WriteRune(c)
			}
		case c == '\'' || c == '"':
			quote = c
			started = true
		case strings.ContainsRune("|&;<>$`(){}*?[]!\n\r", c):
			return nil, fmt.Errorf("shell operators and substitutions are unsupported; launch one program with arguments")
		case unicode.IsSpace(c):
			finish()
		default:
			word.WriteRune(c)
			started = true
		}
	}
	if escaped || quote != 0 {
		return nil, fmt.Errorf("finish the quoted word or escape in the command")
	}
	finish()
	return args, nil
}
