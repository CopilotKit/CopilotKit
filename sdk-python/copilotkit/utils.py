from logging import Logger


def filter_by_schema_keys(obj, schema):
    try:
        return {k: v for k, v in obj.items() if k in schema or k == "messages"}
    except Exception:
        return obj


def _pair_tool_results(messages: list[dict], logger: Logger) -> list[dict]:
    """Pair by the latest call ID, using a result's name to resolve overlaps."""
    latest_call: dict[str, int] = {}
    earlier_calls: dict[tuple[str, str], int] = {}
    results: dict[int, dict] = {}
    for index, message in enumerate(messages):
        if "arguments" in message:
            call_id = message["id"]
            previous = latest_call.get(call_id)
            if previous is not None:
                # Keep answered calls too, so a replay cannot claim the new call.
                name = messages[previous]["name"]
                if isinstance(name, str) and name:
                    earlier_calls[call_id, name] = previous
            latest_call[call_id] = index
        elif "actionExecutionId" in message:
            call_id = message["actionExecutionId"]
            latest = latest_call.get(call_id)
            if latest is None:
                continue
            call_index = latest
            name = message.get("actionName")
            if isinstance(name, str) and name != messages[latest]["name"]:
                call_index = earlier_calls.get((call_id, name), latest)
            if call_index in results:
                if call_index != latest:
                    logger.warning("Ignoring stale tool result for id: %s", call_id)
                    continue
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
