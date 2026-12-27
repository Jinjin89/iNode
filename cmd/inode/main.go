package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"go.yaml.in/yaml/v3"
	"golang.org/x/term"
	"inode"
)

const fitsUsage = "fits <node or workflow> <port or path> [--all] [--json]"
const triggerArgs = "[--doc <text>] <kind> key=value ... run=<node> key=value ..."
const triggerAddUsage = "trigger add " + triggerArgs
const triggerSaveUsage = "trigger save <name> <version> " + triggerArgs + " (or a JSON workflow)"
const usage = "usage: inode run [--to <step>] <node> key=value ... | extract <workflow> --steps s1,s2 [--inputs step.port,...] [--outputs step.port,...] [--save <name>] | nodes | show <node> | " + fitsUsage + " | check <workflow or JSON> | save <workflow> <version> <JSON> | workflow remove <name> <version> | runs [--node <name>] [--trigger <name>] [--state <state>] | runs show|stop|follow|again <id> | runs remove <id>... | runs from <id> <step> [--start] | " + triggerAddUsage + " | " + triggerSaveUsage + " | trigger list/on/off/remove/clear [name] | secret create <name> | secret set <name> (prompt or stdin; one trailing line ending removed) | secret list | secret remove <name> | search [query] | watch | add <plugin source or its answers as JSON> | remove <plugin> | plugins [inspect <plugin source>] | start | stop | help | skill (the guide for AI agents) | version"

var (
	stdinReader     io.Reader
	stdinIsTerminal = func() bool { return term.IsTerminal(int(os.Stdin.Fd())) }
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := command(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func command(ctx context.Context, args []string, out, diagnostic io.Writer) error {
	if len(args) == 0 {
		return fmt.Errorf("%s", usage)
	}
	if program := adapterPrograms[args[0]]; program != nil && len(args) > 1 && args[1] == "--" {
		return program(ctx, args[2:], os.Stdin, out, diagnostic)
	}
	if len(args) == 1 {
		switch args[0] {
		case "help", "--help", "-h":
			_, err := fmt.Fprint(out, inode.Help(), "\n", usage, "\n")
			return err
		case "skill":
			_, err := fmt.Fprint(out, inode.Skill())
			return err
		case "version", "--version":
			_, err := fmt.Fprintln(out, "inode dev")
			return err
		case "serve":
			return inode.Serve(ctx, ".")
		}
	}
	operation, rest := args[0], args[1:]
	if len(rest) > 0 && operation != "run" {
		if _, exists := inode.OperationArgs(operation + " " + rest[0]); exists {
			operation, rest = operation+" "+rest[0], rest[1:]
		}
	}
	n, exists := inode.OperationArgs(operation)
	readsSecret := operation == "secret set" || operation == "secret create"
	if readsSecret {
		n = 1
	}
	if operation == "start" && len(rest) == 0 {
		exists = true
	}
	commands := map[string]func(context.Context, *inode.Client, []string, io.Writer, io.Writer) error{"run": run, "extract": extract, "fits": fits}
	var arguments []any
	var filters map[string]string
	var triggerDraft []string
	switch operation {
	case "trigger save", "trigger add":
		if len(rest) < n {
			return fmt.Errorf("%s", usage)
		}
		triggerDraft, rest = rest[n-1:], rest[:n-1]
		n--
	case "runs remove":
		if len(rest) == 0 {
			return fmt.Errorf("usage: inode runs remove <id>...")
		}
		arguments, rest = []any{rest}, nil
	case "runs":
		filters = map[string]string{}
		for len(rest) > 0 {
			flag, value, hasEq := strings.Cut(rest[0], "=")
			rest = rest[1:]
			if flag != "--node" && flag != "--trigger" && flag != "--state" {
				return fmt.Errorf("unknown runs flag %q; use --node, --trigger or --state", flag)
			}
			if !hasEq && len(rest) > 0 {
				value, rest = rest[0], rest[1:]
			}
			if value == "" || (!hasEq && strings.HasPrefix(value, "--")) {
				return fmt.Errorf("%s needs a value", flag)
			}
			key := strings.TrimPrefix(flag, "--")
			if filters[key] != "" {
				return fmt.Errorf("%s is repeated; supply it once", flag)
			}
			filters[key] = value
		}
	}
	for _, value := range rest {
		var arg any = value
		if !readsSecret && triggerDraft == nil && operation != "workflow remove" && commands[operation] == nil && operation != "search" && (strings.HasPrefix(value, "{") || strings.HasPrefix(value, "[")) {
			if err := json.Unmarshal([]byte(value), &arg); err != nil {
				return err
			}
		}
		arguments = append(arguments, arg)
	}
	if operation == "search" && len(rest) == 0 {
		arguments = []any{""}
	}
	startFrom := false
	if operation == "runs from" {
		startFrom = len(rest) == 3 && rest[2] == "--start"
		if startFrom {
			arguments = arguments[:2]
		}
		arguments = append(arguments, startFrom)
	}
	if !exists || commands[operation] != nil && len(rest) < 1 || commands[operation] == nil && len(arguments) != n {
		return fmt.Errorf("%s", usage)
	}
	if operation == "run" {
		if _, _, _, err := parseRunArgs(rest); err != nil {
			return err
		}
	}
	if operation == "extract" {
		if _, _, _, _, _, err := parseExtractArgs(rest); err != nil {
			return err
		}
	}
	if operation == "fits" {
		if _, _, _, _, err := parseFitsArgs(rest); err != nil {
			return err
		}
	}
	client, started, err := inode.Connect(ctx, ".", operation != "stop")
	if err != nil {
		if operation == "stop" {
			_, err := fmt.Fprintln(out, "no backend is running")
			return err
		}
		return err
	}
	if started {
		fmt.Fprintln(diagnostic, "started backend for this project; switched-on triggers start when plugins are ready; use inode stop to stop it")
	}
	if operation == "start" {
		url := "http://" + client.Address + "/#" + client.Credential
		_, err := fmt.Fprintln(out, url)
		if err != nil {
			return err
		}
		var args []string
		switch runtime.GOOS {
		case "darwin":
			args = []string{"open", url}
		default:
			args = []string{"xdg-open", url}
		}
		cmd := exec.Command(args[0], args[1:]...)
		if err := cmd.Start(); err == nil {
			go cmd.Wait()
		}
		return err
	}
	if command := commands[operation]; command != nil {
		return command(ctx, client, rest, out, diagnostic)
	}
	if triggerDraft != nil {
		flow, err := parseTrigger(ctx, client, operation, triggerDraft)
		if err != nil {
			return err
		}
		arguments = append(arguments, flow)
	}
	if readsSecret {
		var value []byte
		fd := int(os.Stdin.Fd())
		if term.IsTerminal(fd) {
			fmt.Fprint(diagnostic, "Secret value: ")
			value, err = term.ReadPassword(fd)
			fmt.Fprintln(diagnostic)
		} else {
			value, err = io.ReadAll(os.Stdin)
		}
		if err != nil {
			return err
		}
		secret := string(value)
		if text, ok := strings.CutSuffix(secret, "\n"); ok {
			secret = strings.TrimSuffix(text, "\r")
		}
		arguments = append(arguments, secret)
	}
	// A source written as an object already holds the answers, as plugins inspect lists them, so nothing is asked.
	if operation == "add" {
		if _, text := arguments[0].(string); text {
			source, err := confirmPlugin(ctx, client, arguments[0], out, diagnostic)
			if err != nil || source == nil {
				return err
			}
			arguments[0] = source
		}
	}
	err = client.Call(ctx, operation, arguments, func(data json.RawMessage) error {
		columns := map[string][]func(any) any{
			"nodes": {field("name"), func(row any) any {
				if problem := cleanField("problem")(row); problem != "" {
					return problem
				}
				return cleanField("doc")(row)
			}, field("version")},
			"runs":         {field("id"), runNode, field("state"), startedBy},
			"plugins":      {cleanField("name"), cleanField("version"), field("state"), cleanField("source"), cleanField("error")},
			"search":       {cleanField("name"), cleanField("origin"), searchInstalled, cleanField("source"), cleanField("doc")},
			"trigger list": {field("name"), triggerInstruction, field("state"), runField("current"), field("waiting"), runField("last"), runField("last_failure"), field("error"), field("version")},
			"secret list":  {func(row any) any { return row }},
		}[operation]
		if len(columns) > 0 {
			var rows []any
			if err := json.Unmarshal(data, &rows); err != nil {
				return err
			}
		printRows:
			for _, row := range rows {
				for key, value := range filters {
					if field(key)(row) != value {
						continue printRows
					}
				}
				values := make([]string, len(columns))
				for i, column := range columns {
					if value := column(row); value != nil {
						values[i] = fmt.Sprint(value)
						if operation == "runs" || operation == "trigger list" {
							values[i] = inode.SanitizeTerminal(values[i])
						}
					}
				}
				if operation == "nodes" {
					formatNodeRow(values)
				}
				if _, err := fmt.Fprintln(out, strings.Join(values, "\t")); err != nil {
					return err
				}
			}
			return nil
		}
		if operation == "check" {
			var report inode.CheckReport
			if err := json.Unmarshal(data, &report); err != nil {
				return err
			}
			if len(report.Problems) > 0 {
				return inode.Problems(report.Problems)
			}
		}
		if operation == "add" {
			var message string
			if err := json.Unmarshal(data, &message); err != nil {
				return err
			}
			_, err := fmt.Fprint(out, message)
			return err
		}
		if operation == "runs from" && !startFrom {
			var preview inode.RunFrom
			if err := json.Unmarshal(data, &preview); err != nil {
				return err
			}
			var source inode.Record
			err := client.Call(ctx, "runs show", []any{preview.Source.Run}, func(data json.RawMessage) error { return json.Unmarshal(data, &source) })
			if err == nil {
				fmt.Fprintf(diagnostic, "Source run %s, step %s, finished %s (%s ago)\n", preview.Source.Run, preview.Source.Step, source.Finished.Format(time.RFC3339), time.Since(source.Finished).Round(time.Second))
				fmt.Fprintf(diagnostic, "Start with: inode runs from %s %s --start\n", preview.Source.Run, preview.Source.Step)
			} else {
				var callErr *inode.CallError
				if !errors.As(err, &callErr) || callErr.Kind != "not_found" {
					return err
				}
			}
		}
		encoder := json.NewEncoder(out)
		if operation != "runs follow" && operation != "watch" {
			encoder.SetIndent("", "  ")
		}
		return encoder.Encode(data)
	})
	if err == nil && operation == "stop" {
		_, err = fmt.Fprintln(out, "backend stopped")
	}
	return err
}

func confirmPlugin(ctx context.Context, client *inode.Client, source any, out, diagnostic io.Writer) (any, error) {
	in := stdinReader
	if in == nil {
		in = os.Stdin
	}
	reader := bufio.NewReader(in)
	var readErr error
	readLine := func() (string, bool) {
		line, err := reader.ReadString('\n')
		if err != nil && err != io.EOF {
			readErr = err
			return "", false
		}
		if err == io.EOF && line == "" {
			return "", false
		}
		return strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r"), true
	}
	ask := func(label string, value any) string {
		display := inode.SanitizeTerminal(label)
		if value != nil {
			display += fmt.Sprintf(" [%s]", inode.SanitizeTerminal(fmt.Sprint(value)))
		}
		fmt.Fprint(diagnostic, display+": ")
		text, ok := readLine()
		if !ok {
			return ""
		}
		if text == "" && value != nil {
			return fmt.Sprint(value)
		}
		return strings.TrimSpace(text)
	}
	origSource, _ := source.(string)
	answered := map[string]bool{}
	for {
		var plugin inode.Plugin
		if err := client.Call(ctx, "plugins inspect", []any{source}, func(data json.RawMessage) error { return json.Unmarshal(data, &plugin) }); err != nil {
			return nil, err
		}
		prepared := plugin.Preparation
		shownSource := origSource
		if prepared == nil && plugin.Source != "" {
			shownSource = plugin.Source
		} else if shownSource == "" {
			shownSource = plugin.Source
		}
		if plugin.Error != "" {
			return nil, fmt.Errorf("%s", plugin.Error)
		}
		pinned := inode.Values{"source": shownSource, "kind": "plugin"}
		if prepared != nil {
			pinned = maps.Clone(prepared.Input)
		}
		pinned["revision"] = plugin.Revision
		if !stdinIsTerminal() {
			inspectCmd := inode.CommandText([]any{"inode", "plugins", "inspect", shownSource})
			if plugin.Revision == "" {
				return nil, fmt.Errorf("confirm %s on a terminal, or review `%s` and inspect the completed answers before adding", inode.SanitizeTerminal(shownSource), inode.SanitizeTerminal(inspectCmd))
			}
			explicit, _ := json.Marshal(pinned)
			addCmd := inode.CommandText([]any{"inode", "add", string(explicit)})
			return nil, fmt.Errorf("confirm %s on a terminal, or after reviewing `%s` run `%s`",
				inode.SanitizeTerminal(shownSource), inode.SanitizeTerminal(inspectCmd), inode.SanitizeTerminal(addCmd))
		}
		if prepared == nil {
			fmt.Fprintf(out, "%s\t%s\n", inode.SanitizeTerminal(plugin.Name), inode.SanitizeTerminal(plugin.Version))
			if shownSource != "" {
				fmt.Fprintln(out, "Source:", inode.SanitizeTerminal(shownSource))
			}
			fmt.Fprintln(out, inode.SanitizeTerminal(plugin.Doc))
			if len(plugin.Accesses) > 0 {
				fmt.Fprintln(out, "Accesses:")
				for _, access := range plugin.Accesses {
					fmt.Fprintln(out, "-", inode.SanitizeTerminal(access))
				}
			}
			if plugin.Setup != nil {
				fmt.Fprintln(out, "Setup:", inode.SanitizeTerminal(formatCommand(plugin.Setup)))
			}
			if plugin.Process != nil {
				fmt.Fprintln(out, "Program:", inode.SanitizeTerminal(formatCommand(plugin.Process)))
			}
			if len(plugin.Env) > 0 {
				fmt.Fprintln(out, "Env:")
				for _, key := range slices.Sorted(maps.Keys(plugin.Env)) {
					fmt.Fprintf(out, "- %s from secret %s\n", inode.SanitizeTerminal(key), inode.SanitizeTerminal(plugin.Env[key]))
				}
			}
			fmt.Fprintln(out, "Replacing a plugin stops its running process and calls.")
			if answer := ask("Install plugin? [y/N]", nil); answer != "y" && answer != "yes" {
				fmt.Fprintln(diagnostic, "not installed")
				return nil, readErr
			}
			return pinned, nil
		}
		fields := slices.DeleteFunc(slices.Clone(prepared.Editable), func(field inode.Editable) bool { return answered[field.Name] })
		if len(fields) == 0 {
			proc, ok := plugin.Process.([]any)
			if !ok {
				return nil, fmt.Errorf("plugin inspection did not supply a valid program command")
			}
			fmt.Fprintln(out, "Program:", inode.SanitizeTerminal(inode.CommandText(proc)), "\nWorking folder:", inode.SanitizeTerminal(prepared.WorkingDir))
			data, _ := json.MarshalIndent(sanitizeJSON(prepared.Manifest), "", "  ")
			fmt.Fprintln(out, string(data))
			fmt.Fprintln(out, "Replacing a plugin stops its running process and calls.")
			if answer := ask("Install plugin? [y/N]", nil); answer != "y" && answer != "yes" {
				fmt.Fprintln(diagnostic, "not installed")
				return nil, readErr
			}
			return pinned, nil
		}
		request := maps.Clone(prepared.Input)
		for _, field := range fields {
			answered[field.Name] = true
			switch field.Kind {
			case "bindings":
				var names []string
				if err := client.Call(ctx, "secret list", nil, func(data json.RawMessage) error { return json.Unmarshal(data, &names) }); err != nil {
					return nil, err
				}
				safeNames := make([]string, len(names))
				for i, name := range names {
					safeNames[i] = inode.SanitizeTerminal(name)
				}
				fmt.Fprintln(diagnostic, "Stored secrets:", strings.Join(safeNames, ", "))
				bindings, _ := field.Value.(map[string]any)
				if bindings == nil {
					bindings = map[string]any{}
				}
				suggested := slices.DeleteFunc(slices.Sorted(maps.Keys(bindings)), func(key string) bool { return bindings[key] != "" })
				for {
					var key string
					if len(suggested) > 0 {
						key, suggested = suggested[0], suggested[1:]
					} else if key = ask(field.Label+" — variable name (blank to finish)", nil); key == "" {
						break
					}
					name := ask("Stored secret name for "+key+" (blank to leave unset)", nil)
					if delete(bindings, key); name == "" {
						continue
					}
					if !slices.Contains(names, name) {
						return nil, fmt.Errorf("store secret %q first with inode secret set", name)
					}
					bindings[key] = name
				}
				request[field.Name] = bindings
			default:
				for _, key := range slices.Sorted(maps.Keys(field.Choices)) {
					fmt.Fprintf(diagnostic, "%s: %s\n", inode.SanitizeTerminal(key), inode.SanitizeTerminal(field.Choices[key]))
				}
				value := ask(field.Label, field.Value)
				if value != "" {
					request[field.Name] = value
				}
				if len(field.Choices) > 0 && field.Choices[value] == "" {
					return nil, fmt.Errorf("choose one of the listed values for %s", field.Label)
				}
			}
		}
		source = request
	}
}

func field(name string) func(any) any {
	return func(row any) any { return row.(inode.Values)[name] }
}

func cleanField(name string) func(any) any {
	return func(row any) any {
		value := field(name)(row)
		if value == nil {
			return ""
		}
		return inode.SanitizeTerminal(fmt.Sprint(value))
	}
}

func sanitizeJSON(value any) any {
	switch v := value.(type) {
	case string:
		return inode.SanitizeTerminal(v)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = sanitizeJSON(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[inode.SanitizeTerminal(key)] = sanitizeJSON(item)
		}
		return out
	}
	return value
}

func searchInstalled(row any) any {
	if installed, _ := field("installed")(row).(bool); installed {
		return "installed"
	}
	return ""
}

func formatCommand(value any) string {
	if list, ok := value.([]any); ok {
		return inode.CommandText(list)
	}
	return fmt.Sprint(value)
}

func formatNodeRow(row []string) {
	name := row[0]
	row[0] = inode.SanitizeTerminal(name)
	if row[2] == "" {
		return
	}
	// An escaped name can identify a different file with the same version.
	if row[0] != name {
		row[0], row[2] = "", ""
		row[1] += fmt.Sprintf(" (filename %q)", name+".flow")
	} else if strings.HasSuffix(name, ".flow") {
		// Commands strip one .flow suffix, so preserve it when it belongs to the name.
		row[0] += ".flow"
	}
}

func runNode(row any) any {
	node := field("node")(row)
	if node == "" && field("state")(row) == "corrupt" {
		return "(corrupt)"
	}
	if step, ok := field("step")(row).(string); ok && step != "" {
		return fmt.Sprintf("%s · %s", node, step)
	}
	return node
}

func startedBy(row any) any {
	if source, ok := field("source")(row).(map[string]any); ok {
		return fmt.Sprintf("%s / %s", source["run"], source["step"])
	}
	return field("trigger")(row)
}

func runField(name string) func(any) any {
	return func(row any) any {
		run, _ := field(name)(row).(map[string]any)
		if run == nil {
			return nil
		}
		at := run["finished"]
		if at == nil {
			at = run["started"]
		}
		return fmt.Sprintf("%s %s %s", run["state"], at, run["id"])
	}
}

func triggerInstruction(row any) any {
	flow, _ := field("workflow")(row).(map[string]any)
	if flow == nil {
		return nil
	}
	steps, _ := flow["steps"].(map[string]any)
	event, _ := steps["event"].(map[string]any)
	run, _ := steps["run"].(map[string]any)
	if event == nil || run == nil {
		return nil
	}
	settings, _ := event["in"].(map[string]any)
	parts := []string{fmt.Sprint(event["use"])}
	for _, name := range slices.Sorted(maps.Keys(settings)) {
		value, _ := json.Marshal(settings[name])
		parts = append(parts, name+"="+string(value))
	}
	node, ok := run["use"].(string)
	if !ok {
		node = "Inline workflow"
	}
	instruction := strings.Join(append(parts, "->", node), " ")
	if doc, _ := flow["doc"].(string); strings.TrimSpace(doc) != "" {
		instruction += " · " + strings.TrimSpace(doc)
	}
	return instruction
}

func lookupPorts(ctx context.Context, client *inode.Client, name string, partial bool) (map[string]any, error) {
	var node inode.Values
	err := client.Call(ctx, "show", []any{name}, func(data json.RawMessage) error { return json.Unmarshal(data, &node) })
	if err == nil {
		ports, _ := node["inputs"].(map[string]any)
		return ports, nil
	}
	if !partial {
		return nil, err
	}
	var nodes []inode.Values
	if nodesErr := client.Call(ctx, "nodes", nil, func(data json.RawMessage) error { return json.Unmarshal(data, &nodes) }); nodesErr == nil {
		target := strings.TrimSuffix(name, ".flow")
		for _, entry := range nodes {
			if entry["name"] == target {
				ports, _ := entry["inputs"].(map[string]any)
				return ports, nil
			}
		}
	}
	return nil, err
}

func readInputs(ctx context.Context, client *inode.Client, name string, args []string) (inode.Values, error) {
	return readNodeInputs(ctx, client, name, args, false)
}

func readNodeInputs(ctx context.Context, client *inode.Client, name string, args []string, partial bool) (inode.Values, error) {
	if partial && len(args) == 0 {
		return inode.Values{}, nil
	}
	ports, err := lookupPorts(ctx, client, name, partial)
	if err != nil {
		return nil, err
	}
	inputs := inode.Values{}
	for _, arg := range args {
		key, raw, found := strings.Cut(arg, "=")
		if !found {
			return nil, fmt.Errorf("input %q: use key=value", arg)
		}
		if _, duplicate := inputs[key]; duplicate {
			return nil, fmt.Errorf("input %q is repeated; supply it once", key)
		}
		var value any = raw
		port, _ := ports[key].(map[string]any)
		if port != nil && port["type"] == "file" {
			if strings.HasPrefix(strings.TrimSpace(raw), "{") {
				if json.Unmarshal([]byte(raw), &value) != nil {
					value = raw
				}
			}
		} else if port != nil && port["type"] != "text" && port["type"] != "secret" {
			if err := yaml.Unmarshal([]byte(raw), &value); err != nil {
				return nil, fmt.Errorf("input %q: supply a YAML value: %w", key, err)
			}
		}
		inputs[key] = value
	}
	return inputs, nil
}

func parseRunArgs(args []string) (node, step string, inputs []string, err error) {
	hasTo := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--to" || strings.HasPrefix(arg, "--to=") {
			if hasTo {
				return "", "", nil, fmt.Errorf("--to is repeated; supply it once")
			}
			hasTo = true
			if value, ok := strings.CutPrefix(arg, "--to="); ok {
				step = value
			} else if i+1 < len(args) {
				i++
				step = args[i]
			}
			if step == "" || strings.HasPrefix(step, "--") {
				return "", "", nil, fmt.Errorf("--to needs a step name")
			}
			continue
		}
		if node == "" {
			node = arg
		} else {
			inputs = append(inputs, arg)
		}
	}
	if node == "" {
		return "", "", nil, fmt.Errorf("%s", usage)
	}
	return node, step, inputs, nil
}

func parseFitsArgs(args []string) (targetUse string, path []string, showAll, asJSON bool, err error) {
	var positional []string
	seen := map[string]bool{}
	for i, arg := range args {
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") {
			positional = append(positional, arg)
			continue
		}
		if arg != "--all" && arg != "--json" {
			return "", nil, false, false, fmt.Errorf("unknown flag %q; use --all or --json", arg)
		}
		if seen[arg] {
			return "", nil, false, false, fmt.Errorf("%s is repeated; supply it once", arg)
		}
		seen[arg] = true
	}
	if len(positional) != 2 || positional[0] == "" {
		return "", nil, false, false, fmt.Errorf("usage: inode %s", fitsUsage)
	}
	targetUse, raw := positional[0], positional[1]
	if object := strings.TrimSpace(targetUse); strings.HasPrefix(object, "{") {
		if !json.Valid([]byte(object)) {
			return "", nil, false, false, fmt.Errorf("fits needs a valid workflow JSON object")
		}
		targetUse = object
	}
	if array := strings.TrimSpace(raw); strings.HasPrefix(array, "[") {
		if err := json.Unmarshal([]byte(array), &path); err != nil {
			return "", nil, false, false, fmt.Errorf("fits path must be a JSON array of strings: %w", err)
		}
	} else {
		separator := "."
		if !strings.Contains(raw, ".") && strings.Contains(raw, "/") {
			separator = "/"
		}
		path = strings.Split(raw, separator)
		if len(path) == 2 && !slices.Contains([]string{"in", "steps", "outputs", "source"}, path[0]) {
			if path[1] == "after" {
				path = []string{"steps", path[0], "after"}
			} else {
				path = []string{"steps", path[0], "in", path[1]}
			}
		}
	}
	if len(path) == 0 || slices.Contains(path, "") {
		return "", nil, false, false, fmt.Errorf("fits needs a non-empty path with no empty parts")
	}
	return targetUse, path, seen["--all"], seen["--json"], nil
}

func fits(ctx context.Context, client *inode.Client, args []string, out, diagnostic io.Writer) error {
	targetUse, path, showAll, asJSON, err := parseFitsArgs(args)
	if err != nil {
		return err
	}
	var use any = targetUse
	selfName := targetUse
	if strings.HasPrefix(targetUse, "{") {
		use = json.RawMessage(targetUse)
		selfName = ""
	}
	return client.Call(ctx, "fits", []any{use, path, selfName}, func(data json.RawMessage) error {
		return formatFits(data, showAll, asJSON, out, diagnostic)
	})
}

type fitRow struct {
	Name, Status, Mode, Port, Reason, Doc string
	WrapList                              bool     `json:"wrap_list"`
	CallerInputs                          []string `json:"caller_inputs"`
	FillInputs                            []string `json:"fill_inputs"`
}

func formatFitsDetail(row fitRow) string {
	if row.Status == "incompatible" && row.Reason != "" {
		return row.Reason
	}
	switch row.Mode {
	case "box":
		var parts []string
		if len(row.FillInputs) > 0 {
			parts = append(parts, "fill: "+strings.Join(row.FillInputs, ", "))
		}
		if len(row.CallerInputs) > 0 {
			parts = append(parts, "caller: "+strings.Join(row.CallerInputs, ", "))
		}
		if len(parts) > 0 {
			return strings.Join(parts, "; ")
		}
	case "wire":
		if row.WrapList {
			return "port: " + row.Port + " (list)"
		}
		return "port: " + row.Port
	}
	return row.Mode
}

func formatFits(data json.RawMessage, showAll, asJSON bool, out, diagnostic io.Writer) error {
	if asJSON {
		encoder := json.NewEncoder(out)
		encoder.SetIndent("", "  ")
		return encoder.Encode(data)
	}
	var result struct {
		Expected   string
		Candidates []fitRow
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return err
	}
	clean := inode.SanitizeTerminal
	printed := false
	for _, row := range result.Candidates {
		if !showAll && row.Status == "incompatible" {
			continue
		}
		if _, err := fmt.Fprintf(out, "%s\t%s\t%s\t%s\n", clean(row.Name), clean(row.Status), clean(formatFitsDetail(row)), clean(row.Doc)); err != nil {
			return err
		}
		printed = true
	}
	if !printed && !showAll {
		if result.Expected == "" {
			result.Expected = "this target"
		}
		_, err := fmt.Fprintf(diagnostic, "no installed nodes fit %s; try inode search or --all\n", clean(result.Expected))
		return err
	}
	return nil
}

func parseExtractArgs(args []string) (workflow string, steps, inputs, outputs []string, save string, err error) {
	inputs, outputs = []string{}, []string{}
	seen := map[string]bool{}
	splitList := func(flag, value string) ([]string, error) {
		if value == "" {
			return nil, fmt.Errorf("%s needs a comma-separated list", flag)
		}
		parts := strings.Split(value, ",")
		items := make([]string, 0, len(parts))
		for _, part := range parts {
			item := strings.TrimSpace(part)
			if item == "" {
				return nil, fmt.Errorf("%s has an empty item", flag)
			}
			items = append(items, item)
		}
		return items, nil
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !strings.HasPrefix(arg, "-") {
			if workflow != "" {
				return "", nil, nil, nil, "", fmt.Errorf("%s", usage)
			}
			workflow = arg
			continue
		}
		flag, value, hasEq := strings.Cut(arg, "=")
		switch flag {
		case "--steps", "--inputs", "--outputs", "--save":
		default:
			return "", nil, nil, nil, "", fmt.Errorf("unknown flag %q; %s", flag, usage)
		}
		if seen[flag] {
			return "", nil, nil, nil, "", fmt.Errorf("%s is repeated; supply it once", flag)
		}
		seen[flag] = true
		if !hasEq {
			if i+1 >= len(args) {
				return "", nil, nil, nil, "", fmt.Errorf("%s needs a value", flag)
			}
			i++
			value = args[i]
		}
		if strings.HasPrefix(value, "--") {
			return "", nil, nil, nil, "", fmt.Errorf("%s needs a value", flag)
		}
		switch flag {
		case "--steps":
			if steps, err = splitList(flag, value); err != nil {
				return "", nil, nil, nil, "", err
			}
		case "--inputs":
			if inputs, err = splitList(flag, value); err != nil {
				return "", nil, nil, nil, "", err
			}
		case "--outputs":
			if outputs, err = splitList(flag, value); err != nil {
				return "", nil, nil, nil, "", err
			}
		case "--save":
			if value == "" {
				return "", nil, nil, nil, "", fmt.Errorf("--save needs a name")
			}
			save = value
		}
	}
	if workflow == "" {
		return "", nil, nil, nil, "", fmt.Errorf("%s", usage)
	}
	if len(steps) == 0 {
		return "", nil, nil, nil, "", fmt.Errorf("extract needs --steps s1,s2")
	}
	return workflow, steps, inputs, outputs, save, nil
}

func extract(ctx context.Context, client *inode.Client, args []string, out, _ io.Writer) error {
	workflow, steps, inputs, outputs, save, err := parseExtractArgs(args)
	if err != nil {
		return err
	}
	var use any = workflow
	if strings.HasPrefix(workflow, "{") {
		if err := json.Unmarshal([]byte(workflow), &use); err != nil {
			return err
		}
	}
	var raw json.RawMessage
	if err := client.Call(ctx, "extract", []any{use, steps, inputs, outputs}, func(data json.RawMessage) error {
		raw = slices.Clone(data)
		return nil
	}); err != nil {
		return err
	}
	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	if save == "" {
		return encoder.Encode(raw)
	}
	var result struct {
		Inner json.RawMessage `json:"inner"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return err
	}
	if len(result.Inner) == 0 || string(result.Inner) == "null" {
		return fmt.Errorf("extract returned no inner workflow to save")
	}
	var inner any
	if err := json.Unmarshal(result.Inner, &inner); err != nil {
		return err
	}
	var saved json.RawMessage
	if err := client.Call(ctx, "save", []any{save, "", inner}, func(data json.RawMessage) error {
		saved = slices.Clone(data)
		return nil
	}); err != nil {
		return err
	}
	var savedObj struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(saved, &savedObj); err != nil {
		return err
	}
	var extractedObj map[string]any
	if err := json.Unmarshal(raw, &extractedObj); err != nil {
		return err
	}
	if name, _ := extractedObj["name"].(string); name != "" && savedObj.Name != "" {
		if wf, ok := extractedObj["workflow"].(map[string]any); ok {
			if stepsMap, ok := wf["steps"].(map[string]any); ok {
				if stepObj, ok := stepsMap[name].(map[string]any); ok {
					stepObj["use"] = savedObj.Name
				}
			}
		}
	}
	return encoder.Encode(struct {
		Saved     json.RawMessage `json:"saved"`
		Extracted map[string]any  `json:"extracted"`
	}{Saved: saved, Extracted: extractedObj})
}

func parseTrigger(ctx context.Context, client *inode.Client, operation string, args []string) (any, error) {
	if len(args) == 1 && strings.HasPrefix(strings.TrimSpace(args[0]), "{") {
		if !json.Valid([]byte(args[0])) {
			return nil, fmt.Errorf("%s needs a valid workflow JSON object", operation)
		}
		return json.RawMessage(args[0]), nil
	}
	var doc string
	if len(args) > 0 {
		if args[0] == "--doc" {
			if len(args) < 2 {
				return nil, fmt.Errorf("--doc needs text")
			}
			doc, args = args[1], args[2:]
		} else if text, ok := strings.CutPrefix(args[0], "--doc="); ok {
			doc, args = text, args[1:]
		}
	}
	i := slices.IndexFunc(args, func(arg string) bool { return strings.HasPrefix(arg, "run=") })
	if i < 1 {
		if operation == "trigger save" {
			return nil, fmt.Errorf("use %s", triggerSaveUsage)
		}
		return nil, fmt.Errorf("use %s", triggerAddUsage)
	}
	settings, err := readInputs(ctx, client, args[0], args[1:i])
	if err != nil {
		return nil, err
	}
	name := strings.TrimPrefix(args[i], "run=")
	inputs, err := readInputs(ctx, client, name, args[i+1:])
	if err != nil {
		return nil, err
	}
	return inode.Workflow{Doc: strings.TrimSpace(doc), Steps: map[string]inode.Step{
		"event": {Use: inode.Definition{Name: args[0]}, In: settings},
		"run":   {Use: inode.Definition{Name: name}, In: inputs, After: []string{"event"}},
	}}, nil
}

func run(ctx context.Context, client *inode.Client, args []string, out, diagnostic io.Writer) error {
	node, step, inputArgs, err := parseRunArgs(args)
	if err != nil {
		return err
	}
	inputs, err := readNodeInputs(ctx, client, node, inputArgs, step != "")
	if err != nil {
		return err
	}
	op, callArgs := "run", []any{node, inputs, "", ""}
	if step != "" {
		op, callArgs = "run part", []any{node, step, inputs, "", ""}
	}
	var id string
	// Keep the acknowledgement so an interrupt can stop the accepted run.
	if err := client.Call(context.WithoutCancel(ctx), op, callArgs, func(data json.RawMessage) error { return json.Unmarshal(data, &id) }); err != nil {
		return err
	}
	var record inode.Record
	receive := func(data json.RawMessage) error { return json.Unmarshal(data, &record) }
	err = client.Call(ctx, "runs follow", []any{id}, receive)
	if ctx.Err() != nil {
		if err := client.Call(context.Background(), "runs stop", []any{id}, func(json.RawMessage) error { return nil }); err != nil {
			return err
		}
		err = client.Call(context.Background(), "runs follow", []any{id}, receive)
	}
	if err != nil {
		return err
	}
	fmt.Fprintf(diagnostic, "run %s: %s\n", record.ID, record.State)
	if record.State != "done" {
		return errors.New(record.Error)
	}
	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	return encoder.Encode(record.Outputs)
}
