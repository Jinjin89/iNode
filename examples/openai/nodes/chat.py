import json, sys, urllib.error, urllib.request


def call_responses(inputs, messages, tools, retry_hint):
    body = {"model": inputs["model"], "store": False, "input": messages}
    if tools is not None:
        body["tools"] = [dict(tool, type="function", strict=False) for tool in tools]
    request = urllib.request.Request(
        inputs["url"],
        json.dumps(body).encode(),
        {"content-type": "application/json", "authorization": "Bearer " + inputs["key"]},
    )
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            answer = json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"OpenAI answered {error.code}; check the key, model and URL, then try again")
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        reason = getattr(error, "reason", error)
        sys.exit(f"could not reach OpenAI ({reason}); check the network and URL, then try again")
    except ValueError:
        sys.exit("OpenAI returned invalid JSON; check the URL, then try again")
    if not isinstance(answer, dict) or answer.get("status") != "completed":
        details = answer.get("incomplete_details") if isinstance(answer, dict) else None
        reason = (
            details.get("reason", answer.get("status", "unknown"))
            if isinstance(details, dict)
            else (answer.get("status", "unknown") if isinstance(answer, dict) else "unknown")
        )
        sys.exit(f"the model stopped without a full reply ({reason}); {retry_hint}")
    output = answer.get("output")
    if not isinstance(output, list):
        return None
    return output


def translate_messages(items):
    messages = []
    for message in items:
        calls = message.get("calls") or []
        if message["role"] == "tool":
            messages.append({"type": "function_call_output", "call_id": message["id"], "output": message["text"]})
        elif calls and calls[0].get("content"):
            messages.extend(calls[0]["content"])
        else:
            if message.get("text") or not calls:
                item = {"role": message["role"], "content": message["text"]}
                if message["role"] == "assistant":
                    item["phase"] = "commentary" if calls else "final_answer"
                messages.append(item)
            messages.extend(
                {"type": "function_call", "call_id": call["id"], "name": call["name"], "arguments": json.dumps(call["input"])}
                for call in calls
            )
    return messages


def parse_output(output, allow_calls, retry_hint):
    text, calls, answered = [], [], False
    empty_msg = (
        "the model returned no final answer or tool calls; try again or choose another model"
        if allow_calls
        else "the model returned no text reply; try again or choose another model"
    )
    if output is None:
        sys.exit(empty_msg)
    for item in output:
        if not isinstance(item, dict):
            kind = "text and function calls" if allow_calls else "text"
            sys.exit(f"the model returned an unsupported response item; choose a model that returns {kind}")
        if item.get("status") not in (None, "completed"):
            sys.exit(f"the model returned an unfinished item ({item['status']}); {retry_hint}")
        if item.get("type") == "function_call" and allow_calls:
            raw_args = item.get("arguments")
            if isinstance(raw_args, dict):
                arguments = raw_args
            elif isinstance(raw_args, str):
                try:
                    arguments = json.loads(raw_args)
                    if not isinstance(arguments, dict):
                        raise ValueError()
                except (ValueError, TypeError):
                    sys.exit("the model returned invalid function arguments; try again or choose another model")
            else:
                sys.exit("the model returned invalid function arguments; try again or choose another model")
            if not isinstance(item.get("call_id"), str) or not isinstance(item.get("name"), str):
                sys.exit("the model returned invalid function arguments; try again or choose another model")
            calls.append({"id": item["call_id"], "name": item["name"], "input": arguments})
        elif item.get("type") == "message":
            content = item.get("content") or []
            if not isinstance(content, list):
                kind = "text and function calls" if allow_calls else "text"
                sys.exit(f"the model returned an unsupported response item; choose a model that returns {kind}")
            commentary = item.get("phase") == "commentary"
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "refusal":
                    subject = "request" if allow_calls else "prompt"
                    sys.exit(f"the model refused the {subject}; revise the {subject} and try again")
                if part.get("type") == "output_text":
                    piece = part.get("text") if isinstance(part.get("text"), str) else ""
                    if allow_calls or not commentary:
                        text.append(piece)
                    answered = answered or not commentary
        elif item.get("type") != "reasoning":
            kind = "text and function calls" if allow_calls else "text"
            sys.exit(f"the model returned an unsupported response item; choose a model that returns {kind}")
    if not calls and not answered:
        sys.exit(empty_msg)
    return "".join(text), calls


inputs = json.load(sys.stdin)
if "request" in inputs:
    messages = translate_messages(inputs["request"]["messages"])
    tools = inputs["request"].get("tools") or []
    output = call_responses(inputs, messages, tools, "shorten the task or try again")
    text, calls = parse_output(output, True, "shorten the task or try again")
    if calls:
        # Keep the complete output, including encrypted reasoning and assistant phase, for exact replay.
        calls[0]["content"] = output
    json.dump({"reply": {"text": text, "calls": calls}}, sys.stdout)
else:
    messages = []
    if inputs.get("instructions"):
        messages.append({"role": "system", "text": inputs["instructions"]})
    messages.append({"role": "user", "text": inputs["prompt"]})
    output = call_responses(inputs, translate_messages(messages), None, "shorten the prompt or try again")
    text, _ = parse_output(output, False, "shorten the prompt or try again")
    json.dump({"text": text}, sys.stdout)
