import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agent_common
import json
from pathlib import Path


def build_cmd(mode, binary, prompt, has_dir, scratch_dir, schema, resume_id, model, effort, **_):
    out_path = os.path.join(scratch_dir, "last_message.txt")
    sandbox = "workspace-write" if mode == "edit" else "read-only"
    argv = [binary, "--no-daemon", "-a", "never", "exec", "--disable", "hooks"]
    if not resume_id:
        argv.append("--no-subagents")
    if mode == "edit":
        argv += [
            "-c", "sandbox_workspace_write.writable_roots=[]",
            "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
            "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
        ]
    elif not has_dir:
        argv += ["--disable", "shell_tool", "--disable", "view_image"]
    argv += ["-C", ".", "-s", sandbox]
    if resume_id:
        argv.append("resume")
    argv += ["--json", "-o", out_path, "--skip-git-repo-check"]
    if mode != "edit":
        argv.append("--ephemeral")
    if mode == "extract":
        strict = agent_common.normalize_strict_schema(schema)
        schema_path = agent_common.write_json(scratch_dir, "schema.json", strict)
        argv += ["--output-schema", schema_path]
    if model:
        argv += ["-m", model]
    if effort:
        argv += ["-c", f"model_reasoning_effort={json.dumps(effort)}"]
    if resume_id:
        argv.append(resume_id)
    argv.append("-")
    return argv, prompt.encode("utf-8")


def parse_result(mode, stdout_bytes, scratch_dir, **_):
    thread_id = None
    fallback_text = ""
    completed = False
    seen = False
    last_error = failed_error = None
    for line in stdout_bytes.splitlines():
        line = line.strip()
        if not line.startswith(b"{"):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            raise ValueError("Codex returned malformed JSON event") from None
        kind = event.get("type")
        if not kind:
            continue
        seen = True
        if kind == "thread.started":
            thread_id = event.get("thread_id")
        elif kind == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                fallback_text = item["text"]
        elif kind == "turn.completed":
            completed = True
        elif kind in ("turn.failed", "error"):
            error = str(event.get("error") or event.get("message") or "provider error")
            if kind == "turn.failed":
                completed = False
                failed_error = error
            else:
                last_error = error
    if not seen or not completed or failed_error:
        status = "turn.failed" if failed_error else "incomplete turn"
        raise ValueError(agent_common.classify_failure("codex", status, failed_error or last_error or ""))
    out_path = Path(scratch_dir, "last_message.txt")
    text = agent_common.read_text_limited(out_path) if out_path.exists() else fallback_text
    if mode == "extract":
        return {"data": agent_common.extract_data(text)}
    if mode == "edit":
        return {"text": text, "session_id": thread_id}
    return {"text": text}


if __name__ == "__main__":
    agent_common.run_agent("codex", "codex", build_cmd, parse_result)
