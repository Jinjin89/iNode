package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"inode"
)

func TestOpenAPIPluginAndSourceKinds(t *testing.T) {
	spec, err := filepath.Abs("../../adapters/openapi/testdata/petshop.yaml")
	if err != nil {
		t.Fatal(err)
	}
	document, err := os.ReadFile(spec)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/docs/petshop.yaml":
			w.Write(document)
		case "/v1/photo":
			w.Header().Set("Content-Type", "image/png")
			io.WriteString(w, "pixels")
		case "/v1/fail":
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, "refused "+r.Header.Get("Authorization"))
		default:
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]string{"path": r.URL.Path, "query": r.URL.RawQuery, "authorization": r.Header.Get("Authorization")})
		}
	}))
	defer server.Close()
	cliProject(t)
	seen := ""
	call := func(input string, args ...string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		seen += out.String() + diagnostic.String()
		return out.String(), diagnostic.String(), err
	}
	inspect := func(source string) (inode.Plugin, error) {
		t.Helper()
		text, diag, err := call("", "plugins", "inspect", source)
		var plugin inode.Plugin
		if err == nil {
			err = json.Unmarshal([]byte(text), &plugin)
		}
		if err != nil {
			err = fmt.Errorf("%s: %w", diag, err)
		}
		return plugin, err
	}
	if err := os.Mkdir("folder", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("folder/plugin", []byte("name: folder\nversion: \"1\"\ndoc: A folder.\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if plugin, err := inspect("folder"); err != nil || plugin.Preparation != nil || plugin.Name != "folder" {
		t.Fatalf("folder: %+v, %v", plugin, err)
	}
	for _, source := range []string{"file://" + filepath.Join(t.TempDir(), "absent"), server.URL + "/v1/not-a-document"} {
		if plugin, err := inspect(source); err == nil || !strings.Contains(err.Error(), `program "git"`) {
			t.Fatalf("an address that holds no OpenAPI document is a git URL: %+v, %v", plugin, err)
		}
	}
	plugin, err := inspect("runner -y @tools/server-filesystem ~/docs")
	if err != nil || plugin.Preparation.Input["kind"] != "command" || plugin.Name != "filesystem" || plugin.Process.([]any)[6] != filepath.Join(os.Getenv("HOME"), "docs") {
		t.Fatalf("command: %+v, %v", plugin, err)
	}
	if plugin, err := inspect("petshop"); err != nil || plugin.Name != "" || len(plugin.Preparation.Editable[0].Choices) != 3 {
		t.Fatalf("a lone word that is no folder, document or address must ask: %+v, %v", plugin, err)
	}
	for _, source := range []string{spec, server.URL + "/docs/petshop.yaml"} {
		plugin, err := inspect(source)
		if err != nil || plugin.Preparation.Input["kind"] != "openapi" || len(plugin.Preparation.Editable) != 3 || plugin.Preparation.Editable[1].Name != "base" || len(plugin.Preparation.Editable[2].Value.(map[string]any)) != 3 || plugin.Env != nil {
			t.Fatalf("document: %+v, %v", plugin, err)
		}
		if base := plugin.Preparation.Editable[1].Value; source != spec && base != server.URL+"/v1" {
			t.Fatalf("a relative server is resolved against the document's URL: %v", base)
		}
	}
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	callTTY := func(input string, args ...string) (string, string, error) {
		t.Helper()
		stdinIsTerminal = func() bool { return true }
		stdinReader = strings.NewReader(input)
		defer func() { stdinReader, stdinIsTerminal = prevReader, prevTTY }()
		var out, diagnostic bytes.Buffer
		err := command(t.Context(), args, &out, &diagnostic)
		seen += out.String() + diagnostic.String()
		return out.String(), diagnostic.String(), err
	}
	if _, diag, err := call("private-shop-token\n", "secret", "set", "shop"); err != nil {
		t.Fatalf("secret: %s %v", diag, err)
	}
	text, diag, err := callTTY("shop\n"+server.URL+"/v1\n\n\nshop\n\ny\n", "add", spec)
	if err != nil || !strings.Contains(text, "Program:") || !strings.Contains(text, "token from secret shop") || !strings.Contains(text, "- Calls "+server.URL+"/v1 over the network") || strings.Contains(text, "key from") {
		t.Fatalf("install: %s %s, %v", text, diag, err)
	}
	if data, err := os.ReadFile("shop/plugin"); err != nil || !json.Valid(data) || !strings.Contains(string(data), `"openapi"`) {
		t.Fatalf("ordinary source manifest: %s, %v", data, err)
	} else {
		var manifest struct {
			Process []string `json:"process"`
		}
		if err := json.Unmarshal(data, &manifest); err != nil || len(manifest.Process) != 5 || manifest.Process[0] != "inode" || manifest.Process[1] != "openapi" {
			t.Fatalf("portable OpenAPI manifest process: %s, %v", data, err)
		}
	}
	text, diag, err = call("", "run", "shop.pets%2Eget", "id=7", "X-Trace=t", "verbose=true")
	if err != nil || !strings.Contains(text, `"path": "/v1/pets/7"`) || !strings.Contains(text, `"query": "verbose=true"`) || !strings.Contains(text, "Bearer [secret shop]") {
		t.Fatalf("run: %s %s, %v", text, diag, err)
	}
	text, diag, err = call("", "show", "shop.listPets")
	var node inode.Node
	if err != nil || json.Unmarshal([]byte(text), &node) != nil || len(node.Inputs) != 4 || !node.Inputs["tag"].Optional || !node.Inputs["a%2Eb"].Optional || node.Inputs["limit"].Optional || node.Outputs["result"].Type.String() != "object{body: any, files: list of file, status: number}" {
		t.Fatalf("named optional ports in show: %s %s, %v", text, diag, err)
	}
	text, diag, err = call("", "run", "shop.listPets", "limit=0")
	if err != nil || !strings.Contains(text, `"query": "limit=0"`) {
		t.Fatalf("optional inputs omitted by CLI: %s %s, %v", text, diag, err)
	}
	text, diag, err = call("", "run", "shop.photo")
	if err != nil || !strings.Contains(text, `"$file"`) || !strings.Contains(text, `"name": "body.png"`) {
		t.Fatalf("file: %s %s, %v", text, diag, err)
	}
	text, diag, err = call("", "run", "shop.fail")
	if err == nil || !strings.Contains(diag, "shop.fail: status 403 Forbidden: refused Bearer [secret shop]") {
		t.Fatalf("failure: %s %s, %v", text, diag, err)
	}
	if strings.Contains(seen, "private-shop-token") {
		t.Fatal("bound secret appeared in output")
	}
	if paths, _ := filepath.Glob(".inode/work/plugin-*"); len(paths) != 0 {
		t.Fatalf("run folders left behind: %v", paths)
	}
}

func TestOpenAPIResponseEdgeCases(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/maybe":
			w.WriteHeader(http.StatusNoContent)
		case "/v1/mixed":
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Write([]byte{0x00, 0x01, 0x02, 0xff})
		case "/v1/nullable":
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"id":3,"nickname":null}`)
		case "/v1/notype":
			w.Header()["Content-Type"] = nil
			w.Write([]byte(`{"id":4,"name":"Ada"}`))
		}
	}))
	defer server.Close()
	cliProject(t)
	spec := filepath.Join(t.TempDir(), "edges.yaml")
	doc := `openapi: 3.0.3
info: {title: Edges, version: "1"}
paths:
  /maybe:
    get:
      operationId: maybe
      responses:
        "200":
          description: JSON
          content:
            application/json:
              schema: {type: object, additionalProperties: false, required: [id], properties: {id: {type: integer}}}
        "204": {description: Empty}
  /mixed:
    get:
      operationId: mixed
      responses:
        "200":
          description: JSON or binary
          content:
            application/json:
              schema: {type: object, additionalProperties: false, required: [id], properties: {id: {type: integer}}}
            application/octet-stream:
              schema: {type: string, format: binary}
  /nullable:
    get:
      operationId: nullable
      responses:
        "200":
          description: Nullable nickname
          content:
            application/json:
              schema:
                type: object
                additionalProperties: false
                required: [id, nickname]
                properties:
                  id: {type: integer}
                  nickname: {type: string, nullable: true}
  /notype:
    get:
      operationId: notype
      responses:
        "200":
          description: JSON without Content-Type
          content:
            application/json:
              schema:
                type: object
                additionalProperties: false
                required: [id, name]
                properties:
                  id: {type: integer}
                  name: {type: string}
`
	if err := os.WriteFile(spec, []byte(doc), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(input string, args ...string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		return out.String(), diagnostic.String(), err
	}
	if text, diag, err := call("", "nodes"); err != nil {
		t.Fatalf("start backend: %s %s, %v", text, diag, err)
	}
	prevReader, prevTTY := stdinReader, stdinIsTerminal
	t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
	callTTY := func(input string, args ...string) (string, string, error) {
		t.Helper()
		stdinIsTerminal = func() bool { return true }
		stdinReader = strings.NewReader(input)
		defer func() { stdinReader, stdinIsTerminal = prevReader, prevTTY }()
		var out, diagnostic bytes.Buffer
		err := command(t.Context(), args, &out, &diagnostic)
		return out.String(), diagnostic.String(), err
	}
	if text, diag, err := callTTY("edges\n"+server.URL+"/v1\n\ny\n", "add", spec); err != nil {
		t.Fatalf("add edges: %s %s, %v", text, diag, err)
	}
	runJSON := func(node string) map[string]any {
		t.Helper()
		text, diag, err := call("", "run", node)
		if err != nil {
			t.Fatalf("%s: %s %s, %v", node, text, diag, err)
		}
		var outputs map[string]any
		if err := json.Unmarshal([]byte(text), &outputs); err != nil {
			t.Fatalf("%s JSON: %s, %v", node, text, err)
		}
		return outputs["result"].(map[string]any)
	}
	if res := runJSON("edges.maybe"); res["status"] != float64(204) || res["body"] != "" {
		t.Fatalf("204 reply: %#v", res)
	}
	if res := runJSON("edges.mixed"); res["status"] != float64(200) || len(res["files"].([]any)) != 1 || res["files"].([]any)[0].(map[string]any)["size"] != float64(4) {
		t.Fatalf("mixed binary reply: %#v", res)
	}
	if res := runJSON("edges.nullable"); res["status"] != float64(200) || res["body"].(map[string]any)["id"] != float64(3) || res["body"].(map[string]any)["nickname"] != nil {
		t.Fatalf("nullable reply: %#v", res)
	}
	if res := runJSON("edges.notype"); res["status"] != float64(200) || res["body"].(map[string]any)["id"] != float64(4) || res["body"].(map[string]any)["name"] != "Ada" {
		t.Fatalf("omitted Content-Type JSON reply: %#v", res)
	}
}

func TestOpenAPIProjectPortability(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true}`)
	}))
	defer server.Close()
	doc := fmt.Sprintf(`openapi: 3.0.3
info: {title: Ping, version: "1"}
servers:
  - url: %s
paths:
  /ping:
    get:
      operationId: ping
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                type: object
                additionalProperties: false
                required: [ok]
                properties:
                  ok: {type: boolean}
`, server.URL)
	call := func(input string, args ...string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		cmd.Stdin = strings.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		return out.String(), diagnostic.String(), err
	}
	moved := t.TempDir()
	t.Run("origin", func(t *testing.T) {
		cliProject(t)
		if err := os.WriteFile("api.yaml", []byte(doc), 0600); err != nil {
			t.Fatal(err)
		}
		if text, diag, err := call("", "nodes"); err != nil {
			t.Fatalf("start backend: %s %s, %v", text, diag, err)
		}
		prevReader, prevTTY := stdinReader, stdinIsTerminal
		t.Cleanup(func() { stdinReader, stdinIsTerminal = prevReader, prevTTY })
		stdinIsTerminal = func() bool { return true }
		stdinReader = strings.NewReader("api\n\n\ny\n")
		var out, diagnostic bytes.Buffer
		err := command(t.Context(), []string{"add", "api.yaml"}, &out, &diagnostic)
		stdinReader, stdinIsTerminal = prevReader, prevTTY
		if err != nil {
			t.Fatalf("add local OpenAPI: %s %s, %v", out.String(), diagnostic.String(), err)
		}
		data, err := os.ReadFile("api/plugin")
		if err != nil {
			t.Fatal(err)
		}
		var manifest struct {
			Doc     string         `json:"doc"`
			Process []string       `json:"process"`
			Adapter map[string]any `json:"adapter"`
		}
		if err := json.Unmarshal(data, &manifest); err != nil || strings.Join(manifest.Process, "|") != "inode|openapi|--|api.yaml|"+server.URL || manifest.Adapter["source"] != "api.yaml" || !strings.Contains(manifest.Doc, "api.yaml") {
			t.Fatalf("expected portable OpenAPI manifest, got %s (%v)", data, err)
		}
		if text, diag, err := call("", "run", "api.ping"); err != nil || !strings.Contains(text, `"ok": true`) {
			t.Fatalf("run in origin: %s %s, %v", text, diag, err)
		}
		if err := os.WriteFile(filepath.Join(moved, "api.yaml"), []byte(doc), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.CopyFS(filepath.Join(moved, "api"), os.DirFS("api")); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("moved", func(t *testing.T) {
		t.Chdir(moved)
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var out, diagnostic bytes.Buffer
			if err := invokeCLI(ctx, []string{"stop"}, &out, &diagnostic); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		})
		if text, diag, err := call("", "add", `{"source":"api","kind":"plugin"}`); err != nil {
			t.Fatalf("add moved OpenAPI: %s %s, %v", text, diag, err)
		}
		if text, diag, err := call("", "run", "api.ping"); err != nil || !strings.Contains(text, `"ok": true`) {
			t.Fatalf("run after move: %s %s, %v", text, diag, err)
		}
	})
}

func TestPortablePathPreservesSymlinkParent(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "sub", "child"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("sub/child", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"tool", "sub/tool"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Rel alone collapses link/.. to the project root. The OS resolves it to sub.
	source := dir + "/link/../tool"
	for _, command := range []bool{false, true} {
		stored := portableLocalPath(dir, source, command)
		got, err := os.ReadFile(inode.LocalPath(dir, stored))
		if filepath.IsAbs(stored) || err != nil || string(got) != "sub/tool" {
			t.Fatalf("command=%t stored %q selects %q, %v", command, stored, got, err)
		}
	}
	missing := dir + "/link/../missing"
	if got := portableLocalPath(dir, missing, true); got != missing {
		t.Fatalf("unresolved target changed to %q", got)
	}
}

func TestOpenAPIEscapedStarterAndDanglingSymlink(t *testing.T) {
	cliProject(t)
	doc := `openapi: 3.0.3
info: {title: StarterNamed, version: "1"}
servers:
  - url: https://example.invalid
paths:
  /ping:
    get: {operationId: ping}
`
	if err := os.WriteFile("starter:api.yaml", []byte(doc), 0600); err != nil {
		t.Fatal(err)
	}
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(dir, "dangling.yaml")
	if err := os.Symlink(filepath.Join(t.TempDir(), "nonexistent.yaml"), dangling); err != nil {
		t.Fatal(err)
	}
	if got := portableLocalPath(dir, "dangling.yaml", false); got != dangling {
		t.Fatalf("dangling symlink must stay absolute, got %q want %q", got, dangling)
	}
	call := func(args ...string) (string, string, error) {
		t.Helper()
		cmd := exec.Command(cliBinary, args...)
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0")
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		return out.String(), diagnostic.String(), err
	}
	text, diag, err := call("plugins", "inspect", "./starter:api.yaml")
	if err != nil {
		t.Fatalf("inspect ./starter:api.yaml: %s %s, %v", text, diag, err)
	}
	var plugin inode.Plugin
	if err := json.Unmarshal([]byte(text), &plugin); err != nil {
		t.Fatal(err)
	}
	if plugin.Preparation == nil || plugin.Preparation.Input["source"] != "./starter:api.yaml" {
		t.Fatalf("expected escaped source ./starter:api.yaml, got %+v", plugin.Preparation)
	}
	adapterCfg, _ := plugin.Preparation.Manifest["adapter"].(map[string]any)
	if adapterCfg["source"] != "./starter:api.yaml" {
		t.Fatalf("expected escaped adapter.source, got %#v", adapterCfg)
	}
	proc, _ := plugin.Process.([]any)
	if len(proc) != 5 || proc[3] != "./starter:api.yaml" {
		t.Fatalf("expected escaped process source, got %#v", proc)
	}
	reinput, err := json.Marshal(plugin.Preparation.Input)
	if err != nil {
		t.Fatal(err)
	}
	text, diag, err = call("plugins", "inspect", string(reinput))
	if err != nil {
		t.Fatalf("re-inspect ./starter:api.yaml input: %s %s, %v", text, diag, err)
	}
	if err := json.Unmarshal([]byte(text), &plugin); err != nil || plugin.Preparation == nil || plugin.Preparation.Input["source"] != "./starter:api.yaml" {
		t.Fatalf("re-inspect lost escaped source: %s, %v", text, err)
	}
}
