from logging import Logger


def filter_by_schema_keys(obj, schema):
    try:
        return {k: v for k, v in obj.items() if k in schema or k == "messages"}
    except Exception:
        return obj


def _pair_tool_results(messages: list[dict], logger: Logger) -> list[dict]:
    """Use the latest call for an ID, or the latest unanswered match by name."""
    latest_call: dict[str, int] = {}
    earlier_calls: dict[tuple[str, str], list[int]] = {}
    results: dict[int, dict] = {}
    for index, message in enumerate(messages):
        if "arguments" in message:
            call_id = message["id"]
            previous = latest_call.get(call_id)
            latest_call[call_id] = index
            if previous is None:
                continue
            name = messages[previous]["name"]
            if isinstance(name, str) and name:
                # An empty stack identifies a completed tool. An unknown name
                # may just be a display label, so it still falls back to the ID.
                pending = earlier_calls.setdefault((call_id, name), [])
                if previous not in results:
                    pending.append(previous)
        elif "actionExecutionId" in message:
            call_id = message["actionExecutionId"]
            call_index = latest_call.get(call_id)
            if call_index is None:
                continue
            name = message.get("actionName")
            if isinstance(name, str) and name:
                earlier = earlier_calls.get((call_id, name))
                same_tool = name == messages[call_index]["name"]
                if earlier and (not same_tool or call_index in results):
                    call_index = earlier.pop()
                elif earlier is not None and not same_tool:
                    logger.warning("Ignoring stale tool result for id: %s", call_id)
                    continue
            if call_index in results:
                logger.warning("Replacing previous tool result for id: %s", call_id)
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
