import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agent_common
import json
import re


_DENY_RE = re.compile(
    r"(?i)\b(?:"
    r"auto[- ]?denied|"
    r"tool(?:[ \t]+call)?[ \t]+(?:['\"`]?[A-Za-z0-9_.*:-]+['\"`]?[ \t]+)?(?:was[ \t]+)?(?:denied|rejected|refused)|"
    r"(?:write_file|read_file|command|mcp|action|approval)(?:[ \t]+call)?[ \t]+(?:was[ \t]+)?(?:denied|rejected|refused)|"
    r"denied[ \t]+by[ \t]+(?:permission|policy|rule)"
    r")\b"
)


def build_cmd(mode, binary, prompt, has_dir, scratch_dir, schema, resume_id, model, effort, **_):
    deny = ["command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]
    if mode != "edit":
        deny.insert(0, "write_file(*)")
    if not has_dir:
        deny.insert(0, "read_file(*)")
    settings = {
        "allowNonWorkspaceAccess": False,
        "toolPermission": "request-review" if has_dir else "strict",
        "permissions": {"deny": deny},
    }
    if mode != "edit":
        settings["agentMode"] = ""
    settings_path = agent_common.write_json(scratch_dir, "settings.json", settings)
    argv = [binary, "--no-server", "--sandbox", "--disable-slash-commands",
            "--input-format", "stream-json", "--output-format", "stream-json",
            "--settings", settings_path]
    if mode == "edit":
        argv += ["--mode", "accept-edits"]
    if mode == "extract":
        schema_path = agent_common.write_json(scratch_dir, "schema.json", schema)
        argv += ["--json-schema", schema_path]
    if resume_id:
        argv += ["--conversation", resume_id]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    event = {"event": "user", "message": {"content": prompt}}
    return argv, (json.dumps(event, separators=(",", ":")) + "\n").encode("utf-8")


def parse_result(mode, stdout_bytes, stderr_bytes, **_):
    ev = None
    for event in agent_common.json_events(stdout_bytes):
        if event.get("event") == "result":
            ev = event
    if ev is None:
        raise ValueError("expected a result event from Antigravity")
    payload = ev["result"] if isinstance(ev.get("result"), dict) else ev
    status = payload.get("status")
    if status != "SUCCESS" or payload.get("error") or ev.get("error"):
        label = f"status {status}" if status in ("WAITING", "ERROR", "FAILED", "CANCELED") else "provider error"
        detail = [status, payload.get("error"), ev.get("error"), payload.get("response")]
        raise ValueError(agent_common.classify_failure("agy", label, str(detail)))
    stderr_text = stderr_bytes.decode("utf-8", "replace")
    if any(_DENY_RE.search(line) for line in stderr_text.splitlines()):
        raise ValueError(agent_common.classify_failure("agy", "provider error", "auto-denied"))
    text = payload.get("response")
    if text is not None and not isinstance(text, str):
        raise ValueError("Antigravity returned invalid text")
    text = text or ""
    if mode == "extract":
        return {"data": agent_common.extract_data(text, payload.get("structured_output"))}
    if mode == "edit":
        session_id = payload.get("conversation_id") or ev.get("conversation_id")
        return {"text": text, "session_id": session_id}
    return {"text": text}


if __name__ == "__main__":
    agent_common.run_agent("agy", "agy", build_cmd, parse_result)
