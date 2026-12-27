from logging import Logger


def filter_by_schema_keys(obj, schema):
    try:
        return {k: v for k, v in obj.items() if k in schema or k == "messages"}
    except Exception:
        return obj


def _pair_tool_results(messages: list[dict], logger: Logger) -> list[dict]:
    """Pair by the latest call ID, using a result's name to resolve overlaps."""
    latest_call: dict[str, int] = {}
    pending_by_name: dict[tuple[str, str], int] = {}
    results: dict[int, dict] = {}
    for index, message in enumerate(messages):
        if "arguments" in message:
            call_id = message["id"]
            previous = latest_call.get(call_id)
            if previous is not None and previous not in results:
                # The earlier tool may still reply after another tool reuses its ID.
                name = messages[previous]["name"]
                if isinstance(name, str) and name:
                    pending_by_name[call_id, name] = previous
            latest_call[call_id] = index
        elif "actionExecutionId" in message:
            call_id = message["actionExecutionId"]
            call_index = latest_call.get(call_id)
            if call_index is None:
                continue
            name = message.get("actionName")
            if isinstance(name, str) and name != messages[call_index]["name"]:
                call_index = pending_by_name.pop((call_id, name), call_index)
            results[call_index] = message

    ordered = []
    for index, message in enumerate(messages):
        if "actionExecutionId" in message:
            continue
        ordered.append(message)
        if index in results:
            ordered.append({**results[index], "actionName": message["name"]})
        elif "arguments" in message:
            logger.warning(
                "Tool call result message not found for id: %s", message["id"]
            )
    return ordered
