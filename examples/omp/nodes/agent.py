import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agent_common
import json
import re
import uuid


_MENTION_RE = re.compile(r'(?:^|[\s(\[{<"\'`])@(?:"[^"]+"|\'[^\']+\'|[^\s@]+)')
_TOOL_DENIED_RE = re.compile(
    r'(?i)^(?:Tool|Eval prelude)[ \t]+"[^"]+"[ \t]+'
    r'(?:is[ \t]+blocked[ \t]+by[ \t]+(?:user|tool)[ \t]+policy|'
    r'requires[ \t]+approval[ \t]+but[ \t]+no[ \t]+interactive[ \t]+UI[ \t]+available)\b'
)


_GUARD_JS = r"""import fs from "node:fs";
import path from "node:path";

const root = fs.realpathSync(process.cwd());
const ALLOWED = new Set(["read", "grep", "glob", "edit", "write"]);

function underRoot(p) {
    const rel = path.relative(root, p);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function confined(raw) {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0") ||
        raw !== raw.trim() || raw.includes("\\") || /^[~@:]/.test(raw) || raw.includes("://") ||
        raw.split(/[\\/]/).includes("..")) return false;

    let cur = path.resolve(root, raw);
    if (!underRoot(cur)) return false;
    const tail = [];
    try {
        for (;;) {
            try {
                fs.lstatSync(cur);
                break;
            } catch (err) {
                if (err.code !== "ENOENT" || cur === root) return false;
                tail.unshift(path.basename(cur));
                cur = path.dirname(cur);
            }
        }
        // lstat finds even a dangling link. Resolve it separately so ENOENT here blocks the call.
        const real = fs.realpathSync(cur);
        if (real !== root && !underRoot(real)) return false;
        const finalPath = path.join(real, ...tail);
        return underRoot(finalPath) && !path.relative(root, finalPath).split(path.sep).some(s => s.toLowerCase() === ".inode");
    } catch {
        return false;
    }
}

export default function (pi) {
    pi.on("tool_call", (event) => {
        const name = event?.toolName;
        const block = reason => ({ block: true, reason: 'Tool "' + name + '" is blocked by tool policy.\nReason: ' + reason });
        if (!ALLOWED.has(name)) return block("tool is not allowed");
        if (name !== "write" && name !== "edit") return;

        const input = event.input;
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            input.input !== undefined || input.diff !== undefined || input.edits !== undefined) {
            return block("writes are confined to dir");
        }
        const paths = ["path", "file_path", "rename"].filter(k => k in input).map(k => input[k]);
        if (!paths.length || !paths.every(confined)) return block("writes are confined to dir");
    });
}
"""


def build_cmd(mode, binary, prompt, has_dir, scratch_dir, schema, resume_id, model, effort, **_):
    if _MENTION_RE.search(prompt):
        raise ValueError("omp expands @file mentions in prompts; remove @path mentions or write the path without @")

    argv = [binary, "-p"]
    if mode != "edit":
        argv.append("--no-tools")
    argv += ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files",
             "--no-lsp", "--no-pty", "--no-title"]
    if mode == "edit":
        config = {"edit": {"mode": "replace"},
                  "mcp": {"enableProjectConfig": False, "allowedServers": ["__inode_none__"]}}
        cfg_path = agent_common.write_json(scratch_dir, "config.json", config)
        guard_path = os.path.join(scratch_dir, "guard.js")
        with open(guard_path, "w", encoding="utf-8") as file:
            file.write(_GUARD_JS)
        argv += ["--only-mcp", "__inode_none__", "--config", cfg_path,
                 "--mode", "json", "--approval-mode", "write",
                 "--tools", "read,grep,glob,edit,write", "--trusted-extension", guard_path]
        if resume_id:
            argv += ["--resume", resume_id]
        else:
            # A terminal session in this folder could otherwise be resumed automatically.
            fresh_id = str(uuid.uuid4())
            agent_common.write_json(scratch_dir, "expected_session.json", {"id": fresh_id})
            argv += ["--session-id", fresh_id]
    else:
        output = "text" if mode == "extract" else "json"
        argv += ["--mode", output, "--no-session", "--approval-mode", "always-ask"]
        if has_dir:
            argv += ["--tools", "read,grep,glob"]
        if mode == "extract":
            schema_path = agent_common.write_json(scratch_dir, "schema.json", schema)
            argv += ["--output-schema", schema_path, "--output-schema-mode", "strict"]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--thinking", effort]
    return argv, prompt.encode("utf-8")


def assistant_text(message):
    if message is None:
        return ""
    reason = message.get("stopReason")
    if reason in ("error", "aborted"):
        label = "status ABORTED" if reason == "aborted" else "status ERROR"
        detail = str(message.get("errorMessage") or reason)
        raise ValueError(agent_common.classify_failure("omp", label, detail))

    content = message.get("content")
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        raise ValueError("Oh My Pi returned invalid text")
    chunks = []
    for part in content:
        if isinstance(part, dict) and part.get("type") == "text":
            if not isinstance(part.get("text"), str):
                raise ValueError("Oh My Pi returned invalid text")
            chunks.append(part["text"])
    return "".join(chunks)


def denied_tool(event):
    result = event.get("result")
    if not isinstance(result, dict) or not (event.get("isError") is True or result.get("isError") is True):
        return False
    content = result.get("content")
    if isinstance(content, list):
        content = "\n".join(part["text"] for part in content
                            if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
    return isinstance(content, str) and any(_TOOL_DENIED_RE.search(line) for line in content.splitlines())


def parse_result(mode, stdout_bytes, scratch_dir, **_):
    if mode == "extract":
        text = stdout_bytes.decode("utf-8", "replace")
        return {"data": agent_common.extract_data(text)}

    session_id = assistant_msg = fallback_msg = None
    seen = ended = tool_denied = False
    last_error = ""
    for line in stdout_bytes.splitlines():
        line = line.strip()
        if not line.startswith(b"{"):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            raise ValueError("Oh My Pi returned malformed JSON event") from None
        seen = True
        kind = event.get("type")
        if kind == "agent_start":
            ended = False
            assistant_msg = fallback_msg = None
            last_error = ""
        elif kind == "tool_execution_end" and denied_tool(event):
            tool_denied = True
        elif kind == "session" and isinstance(event.get("id"), str):
            session_id = event["id"]
        elif kind == "agent_end":
            ended = event.get("isTerminal") is not False
            if not ended:
                continue
            messages = event.get("messages")
            if isinstance(messages, list):
                assistant_msg = next((msg for msg in reversed(messages)
                                      if isinstance(msg, dict) and msg.get("role") == "assistant"), None)
        elif kind in ("auto_retry_start", "message_update"):
            last_error = event.get("errorMessage") or event.get("error") or last_error

        msg = event.get("message")
        if isinstance(msg, dict) and msg.get("role") == "assistant":
            last_error = msg.get("errorMessage") or msg.get("error") or last_error
            if kind in ("message_end", "turn_end"):
                fallback_msg = msg
    if tool_denied:
        raise ValueError(agent_common.classify_failure("omp", "provider error", "tool denied"))
    if not seen or not ended:
        raise ValueError(agent_common.classify_failure("omp", "incomplete turn", str(last_error)))

    text = assistant_text(assistant_msg or fallback_msg)
    if mode == "edit":
        expected_path = os.path.join(scratch_dir, "expected_session.json")
        if os.path.exists(expected_path):
            with open(expected_path, encoding="utf-8") as file:
                expected_id = json.load(file)["id"]
            if session_id != expected_id:
                raise ValueError("Oh My Pi did not open the requested fresh session")
        return {"text": text, "session_id": session_id}
    return {"text": text}


if __name__ == "__main__":
    agent_common.run_agent("omp", "omp", build_cmd, parse_result, exit_hints={3: "cost cap", 4: "schema_violation"})
