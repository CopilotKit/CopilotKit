from logging import Logger


def filter_by_schema_keys(obj, schema):
    try:
        return {k: v for k, v in obj.items() if k in schema or k == "messages"}
    except Exception:
        return obj


def _pair_tool_results(messages: list[dict], logger: Logger) -> list[dict]:
    """Place each result after the nearest preceding call with the same ID."""
    # Providers can reuse IDs across turns. Index results by call position so a
    # later call cannot change the name or result of an earlier one.
    latest_call: dict[str, int] = {}
    results: dict[int, dict] = {}
    for index, message in enumerate(messages):
        if "arguments" in message:
            latest_call[message["id"]] = index
        elif "actionExecutionId" in message:
            call_index = latest_call.get(message["actionExecutionId"])
            if call_index is not None:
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
