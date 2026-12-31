package runtime

import (
	"context"
	"errors"
	"log"
	"strings"
)

type uiAgent struct {
	next Agent
	a2ui *A2UIConfig
	mcp  []MCPServer
}

func (a *uiAgent) Run(ctx context.Context, input map[string]any, emit func(Event) error) error {
	if request, ok := object(input["forwardedProps"])["__proxiedMCPRequest"]; ok {
		return a.proxy(ctx, input, object(request), emit)
	}
	var a2ui *a2uiStream
	if a.a2ui != nil {
		a2ui = newA2UI(a.a2ui, prepareA2UI(a.a2ui, input))
	}
	tools, err := a.discover(ctx, input)
	if err != nil {
		return err
	}
	calls := map[string]*mcpCall{}
	order := []string{}
	// By call id: the tool name of the last start, whether an earlier start had
	// arguments or another name, and whether a result is already known.
	names, restarted, answered := map[string]string{}, map[string]bool{}, map[string]bool{}
	if len(tools) > 0 {
		messages, _ := input["messages"].([]any)
		for _, message := range messages {
			m := object(message)
			if id := str(m["toolCallId"]); m["role"] == "tool" && id != "" {
				answered[id] = true
			}
		}
	}
	var terminal Event
	failed := false
	forward := func(event Event) error {
		result := event["type"] == "TOOL_CALL_RESULT"
		if result {
			if err := emit(event); err != nil {
				return err
			}
		}
		if a2ui != nil {
			for _, activity := range a2ui.process(event) {
				if err := emit(activity); err != nil {
					return err
				}
			}
		}
		if !result {
			return emit(event)
		}
		return nil
	}
	err = a.next.Run(ctx, input, func(event Event) error {
		kind, id := str(event["type"]), str(event["toolCallId"])
		if terminal != nil {
			return errors.New("agent emitted events after RUN_FINISHED")
		}
		if kind == "RUN_FINISHED" {
			terminal = event
			return nil
		}
		if kind == "RUN_STARTED" {
			event["input"] = input
		}
		switch kind {
		case "RUN_ERROR":
			failed = true
		case "TOOL_CALL_START":
			name := str(event["toolCallName"])
			if previous, ok := names[id]; !ok {
				order = append(order, id)
			} else if call := calls[id]; previous != name || call != nil && hasArguments(call.args) {
				restarted[id] = true
			}
			names[id] = name
			delete(calls, id)
			if tool, ok := tools[name]; ok {
				calls[id] = &mcpCall{tool: tool, result: answered[id]}
			}
		case "TOOL_CALL_ARGS":
			if call := calls[id]; call != nil {
				call.args += str(event["delta"])
				if len(call.args) > 4<<20 {
					return errors.New("MCP arguments exceed size limit")
				}
			}
		case "TOOL_CALL_RESULT":
			answered[id] = true
			if call := calls[id]; call != nil {
				call.result = true
			}
		}
		return forward(event)
	})
	if err != nil {
		return err
	}
	if terminal == nil {
		return nil
	}
	succeeded := !failed && (terminal["outcome"] == nil || object(terminal["outcome"])["type"] == "success")
	for _, id := range order {
		call := calls[id]
		if succeeded && call != nil && !call.result {
			if call.args == "" && (restarted[id] || restartsEarlierCall(input, id, call.tool.name)) {
				log.Printf("MCP tool call %q (%s) left open: started again without its arguments", id, call.tool.name)
				continue
			}
			if err := a.executeCall(ctx, id, call, forward); err != nil {
				return err
			}
		}
	}
	if a2ui != nil {
		for _, event := range a2ui.finish() {
			if err := emit(event); err != nil {
				return err
			}
		}
	}
	return emit(terminal)
}

// hasArguments reports whether serialized arguments are something other than
// empty or {}.
func hasArguments(arguments string) bool {
	compact := strings.Join(strings.Fields(arguments), "")
	return compact != "" && compact != "{}"
}

// restartsEarlierCall reports whether the history has this call with arguments,
// or under another tool name. Its arguments are never used.
func restartsEarlierCall(input map[string]any, id, name string) bool {
	messages, _ := input["messages"].([]any)
	for _, message := range messages {
		calls, _ := object(message)["toolCalls"].([]any)
		for _, call := range calls {
			if str(object(call)["id"]) != id {
				continue
			}
			function := object(object(call)["function"])
			if str(function["name"]) != name || hasArguments(str(function["arguments"])) {
				return true
			}
		}
	}
	return false
}
