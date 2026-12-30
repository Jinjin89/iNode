import copy
import hashlib
import json
import os
from pathlib import Path
import re
import select
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
from contextlib import ExitStack


def normalize_strict_schema(schema):
    def visit(node):
        if isinstance(node, list):
            for item in node:
                visit(item)
        if not isinstance(node, dict):
            return
        props = node.get("properties")
        kind = node.get("type")
        if node.get("additionalProperties") not in (None, False):
            raise ValueError("codex.extract requires additionalProperties to be false or omitted on object schemas")
        if kind == "object" or (isinstance(kind, list) and "object" in kind) or isinstance(props, dict):
            if not isinstance(props, dict):
                raise ValueError("codex.extract requires explicit object properties in schema")
            node["additionalProperties"] = False
            node["required"] = list(props)
        for key in ("properties", "$defs", "definitions"):
            if isinstance(node.get(key), dict):
                for sub in node[key].values():
                    visit(sub)
        for key in ("items", "anyOf", "oneOf", "allOf"):
            visit(node.get(key))

    result = copy.deepcopy(schema)
    visit(result)
    return result


def option(inputs, name):
    value = inputs.get(name, "")
    if not isinstance(value, str) or any(c in value for c in "\x00\n\r"):
        sys.exit(f"{name} must be single-line text without NUL")
    value = value.strip()
    if value.startswith("-"):
        sys.exit(f"{name} cannot start with a dash")
    return value or None


def safe_dir(path):
    path = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    project = os.environ.get("INODE_PROJECT_DIR")
    if (path == os.path.dirname(path) or path == home or ".inode" in Path(path).parts
            or os.path.exists(os.path.join(path, ".inode"))
            or project and os.path.commonpath([path, os.path.realpath(project)]) == path):
        sys.exit("choose a dir other than /, your home, .inode, or a folder containing .inode "
                 "(use a subfolder or separate checkout)")
    return path


def resolve_dir(path):
    if not isinstance(path, str) or not path.strip() or "\x00" in path:
        sys.exit("dir must be a non-blank folder path without NUL")
    if ".." in Path(path).parts:
        sys.exit("choose a dir without '..' path components")
    if path.startswith("~"):
        if path != "~" and not path.startswith("~/"):
            sys.exit("use ~ or ~/folder for your own home directory")
        path = os.path.expanduser(path)
    elif not os.path.isabs(path):
        project = os.environ.get("INODE_PROJECT_DIR")
        if not project:
            sys.exit("relative dir needs INODE_PROJECT_DIR; supply an absolute folder path")
        path = os.path.join(project, path)
    return safe_dir(path)


def open_pinned_dir(cwd, create=False):
    # Keep the canonical leaf open so launch inherits the directory we checked.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(os.sep, flags)
    try:
        for part in Path(cwd).parts[1:]:
            try:
                child = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass  # Another edit may have created this segment.
                child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def check_dir(cwd, dir_fd):
    if safe_dir(cwd) != cwd or not os.path.samestat(os.fstat(dir_fd), os.stat(cwd, follow_symlinks=False)):
        sys.exit("dir changed during the run; check the folder and try again")


def temp_root():
    project = os.environ.get("INODE_PROJECT_DIR")
    if project:
        project = os.path.realpath(project)
    for root in (tempfile.gettempdir(), "/tmp", "/var/tmp"):
        root = os.path.realpath(root)
        if ".inode" in Path(root).parts or project and os.path.commonpath([root, project]) == project:
            continue
        if os.path.isdir(root) and os.access(root, os.W_OK | os.X_OK):
            return root
    sys.exit("set TMPDIR to a writable folder outside the project")


def safe_id(value):
    return isinstance(value, str) and re.fullmatch(
        r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", value
    ) is not None


def resume_session(token, vendor, dir_hash):
    if token == "":
        return None
    parts = token.split(":", 4) if isinstance(token, str) else []
    if len(parts) != 5 or parts[:2] != ["inode-session", "v1"] or not safe_id(parts[4]):
        sys.exit("invalid session; use the session returned by edit")
    if parts[2] != vendor:
        sys.exit(f"session belongs to a different agent; use a {vendor}.edit session")
    if parts[3] != dir_hash:
        sys.exit("session belongs to a different dir; use the folder returned by edit")
    return parts[4]


def classify_failure(binary, status_label, private_text):
    # Only local labels and recognized status codes may appear in the run history.
    if not re.fullmatch(r"exit status -?\d{1,3}|provider error|turn\.failed|incomplete turn|"
                        r"status (?:WAITING|ERROR|FAILED|CANCELED|ABORTED)", status_label):
        status_label = "provider error"
    lower = private_text.lower()
    if (any(s in lower for s in ("unknown model", "invalid model", "model not found", "unsupported model",
                                 "invalid effort", "invalid --thinking", "unexpected argument",
                                 "unknown option", "unknown flag", "unknown provider"))
            or re.search(r"\bmodel\b[^\n]{0,120}\bnot found\b", lower)):
        return f"{binary} rejected the model, effort, or CLI option ({status_label}); check inputs and CLI version"
    if any(s in lower for s in ("rate limit", "quota", "too many requests", "429", "billing", "credit",
                                "allowance", "cost cap", "max-cost")):
        return f"{binary} hit a rate or quota limit ({status_label}); try again later"
    if any(s in lower for s in ("not logged in", "sign in", "login", "unauthorized", "authentication",
                                "not authenticated", "invalid credentials", "invalid api key", "api key")):
        return f"{binary} authentication failed ({status_label}); run '{binary}' in a terminal to sign in"
    if any(s in lower for s in ("waiting", "interactive input")):
        return f"{binary} paused waiting for interactive input or approval ({status_label}); make the prompt self-contained"
    if any(s in lower for s in ("auto-denied", "auto denied", "denied by", "permission_denied",
                                "tool denied", "write denied", "action denied", "approval denied")):
        return f"{binary} denied a requested tool or approval ({status_label}); adjust the prompt or folder"
    if (any(s in lower for s in ("session not found", "conversation not found", "no conversation",
                                 "thread not found", "no sessions found", "expired"))
            or re.search(r"\bsession\b[^\n]{0,120}\bnot found\b", lower)):
        return f"{binary} could not resume that session ({status_label}); start a fresh edit without session"
    if any(s in lower for s in ("schema", "structured_output", "structured output",
                                "max_structured_output",
                                "schema_violation", "output-schema", "without a yield", "invalid yield")):
        return f"{binary} could not produce valid structured output ({status_label}); simplify the schema or prompt"
    if any(s in lower for s in ("connection refused", "network", "dns", "timed out", "timeout",
                                "econnreset", "unreachable", "proxy")):
        return f"{binary} could not reach its service ({status_label}); check network and proxy settings"
    return f"{binary} failed ({status_label}); run '{binary}' in a terminal to inspect details"


def private_output(data):
    text = data.decode("utf-8", "replace")
    try:
        return str(json.loads(text))
    except ValueError:
        # JSONL errors can contain escaped text. Also keep plain warning or error lines for classification.
        details = (str(ev) for ev in json_events(data) if ev.get("error") or ev.get("errors"))
        return text + "\n" + "\n".join(details)


def diagnostic(binary, message):
    message = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", message)
    secrets = [v for k, v in os.environ.items()
               if len(v) >= 6 and re.search(r"KEY|SECRET|TOKEN|PASS|AUTH|CREDENTIAL|PROXY", k, re.I)]
    for value in sorted(secrets, key=len, reverse=True):
        message = message.replace(value, "[redacted]")
    message = re.sub(r"\b([a-zA-Z][a-zA-Z0-9+.-]*://)[^\s/@]+@", r"\1[redacted]@", message)
    message = re.sub(r'(?i)("[\w.-]*(?:key|token|password|secret|authorization)[\w.-]*"\s*:\s*)"(?:\\.|[^"\\])*"',
                     r'\1"[redacted]"', message)
    message = re.sub(r"(?i)(\b(?:bearer|basic) +|(?:api[_ -]?key|token|password|secret)\s*[:=]\s*)\S+",
                     r"\1[redacted]", message)
    message = " ".join(message.replace("\x00", "").split())[:400]
    return message if message.startswith(binary + " ") else f"{binary}: {message}"


def run_cli(binary, argv, stdin_bytes, env):
    limit = 8 * 1024 * 1024
    stdout, stderr = bytearray(), bytearray()
    pending = memoryview(stdin_bytes)
    with selectors.DefaultSelector() as pipes, subprocess.Popen(
        argv, cwd=None, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True
    ) as proc:
        try:
            os.set_blocking(proc.stdin.fileno(), False)
            # Pump all three pipes together, even if the CLI writes before reading the prompt.
            pipes.register(proc.stdin, selectors.EVENT_WRITE)
            pipes.register(proc.stdout, selectors.EVENT_READ, stdout)
            pipes.register(proc.stderr, selectors.EVENT_READ, stderr)
            while pipes.get_map():
                for key, _ in pipes.select():
                    if key.fileobj is proc.stdin:
                        try:
                            sent = os.write(key.fd, pending[:select.PIPE_BUF])
                            pending = pending[sent:]
                        except BlockingIOError:
                            continue
                        except BrokenPipeError:
                            pending = b""
                        if pending:
                            continue
                    else:
                        chunk = os.read(key.fd, 65536)
                        if chunk:
                            if len(key.data) + len(chunk) > limit:
                                sys.stderr.write(f"{binary}: CLI output exceeded 8 MiB on a single stream\n")
                                sys.stderr.flush()
                                # iNode gives this wrapper its own process group. Never kill a caller's group.
                                if os.getpid() == os.getpgrp():
                                    os.killpg(os.getpgrp(), signal.SIGKILL)
                                else:
                                    proc.kill()
                                    proc.wait()
                                sys.exit(1)
                            key.data.extend(chunk)
                            continue
                    pipes.unregister(key.fileobj)
                    key.fileobj.close()
            return subprocess.CompletedProcess(argv, proc.wait(), bytes(stdout), bytes(stderr))
        except BaseException:
            if proc.returncode is None:
                proc.kill()
            raise


def read_text_limited(path, limit=2 * 1024 * 1024):
    with open(path, "rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"Codex last_message.txt is too large (limit {limit} bytes)")
    return data.decode("utf-8")


def write_json(scratch_dir, name, data):
    path = os.path.join(scratch_dir, name)
    with open(path, "w", encoding="utf-8") as file:
        json.dump(data, file)
    return path


def json_events(stdout_bytes):
    for line in stdout_bytes.splitlines():
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            yield event


def extract_data(text, structured=None):
    if structured is None and isinstance(text, str):
        text = text.strip()
        try:
            structured = json.loads(text)
        except ValueError:
            fence = re.fullmatch(r"```(?:json)?(.*)```", text, re.I | re.S)
            if fence:
                try:
                    structured = json.loads(fence[1])
                except ValueError:
                    pass
    if not isinstance(structured, dict):
        raise ValueError("extract expected a JSON object in the agent reply")
    return structured


def run_agent(vendor, binary, build_cmd, parse_result, exit_hints=None):
    try:
        mode = sys.argv[1] if len(sys.argv) == 2 else ""
        if mode not in ("ask", "extract", "edit"):
            sys.exit("choose ask, extract or edit")
        inputs = json.load(sys.stdin)
        if not isinstance(inputs, dict):
            sys.exit("supply one JSON object of inputs")
        prompt = inputs.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            sys.exit("prompt needs non-blank text")
        model, effort = option(inputs, "model"), option(inputs, "effort")
        schema = inputs.get("schema")
        if mode == "extract" and not isinstance(schema, dict):
            sys.exit("schema must be a JSON object")

        folder = inputs.get("dir", "")
        has_dir = folder != ""
        resume_id = None
        if has_dir or mode == "edit":
            cwd = resolve_dir(folder)
            if mode == "edit":
                dir_hash = hashlib.sha256(cwd.encode("utf-8")).hexdigest()[:16]
                resume_id = resume_session(inputs.get("session", ""), vendor, dir_hash)
            if (mode != "edit" or os.path.exists(cwd)) and not os.path.isdir(cwd):
                sys.exit("dir must be an existing directory")

        env = os.environ.copy()
        for name in ("INODE_PROJECT_DIR", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT",
                     "CODEX_THREAD_ID", "CODEX_CI", "AGY_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID",
                     "PI_SESSION_FILE", "PI_TOOL_CALL_ID", "PI_SESSION_ID", "OMP_BASH_SESSION",
                     "PI_TOOL_BRIDGE_URL", "PI_TOOL_BRIDGE_TOKEN", "PI_TOOL_BRIDGE_SESSION",
                     "PI_ARTIFACTS_DIR", "PI_EVAL_LOCAL_ROOTS", "PI_TOUCH_SOCK",
                     "PI_TOUCH_ID", "PI_TOUCH_SYNC"):
            env.pop(name, None)
        env["PATH"] = os.pathsep.join(p for p in env.get("PATH", "").split(os.pathsep) if os.path.isabs(p))
        exe = shutil.which(binary, path=env["PATH"])
        if not exe:
            sys.exit(f"{binary} CLI not found on PATH; install it and verify '{binary} --version' works")

        with ExitStack() as temps:
            base = temp_root()
            if not has_dir:
                cwd = temps.enter_context(tempfile.TemporaryDirectory(prefix="inode-agent-cwd-", dir=base))
            dir_fd = open_pinned_dir(cwd, create=mode == "edit")
            temps.callback(os.close, dir_fd)
            check_dir(cwd, dir_fd)
            env["PWD"] = cwd
            scratch_dir = temps.enter_context(tempfile.TemporaryDirectory(prefix="inode-agent-scratch-", dir=base))
            argv, stdin_bytes = build_cmd(
                mode=mode, binary=exe, prompt=prompt, has_dir=has_dir,
                scratch_dir=scratch_dir, schema=schema, resume_id=resume_id, model=model, effort=effort,
            )
            original = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
            temps.callback(os.close, original)
            temps.callback(os.fchdir, original)
            check_dir(cwd, dir_fd)
            os.fchdir(dir_fd)
            proc = run_cli(binary, argv, stdin_bytes, env)
            check_dir(cwd, dir_fd)
            if proc.returncode:
                detail = exit_hints.get(proc.returncode) if exit_hints else None
                if detail is None:
                    detail = private_output(proc.stderr) + "\n" + private_output(proc.stdout)
                sys.exit(classify_failure(binary, f"exit status {proc.returncode}", detail))
            parsed = parse_result(mode=mode, stdout_bytes=proc.stdout, stderr_bytes=proc.stderr,
                                  scratch_dir=scratch_dir)

        if mode == "extract":
            result = {"data": parsed.get("data")}
            if not isinstance(result["data"], dict):
                sys.exit(f"{binary} extract needs a JSON object")
        else:
            result = {"text": parsed.get("text")}
            if not isinstance(result["text"], str):
                sys.exit(f"{binary} returned invalid text")
            if mode == "edit":
                session_id = parsed.get("session_id")
                if not safe_id(session_id):
                    sys.exit(f"{binary} did not return a valid session ID")
                if resume_id and session_id != resume_id:
                    sys.exit(f"{binary} returned a different session ID on resume")
                result["dir"] = cwd
                result["session"] = f"inode-session:v1:{vendor}:{dir_hash}:{session_id}"
        json.dump(result, sys.stdout)
    except (OSError, ValueError) as error:
        sys.exit(diagnostic(binary, str(error)))
