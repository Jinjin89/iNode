package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"inode"
	"inode/adapters/mcp"
	"inode/adapters/openapi"
)

// The adapter programs this executable runs as `inode <kind> -- <arguments>`.
var adapterPrograms = map[string]func(context.Context, []string, *os.File, io.Writer, io.Writer) error{"mcp": mcp.Serve, "openapi": openapi.Serve}

func init() {
	inode.Adapters = []inode.Adapter{
		{Kind: "openapi", Label: "OpenAPI document", Program: "openapi", Plugin: openapiPlugin, Resolve: resolveOpenAPIArgs},
		{Kind: "command", Label: "MCP server command", Program: "mcp", Plugin: mcpPlugin, Resolve: resolveMCPArgs},
	}
}

func evalExistingPath(path string) (string, error) {
	if _, err := os.Lstat(path); err == nil {
		return filepath.EvalSymlinks(path)
	} else if !os.IsNotExist(err) || path != filepath.Clean(path) {
		return "", err
	}
	parent := filepath.Dir(path)
	if parent == path {
		return "", os.ErrNotExist
	}
	realParent, err := evalExistingPath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(realParent, filepath.Base(path)), nil
}

func portableLocalPath(dir, raw string, keepDotSlash bool) string {
	full := inode.LocalPath(dir, raw)
	rel, err := filepath.Rel(dir, full)
	if err != nil || !filepath.IsLocal(rel) {
		return full
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return full
	}
	realTarget, err := evalExistingPath(full)
	if err != nil {
		return full
	}
	realRel, err := filepath.Rel(realDir, realTarget)
	if err != nil || !filepath.IsLocal(realRel) {
		return full
	}
	// Rel cleans link/.. before following link. Keep the inspected target.
	if full != filepath.Clean(full) {
		rel = realRel
	}
	return inode.EscapeLocalSource(filepath.ToSlash(rel), keepDotSlash)
}

func resolveOpenAPIArgs(dir string, args []string) ([]string, error) {
	if len(args) != 2 || args[0] == "" || args[1] == "" {
		return nil, fmt.Errorf("supply an OpenAPI document and a base URL after --")
	}
	out := slices.Clone(args)
	if !strings.Contains(out[0], "://") && !filepath.IsAbs(out[0]) {
		out[0] = inode.LocalPath(dir, out[0])
	}
	return out, nil
}

func hasPathSeparator(s string) bool {
	return strings.ContainsFunc(s, func(r rune) bool { return r < 128 && os.IsPathSeparator(uint8(r)) })
}

func resolveMCPArgs(dir string, args []string) ([]string, error) {
	if len(args) < 1 || args[0] == "" {
		return nil, fmt.Errorf("supply a local stdio server command after --")
	}
	out := slices.Clone(args)
	if hasPathSeparator(out[0]) && !filepath.IsAbs(out[0]) {
		out[0] = inode.LocalPath(dir, out[0])
	}
	return out, nil
}

// A file or URL that reads as an OpenAPI document is certainly one.
func openapiPlugin(dir string, input inode.Values) (inode.Values, []inode.Editable, error) {
	source, _ := input["source"].(string)
	stored, full := source, source
	if !strings.Contains(source, "://") {
		full = inode.LocalPath(dir, source)
		stored = portableLocalPath(dir, source, false)
	}
	base, _ := input["base"].(string)
	name, base, env, err := openapi.Inspect(full, base)
	if err != nil {
		if input["kind"] == nil {
			err = nil
		}
		return nil, nil, err
	}
	return inode.Values{
		"name":     name,
		"source":   stored,
		"doc":      "OpenAPI operations from " + stored,
		"accesses": []string{"Calls " + base + " over the network and sends it the bound secrets; reads " + stored + " each time it starts."},
		"process":  []string{"inode", "openapi", "--", stored, base},
		"env":      env,
	}, []inode.Editable{{Name: "base", Label: "Base URL", Kind: "text", Value: base}}, nil
}

// A line with spaces is certainly a command; a lone word is one only when chosen.
func mcpPlugin(dir string, input inode.Values) (inode.Values, []inode.Editable, error) {
	source, _ := input["source"].(string)
	if input["kind"] == nil && !strings.ContainsFunc(source, unicode.IsSpace) {
		return nil, nil, nil
	}
	args, err := inode.SplitCommand(source)
	if err != nil {
		return nil, nil, err
	}
	if len(args) == 0 || args[0] == "" || strings.Contains(args[0], "://") {
		return nil, nil, fmt.Errorf("supply a local program command, not a URL")
	}
	if hasPathSeparator(args[0]) {
		args[0] = portableLocalPath(dir, args[0], true)
	}
	name := strings.TrimSuffix(filepath.Base(args[0]), filepath.Ext(args[0]))
	for _, arg := range args {
		if _, server, found := strings.Cut(arg, "server-"); found {
			name = server
			break
		}
	}
	rawArgs := make([]any, len(args))
	for i, arg := range args {
		rawArgs[i] = arg
	}
	return inode.Values{
		"name":     name,
		"source":   inode.CommandText(rawArgs),
		"doc":      "MCP tools from " + args[0],
		"accesses": []string{"Runs a local program with this user's permissions; finer access claims are not verified."},
		"process":  append([]string{"inode", "mcp", "--"}, args...),
	}, nil, nil
}
