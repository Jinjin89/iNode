package inode

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
)

// A directory sync failure leaves the replacement visible but its durability uncertain.
type dirSyncError struct{ error }

func (e dirSyncError) Unwrap() error { return e.error }

func fileReplaced(err error) bool {
	var syncErr dirSyncError
	return err == nil || errors.As(err, &syncErr)
}

func writeFile(path string, data []byte, mode os.FileMode, durable bool) error {
	return writeStream(path, bytes.NewReader(data), mode, durable)
}

func writeStream(path string, data io.Reader, mode os.FileMode, durable bool) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".inode-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = file.Chmod(mode)
	if err == nil {
		_, err = io.Copy(file, data)
	}
	if err == nil && durable {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(file.Name(), path)
	}
	if err == nil && durable {
		return syncReplacement(filepath.Dir(path))
	}
	return err
}

type fileRef struct {
	Hash string `json:"$file"`
	Name string `json:"name"`
	Size int64  `json:"size"`
}

func fileLike(value any) bool {
	if _, ok := value.(fileRef); ok {
		return true
	}
	fields, ok := value.(map[string]any)
	_, tagged := fields["$file"].(string)
	return ok && tagged
}

// LocalPath is the one rule for a path a person enters: ~ is the home folder, and a relative path starts at dir.
func LocalPath(dir, path string) string {
	if home, err := os.UserHomeDir(); err == nil && (path == "~" || strings.HasPrefix(path, "~/")) {
		path = filepath.Join(home, path[1:])
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(dir, path)
	}
	return path
}

func (p *Project) blob(file fileRef) string {
	return filepath.Join(p.dir, ".inode", "files", strings.TrimPrefix(file.Hash, "sha256:"))
}

func (p *Project) storeFile(data io.Reader, name string) (fileRef, error) {
	dir := filepath.Join(p.dir, ".inode", "files")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return fileRef{}, err
	}
	temp, err := os.CreateTemp(dir, ".pending-")
	if err != nil {
		return fileRef{}, err
	}
	defer os.Remove(temp.Name())
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(temp, hash), data)
	if err == nil {
		err = temp.Chmod(0400)
	}
	if err == nil {
		err = temp.Sync()
	}
	if closeErr := temp.Close(); err == nil {
		err = closeErr
	}
	ref := fileRef{"sha256:" + hex.EncodeToString(hash.Sum(nil)), filepath.Base(name), size}
	if err == nil {
		err = os.Link(temp.Name(), p.blob(ref))
		if os.IsExist(err) {
			err = nil
		}
	}
	if err == nil {
		err = syncDirectory(dir)
	}
	return ref, err
}

type fileMode uint8

const (
	checkFiles fileMode = iota
	fingerprintFiles
	takeFiles
	returnedFiles
)

func (p *Project) localFile(name string, mode fileMode) (any, error) {
	if mode == returnedFiles {
		return nil, fmt.Errorf("return a stored file reference, not a path")
	}
	path := LocalPath(p.dir, name)
	info, err := os.Stat(path)
	if err == nil && !info.Mode().IsRegular() {
		kind := "not a regular file"
		if info.IsDir() {
			kind = "a folder"
		}
		return nil, fmt.Errorf("%q is %s at %s; enter the path of a file", name, kind, path)
	}
	var file *os.File
	if err == nil {
		file, err = os.Open(path)
	}
	switch {
	case err == nil:
		defer file.Close()
		if mode == checkFiles {
			return name, nil
		}
		if mode == fingerprintFiles {
			hash := sha256.New()
			size, err := io.Copy(hash, file)
			return fileRef{"sha256:" + hex.EncodeToString(hash.Sum(nil)), filepath.Base(name), size}, err
		}
		return p.storeFile(file, name)
	case os.IsNotExist(err):
		return nil, fmt.Errorf("file %q was not found at %s; enter the path of an existing file", name, path)
	case os.IsPermission(err):
		return nil, fmt.Errorf("file %q cannot be read at %s; choose a file you have permission to read", name, path)
	default:
		return nil, fmt.Errorf("file %q could not be read at %s: %v; choose a readable file", name, path, err)
	}
}

// The one file-value normalizer. Checking opens files but never reads/copies bytes.
func (p *Project) files(value any, want Type, mode fileMode, at ...string) (any, error) {
	return walk(value, want, valuePath(at), func(value any, want Type, path valuePath) (any, error) {
		if node, ok := value.(*Step); ok && (mode == takeFiles || mode == fingerprintFiles) {
			accepted, err := p.acceptInputsMode(*node, node.In, mode)
			return &accepted, captureError(err, path)
		}
		if !fileLike(value) && want.Name != "file" {
			return value, nil
		}
		if _, ok := value.(Type); ok {
			return value, nil
		}
		if name, ok := value.(string); ok {
			value, err := p.localFile(name, mode)
			if err != nil {
				return nil, Problem{Input: path.String(), Message: err.Error()}
			}
			return value, nil
		}
		var ref fileRef
		data, _ := json.Marshal(value)
		err := decode(data, &ref)
		if fields, ok := value.(map[string]any); ok && len(fields) != 3 {
			err = fmt.Errorf("supply $file, name and size")
		}
		digest, decodeErr := hex.DecodeString(strings.TrimPrefix(ref.Hash, "sha256:"))
		if err == nil && (decodeErr != nil || len(digest) != sha256.Size || !strings.HasPrefix(ref.Hash, "sha256:") || ref.Hash != "sha256:"+hex.EncodeToString(digest) || ref.Size < 0 || ref.Name == "" || ref.Name == "." || ref.Name == ".." || strings.ContainsAny(ref.Name, "/\\\x00")) {
			err = fmt.Errorf("supply a sha256 file reference with a basename and nonnegative byte size")
		}
		if err == nil {
			var info os.FileInfo
			info, err = os.Lstat(p.blob(ref))
			if os.IsNotExist(err) {
				err = fmt.Errorf("stored file %q is missing", ref.Name)
			}
			if err == nil && (!info.Mode().IsRegular() || info.Size() != ref.Size) {
				err = fmt.Errorf("stored bytes do not match the file reference")
			}
		}
		if err != nil {
			return nil, Problem{Input: path.String(), Message: fmt.Sprintf("invalid file reference: %v; copy a reference from a run in this project", err)}
		}
		return ref, nil
	})
}

func scopeProblems(err error, scope func(*Problem)) error {
	var problem Problem
	var problems Problems
	if errors.As(err, &problem) {
		scope(&problem)
		return problem
	}
	if errors.As(err, &problems) {
		for i := range problems {
			scope(&problems[i])
		}
		return problems
	}
	return err
}

func captureError(err error, path valuePath) error {
	if err == nil {
		return nil
	}
	return scopeProblems(err, func(problem *Problem) {
		if problem.Step == "" {
			problem.Input = path.child("in", problem.Input).String()
		}
	})
}

// Acceptance pins resolved inputs, boxes and the literal inputs in its snapshot.
func (p *Project) acceptInputs(node Step, inputs Values) (Step, error) {
	return p.acceptInputsMode(node, inputs, takeFiles)
}

// Admission and preview traverse the same checked steps. Only the outer
// inputs have been evaluated. Workflow bodies still contain expressions.
func (p *Project) acceptInputsMode(node Step, inputs Values, mode fileMode) (Step, error) {
	var snapshot func(Step, Values, bool) (Step, error)
	snapshot = func(node Step, inputs Values, expressions bool) (Step, error) {
		if node.plan == nil {
			return node, Problem{Input: "use", Message: "cannot accept an unchecked step"}
		}
		plan := *node.plan
		plan.Inputs = maps.Clone(plan.Inputs)
		node.plan = &plan
		values, err := walk(inputs, typeOf(plan.Inputs.tree()), nil, func(value any, want Type, path valuePath) (any, error) {
			if box, ok := value.(*Step); ok {
				pinned, err := snapshot(*box, box.In, expressions)
				return &pinned, captureError(err, path)
			}
			if !fileLike(value) && want.Name != "file" {
				return value, nil
			}
			if text, ok := value.(string); ok && expressions {
				if referenceParts(text) != nil {
					return value, nil
				}
				if strings.HasPrefix(text, "==") {
					value = text[1:]
				}
			}
			return p.files(value, want, mode, path...)
		})
		if err != nil {
			return node, err
		}
		normalized, _ := values.(Values)
		for name, port := range plan.Inputs {
			if _, explicit := node.In[name]; explicit || port.Default == nil {
				continue
			}
			// Binding may have already filled an omitted input. Keep its
			// declaration in sync without reading the file a second time.
			value, filled := normalized[name]
			if !filled {
				value, err = p.files(port.Default, port.Type, mode, name)
				if err != nil {
					return node, err
				}
				if containsType(typeOf(value), "file") {
					normalized[name] = value
				}
			}
			port.Default = value
			plan.Inputs[name] = port
		}
		node.In = normalized
		if plan.Workflow != nil {
			flow := *plan.Workflow
			flow.Inputs, flow.Steps = plan.Inputs, maps.Clone(flow.Steps)
			for id, child := range flow.Steps {
				flow.Steps[id], err = snapshot(child, child.In, true)
				if err != nil {
					return node, scopeProblems(err, func(problem *Problem) {
						if problem.Step == "" {
							problem.Step = id
						} else {
							problem.Step = id + "/" + problem.Step
						}
					})
				}
			}
			plan.Workflow = &flow
			if node.Use.Workflow != nil {
				node.Use.Workflow = &flow
			}
		}
		return node, nil
	}
	return snapshot(node, inputs, false)
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	err = directory.Sync()
	if closeErr := directory.Close(); err == nil {
		err = closeErr
	}
	return err
}

// The directory entry is already visible even if its sync fails.
func syncReplacement(dir string) error {
	if err := syncDirectory(dir); err != nil {
		return dirSyncError{err}
	}
	return nil
}

func removeFile(path string) error {
	if err := os.Remove(path); err != nil {
		return err
	}
	return syncReplacement(filepath.Dir(path))
}
