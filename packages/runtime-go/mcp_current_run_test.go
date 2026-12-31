package runtime

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
)

// countingMCPServer records the arguments of each tool execution it receives.
func countingMCPServer(t *testing.T) (*httptest.Server, *[]string) {
	executed := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		_ = json.NewDecoder(r.Body).Decode(&request)
		var result map[string]any
		switch request["method"] {
		case "initialize":
			result = map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}}
		case "tools/list":
			result = map[string]any{"tools": []any{map[string]any{
				"name": "create_view", "inputSchema": map[string]any{"type": "object"},
				"_meta": map[string]any{"ui": map[string]any{"resourceUri": "ui://diagram"}},
			}}}
		case "tools/call":
			raw, _ := json.Marshal(object(request["params"])["arguments"])
			executed = append(executed, string(raw))
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": "done"}}}
		default:
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": request["id"], "result": result})
	}))
	t.Cleanup(server.Close)
	return server, &executed
}

// Runs one scripted agent turn for each way a run can end.
func TestMCPCallsRunOnlyAfterASuccessfulRun(t *testing.T) {
	finished := func(outcome string) Event {
		return Event{"type": "RUN_FINISHED", "outcome": map[string]any{"type": outcome}}
	}
	failed := Event{"type": "RUN_ERROR", "message": "failed"}
	executedTypes := []string{"TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT"}

	for name, test := range map[string]struct {
		ending   []Event
		executed int
	}{
		"omitted outcome":     {[]Event{{"type": "RUN_FINISHED"}}, 1},
		"success":             {[]Event{finished("success")}, 1},
		"interrupted":         {[]Event{finished("interrupt")}, 0},
		"cancelled":           {[]Event{finished("cancelled")}, 0},
		"error then finished": {[]Event{failed, {"type": "RUN_FINISHED"}}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			server, executed := countingMCPServer(t)

			script := append([]Event{
				{"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "create_view"},
				{"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": "{}"},
				{"type": "TOOL_CALL_END", "toolCallId": "c1"},
			}, test.ending...)
			agent := &uiAgent{
				mcp: []MCPServer{{Type: "http", URL: server.URL}},
				next: agentFunc(func(_ context.Context, _ map[string]any, emit func(Event) error) error {
					for _, event := range script {
						if err := emit(event); err != nil {
							return err
						}
					}
					return nil
				}),
			}
			types := []string{}
			err := agent.Run(context.Background(), map[string]any{"tools": []any{}, "messages": []any{}}, func(event Event) error {
				types = append(types, str(event["type"]))
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}

			expected := []string{}
			for _, event := range script {
				expected = append(expected, str(event["type"]))
			}
			if test.executed > 0 {
				expected = slices.Insert(expected, len(expected)-1, executedTypes...)
			}
			if len(*executed) != test.executed || !slices.Equal(types, expected) {
				t.Fatalf("executed %d, expected %d; events %v, expected %v", len(*executed), test.executed, types, expected)
			}
		})
	}
}

func TestMCPArgumentsNeverComeFromTheHistory(t *testing.T) {
	history := func(name, arguments string) []any {
		return []any{map[string]any{"id": "m1", "role": "assistant", "toolCalls": []any{map[string]any{
			"id": "c1", "type": "function", "function": map[string]any{"name": name, "arguments": arguments},
		}}}}
	}
	earlier := `{"from":"history"}`
	answered := func(id string) []any {
		return append(history("create_view", earlier), map[string]any{
			"id": "m2", "role": "tool", "toolCallId": id, "content": "done",
		})
	}

	for name, test := range map[string]struct {
		delta    string
		messages []any
		executed []string
		warnings int
	}{
		"already answered in history":    {earlier, answered("c1"), nil, 0},
		"another call was answered":      {earlier, answered("other"), []string{earlier}, 0},
		"earlier call with arguments":    {"", history("create_view", earlier), nil, 1},
		"earlier call of another tool":   {"", history("other_tool", "{}"), nil, 1},
		"streamed arguments":             {`{"from":"stream"}`, history("create_view", earlier), []string{`{"from":"stream"}`}, 0},
		"new call without arguments":     {"", nil, []string{"{}"}, 0},
		"earlier call without arguments": {"", history("create_view", "{}"), []string{"{}"}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			server, executed := countingMCPServer(t)
			var logged strings.Builder
			log.SetOutput(&logged)
			defer log.SetOutput(os.Stderr)

			script := []Event{{"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "create_view"}}
			if test.delta != "" {
				script = append(script, Event{"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": test.delta})
			}
			script = append(script, Event{"type": "TOOL_CALL_END", "toolCallId": "c1"}, Event{"type": "RUN_FINISHED"})
			agent := &uiAgent{
				mcp: []MCPServer{{Type: "http", URL: server.URL}},
				next: agentFunc(func(_ context.Context, _ map[string]any, emit func(Event) error) error {
					for _, event := range script {
						if err := emit(event); err != nil {
							return err
						}
					}
					return nil
				}),
			}
			err := agent.Run(context.Background(), map[string]any{"tools": []any{}, "messages": test.messages}, func(Event) error { return nil })
			if err != nil {
				t.Fatal(err)
			}

			warnings := strings.Count(logged.String(), "\n")
			if !slices.Equal(*executed, test.executed) || warnings != test.warnings || strings.Contains(logged.String(), "history") {
				t.Fatalf("executed %v, expected %v; warnings %d, expected %d", *executed, test.executed, warnings, test.warnings)
			}
		})
	}
}

// Runs one scripted agent turn that starts the same call id more than once.
func TestMCPCallStartedAgain(t *testing.T) {
	call := func(name, arguments string) []Event {
		events := []Event{{"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": name}}
		if arguments != "" {
			events = append(events, Event{"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": arguments})
		}
		return append(events, Event{"type": "TOOL_CALL_END", "toolCallId": "c1"})
	}
	first, later := `{"from":"first"}`, `{"from":"later"}`
	result := []Event{{"type": "TOOL_CALL_RESULT", "toolCallId": "c1", "messageId": "m1", "content": "done by the agent"}}

	for name, test := range map[string]struct {
		script   [][]Event
		executed []string
		warnings int
	}{
		"without arguments":                  {[][]Event{call("create_view", first), call("create_view", "")}, nil, 1},
		"twice without arguments":            {[][]Event{call("create_view", first), call("create_view", ""), call("create_view", "")}, nil, 1},
		"with new arguments":                 {[][]Event{call("create_view", first), call("create_view", later)}, []string{later}, 0},
		"after a call of another tool":       {[][]Event{call("other_tool", ""), call("create_view", "")}, nil, 1},
		"as a call of another tool":          {[][]Event{call("create_view", first), call("other_tool", "")}, nil, 0},
		"after the agent answered it itself": {[][]Event{call("create_view", first), result, call("create_view", later)}, nil, 0},
	} {
		t.Run(name, func(t *testing.T) {
			server, executed := countingMCPServer(t)
			var logged strings.Builder
			log.SetOutput(&logged)
			defer log.SetOutput(os.Stderr)

			agent := &uiAgent{
				mcp: []MCPServer{{Type: "http", URL: server.URL}},
				next: agentFunc(func(_ context.Context, _ map[string]any, emit func(Event) error) error {
					for _, event := range append(slices.Concat(test.script...), Event{"type": "RUN_FINISHED"}) {
						if err := emit(event); err != nil {
							return err
						}
					}
					return nil
				}),
			}
			err := agent.Run(context.Background(), map[string]any{"tools": []any{}, "messages": []any{}}, func(Event) error { return nil })
			if err != nil {
				t.Fatal(err)
			}

			warnings := strings.Count(logged.String(), "\n")
			if !slices.Equal(*executed, test.executed) || warnings != test.warnings {
				t.Fatalf("executed %v, expected %v; warnings %d, expected %d", *executed, test.executed, warnings, test.warnings)
			}
		})
	}
}
