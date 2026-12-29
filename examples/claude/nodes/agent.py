import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agent_common
import json


def build_cmd(mode, binary, prompt, has_dir, schema, resume_id, model, effort, **_):
    argv = [binary, "-p", "--output-format", "json", "--permission-prompts", "none",
            "--disable-slash-commands", "--no-chrome", "--strict-mcp-config", "--safe-mode",
            "--disallowedTools", "mcp__*"]
    if mode == "edit":
        argv += ["--permission-mode", "acceptEdits", "--tools", "Read,Glob,Grep,Edit,Write"]
        if resume_id:
            argv += ["--resume", resume_id]
    else:
        argv += ["--no-session-persistence", "--permission-mode", "dontAsk",
                 "--tools", "Read,Glob,Grep" if has_dir else ""]
        if mode == "extract":
            argv += ["--json-schema", json.dumps(schema, separators=(",", ":"))]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    return argv, prompt.encode("utf-8")


def parse_result(mode, stdout_bytes, **_):
    try:
        payload = json.loads(stdout_bytes)
    except ValueError:
        payload = None
        for event in agent_common.json_events(stdout_bytes):
            if event.get("type") == "result":
                payload = event
    if isinstance(payload, list):
        payload = next((ev for ev in reversed(payload) if isinstance(ev, dict) and ev.get("type") == "result"), None)
    if not isinstance(payload, dict) or payload.get("type") != "result":
        raise ValueError("expected a JSON result from Claude Code")
    text = payload.get("result")
    if payload.get("is_error") is True or payload.get("subtype") != "success" or payload.get("error"):
        detail = [payload.get(k) for k in ("subtype", "result", "error", "errors")]
        raise ValueError(agent_common.classify_failure("claude", "provider error", str(detail)))
    if text is not None and not isinstance(text, str):
        raise ValueError("Claude Code returned invalid text")
    text = text or ""
    if mode == "extract":
        return {"data": agent_common.extract_data(text, payload.get("structured_output"))}
    if mode == "edit":
        return {"text": text, "session_id": payload.get("session_id")}
    return {"text": text}


if __name__ == "__main__":
    agent_common.run_agent("claude", "claude", build_cmd, parse_result)
