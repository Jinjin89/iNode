# iNode architecture

How the model in `design.md` is built. This document follows the model and never the other way round: it may only use concepts defined there (node, run, trigger, plugin). If something here would require the user to learn a new idea, either `design.md` is changed on purpose or this document is simplified.

**Built so far:** the core, boxes with `map`, `choose`, `repeat`, `retry`, `try` and `agent`, bundled nodes including `file.save`, program text/file bindings, an immutable file store, folder/git (`.flow` and `.node`) and running-process plugins, the stdio MCP and OpenAPI adapters, secrets, backend/command line, triggers with `schedule.every`, `schedule.daily` and `folder.new_file`, run to here, run from here, extract, `fits` (what can connect here), plugin search, project watch, and Canvas, Runs, When, Plugins and Secrets. Not built yet: opening files from the page, "move into box" and web-request triggers; the plugin contract lists its unbuilt capabilities.

## Shape

One backend per project folder. Two clients, the browser frontend and the command line, use one interface to it. Neither client contains rules of its own, so they cannot drift apart.

The interface is grouped by what the user manages:

| Group | Operations |
|---|---|
| Help | tutorial text, source labels |
| Nodes | list, describe |
| Workflows | open, save (reject stale copies), check, extract, `fits` (what can connect here), watch project |
| Runs | start, run part, stop, list, show, watch live, run again, run from here, remove finished runs |
| Triggers | add, remove, list, switch on or off, clear waiting events |
| Plugins | inspect a source, search local/starter plugins, list missing, install, remove |
| Secrets | set, list names, remove |

## Backend

Six parts, each with one job.

| Part | Job |
|---|---|
| **Catalog** | Knows every node and trigger kind: those described by plugins, and the workflows and nodes in the project folder. |
| **Checker** | Decides whether a workflow is well formed. Returns a list of problems, each naming the step, the input and what to change. |
| **Runner** | Performs runs. Starts each step when what it references or comes after is ready, starts child runs, applies the failure rule, and reports every change to the store and to watchers. |
| **Plugin host** | Installs plugins and retains one process registry across catalog reloads, dispatching concurrent calls by id under the plugin contract in design.md. Catalog initialization runs behind the live HTTP service; shutdown cancels and joins it. |
| **Trigger service** | Loads trigger definitions, checks each as the two-step workflow it is, starts and stops watching for its kind, stores each accepted event as a waiting run, and starts those runs one at a time, in order. |
| **Store** | Keeps run records (including those still waiting for their trigger), files, secrets, plugin state and which triggers are on. |

Rules that hold the parts together:

- **One checker.** It owns workflow structure, types, input constraints, cycles and "no outside effect" inference. The backend also rejects invalid program bindings when loading descriptions. After each edit the frontend sends the workflow, saved or not, and draws the answer: problems, references (canvas lines), and typed ports. Plugins validate their operations at run time.
- **One entry to the runner: start a run of a node.** A press of Run, a command, a trigger event, a plugin's call and "try this node alone" all arrive the same way. Run from here is the same entry, given an inline workflow made of the selected steps with the copied values as its inputs; the new run's record links to the run and step it came from.
- **The runner executes a checked snapshot.** It runs the definitions as they were when checked, and does not look up definitions that may change during the run. The snapshot is kept with the record.
- **A node is performed by one of two things.** The runner performs workflows; a plugin performs everything else. Program descriptions and setup share one process launcher and process-group cancellation; bindings are in the skill (`skills/inode/SKILL.md`).
- **Waiting does not block children.** A run waiting on child runs does not occupy a scheduler execution slot needed by those children.
- **Values are checked at the edges.** Checker and runner share one type tree; runtime checks enforce the value rules in `design.md`.
- **Records form a tree.** Each run records its node, inputs, parent run, and for every step its state (waiting, running, done, failed, interrupted), what it received and what it returned. Data is stored as is, files by reference to unchanged contents, secrets by name, live objects as a placeholder.
- **An accepted event is a run record.** Accepting an event means writing a run record in the waiting state, forced to disk before the source is told it was accepted. There is no separate queue to hand over from: a trigger's queue is its records that are waiting and have never started. Leaving the queue is the same record being marked started, also forced to disk, so after a crash a record is either still queued or started and therefore interrupted, never both and never neither. Ordinary progress of a run is written without that cost.

### One run, end to end

`inode run digest feed=https://…`

1. The command line connects to the project's backend, starting it if needed, and asks to start a run of `digest`.
2. The checker validates `digest` and its inputs. Problems are returned and nothing starts.
3. The runner snapshots the definitions, creates the run record and starts every step that is ready.
4. For a plugin's node, the plugin host sends run to that plugin. For a workflow, the runner starts a child run. When `map` asks to call `summarize_article`, the request comes back through the plugin host and becomes a child run.
5. Each change is written to the store and sent to anyone watching.
6. When the last step finishes, the outputs are returned and printed.

The frontend's Run button does exactly the same, and draws the live updates on the canvas.

## Frontend

The frontend draws what the backend says and sends back what the user did.

The Guide panel stays beside the work and opens when a project has no runs. Its text comes from the read-only help operation: `docs/tutorial.md`, embedded in the binary and also printed by `inode help` without starting a backend.

Five screens:

- **Canvas.** Ctrl/⌘+B toggles **Nodes**. **Run** starts an installed node. **Open** edits local workflows. **Inspect** shows plugin workflows read-only with **Save a copy** for editing. **Add** asks before installing a plugin. Clicking a card or connection opens the right-hand editor. Closed cards show step `doc` notes, summarize boxes, lists and objects, and label wire sources. Up to four wired object keys get separate rows. **Expand on canvas** enables in-place editing. Box pickers use `fits` to rank nodes and show which inputs the caller supplies and which to fill. Secret fields can store new secrets. Inline workflows open in a full editor. Inputs and Outputs cards group ports visually while `.flow` ports and CLI arguments stay flat. Wires can start at typed object fields. Wires that skip columns route around intervening cards. Hovering over or selecting a card highlights its wires. Unchecked connections are marked. Drop a wire on empty canvas to add a matching node or expose a port. `/` adds a step. To splice in a node, select a wire and press `/` or drop the node onto the wire. **Make a node** extracts selected steps. One table in `model.ts` drives shortcuts, tooltips and `?`. **Run** and **Run to here** show live results with **Use this**. **Open full run** shows the read-only record, including child runs. Without declared outputs, successful runs show the last finished step’s result. Project watch refreshes the catalog and canvas.
- **Runs.** Group by date or workflow. State pills show counts and filter the list. Each row offers **Stop**, **Cancel waiting event**, **Run again** or **Remove** as appropriate. **Clean up…** removes finished runs in bulk. **Back to Runs** preserves filters. **Open in editor** selects the failed step. **Run again** reuses inputs with the current node. Partial runs stop at the same step. Unsaved workflows use their snapshot. **Run from here** previews what it will reuse before starting.
- **When.** Trigger cards are grouped under **Errors**, **On** and **Off**. Each starts with a switch and optional `doc` title, shows current and waiting runs, and links **Last** and **Last failure** separately. **+ New trigger** and **Duplicate** open a collapsible form above the list where **Use event data** connects event outputs to run inputs. **Run without you…** prefills it from a successful saved workflow run.
- **Plugins.** **Installed** lists problems first, with node names and collapsible access and program details. **Available** is searchable. **+ Add plugin** opens a source dialog leading to inspection. **Reinstall** repeats inspection. Review access, program and bindings before confirming. Drafts survive visits to Secrets. Rows flag changes since confirmation. The install log stays until dismissed.
- **Secrets.** The shared `NewSecretDialog` stores secrets and confirms replacements. The list shows only names, with actions to replace or remove.

One confirmation names the item and consequence before discarding edits, removing runs, triggers, plugins or secrets, or clearing waiting events. Progress disables only its own action or row.

Ports supply type structure and display text. `Field` chooses the matching control. Open-ended objects default to key-value rows with a **JSON** switch. `Value` shows uniform lists of flat objects as compact tables and plain objects as aligned rows, generating **JSON** on demand. Both show file names and sizes. The backend checks files without copying, imports paths at acceptance or unchecked connections, validates output references and stores blobs durably before records reference them.

## Command line

A thin client of the same interface.

| Command | Does |
|---|---|
| `inode run [--to <step>] <node> key=value` | starts a run (or only through `<step>`) and prints its outputs |
| `inode extract <workflow> --steps … [--inputs …] [--outputs …] [--save <name>]` | extracts steps into a node and optionally saves it |
| `inode nodes`, `inode show <node>` | lists and describes nodes |
| `inode fits <node or workflow> <port or path> [--all] [--json]` | ranks nodes that fit a port or box and shows what to fill |
| `inode runs [--node …] [--trigger …] [--state …]`, `inode runs show/follow/stop/again <id>`, `inode runs remove <id>...` | lists runs with optional filters, shows, follows, stops or repeats a run, or removes finished records |
| `inode runs from <id> <step> [--start]` | previews a run from that step of a past run; `--start` starts it |
| `inode trigger add [--doc <text>] <kind> key=value run=<node> key=value` | adds a trigger, initially off, with a generated name such as `schedule.daily-1` |
| `inode trigger list/on/off/clear/remove` | lists triggers and what each does, switches one on or off, clears its waiting events, removes it |
| `inode secret set <name>`, `inode secret list/remove` | stores a secret, asking for the value without showing it or reading it from standard input, never from the command line; lists names; removes one |
| `inode search [query]`, `inode add <plugin>` | finds local plugins and starters. On a terminal, `add` asks the same questions as the page. Automation supplies the reviewed answers as one JSON object. |
| `inode watch` | streams single-line `{revision}` JSON events as project files, plugins or secret names change |
| `inode start`, `inode stop` | starts the backend and opens the frontend; stops the backend |

- Commands that need the project connect to its backend and start it if none is running. Help, version, shell completion and `inode skill`, which prints the embedded guide for AI agents (`skills/inode/SKILL.md`), do not start it, and `inode stop` never starts one in order to stop it.
- A backend started by a command keeps running. The command says that it started it, when switched-on triggers start, and how to stop it.
- Problems from the checker are printed in the same words the frontend shows.

## Files on disk

```
my-project/
  digest.flow           a workflow (shared)
  nodes/                your own nodes: description + program (shared)
  triggers/             one file per trigger: two steps, event and run (shared)
  plugins               the plugins this project uses, with versions (shared)
  .inode/               the backend's private data (not shared):
                        installed plugins, run records, files, secrets,
                        which triggers are on
```

- Everything outside `.inode/` is plain text that can be read, edited by hand, and put under version control. Saving a workflow from the frontend rewrites its file, so comments written by hand in it are lost.
- Having a project's files is not permission to run its contents. A copied project reports its missing plugins and waits for an explicit install; its triggers start as off; its secrets are asked for.
- A `.flow` file stores canvas positions and visual input/output card groupings only in its optional `view`. Saves and run snapshots preserve it. Checking, running and change detection ignore it.

## Reach

The control interface listens only on the local machine and requires a credential that is created each time the backend starts and given to the two clients automatically through a private file in `.inode/`. Browser requests and live connections are accepted only from the frontend's own address, so another web page cannot drive the backend. Web requests received for triggers arrive on a separate address and never reach the control interface. Managing iNode from another machine is not provided.

## Stack

| Part | Choice | Reason |
|---|---|---|
| Backend | Go | Ships as one executable with the built frontend inside, which makes installation one step. Cheap concurrent runs and process supervision are what the runner and plugin host need. |
| Frontend | TypeScript, React, React Flow | React Flow is the usual library for node canvases and can draw nodes inside nodes. That is only drawing; the backend stays the authority on what a box means. The built page is kept in the repository (`web/dist`), so building iNode needs only Go; `./build.sh` rebuilds both, and `./build.sh --check` fails when the built page does not match its source. |
| Storage | Plain folders: one JSON file per run. SQLite when listing and searching runs need it. | Local, no server, simple to back up. |
| Client to backend | JSON over HTTP: a request names one operation and its arguments, and the reply is one JSON line per value, or one error. Following a run is a reply that stays open and sends the run's current record at each change; a slow follower skips to the newest. | Any language can call it, and it needs nothing beyond HTTP. |
| Plugins | Separate processes exchanging JSON; a small Python helper library for authors | Plugins are not tied to the backend's language. |
| Python plugins | Own environment per plugin, created at install | Installation also provides a suitable Python or reports clearly that one is missing. |

The bundled standard nodes are written in Go, so a new user needs no Python until they install a Python plugin.

A desktop app is a possible later addition: a window around the same frontend, made with a wrapper such as Wails or MyGo. The backend does not depend on one, because it must also run with no window, and the wrapper's own way of calling Go from the page is not used, because the command line could not share it.
