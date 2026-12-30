package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

// Runs one scripted agent turn against a local MCP server that counts the
// tool executions it receives.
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
			executed := 0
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
					executed++
					result = map[string]any{"content": []any{map[string]any{"type": "text", "text": "done"}}}
				default:
					w.WriteHeader(http.StatusAccepted)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": request["id"], "result": result})
			}))
			defer server.Close()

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
			if executed != test.executed || !slices.Equal(types, expected) {
				t.Fatalf("executed %d, expected %d; events %v, expected %v", executed, test.executed, types, expected)
			}
		})
	}
}
