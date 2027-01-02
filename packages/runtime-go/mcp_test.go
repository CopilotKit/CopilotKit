package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestMCPSessionCarriesServerAuthenticationAndNegotiatedSession(t *testing.T) {
	methods := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer server-secret" {
			t.Error("missing server credential")
		}
		if r.Method == "DELETE" {
			methods = append(methods, "DELETE")
			if r.Header.Get("Mcp-Session-Id") != "session" {
				t.Error("close missing session")
			}
			w.WriteHeader(204)
			return
		}
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		method := str(body["method"])
		methods = append(methods, method)
		if method == "initialize" {
			w.Header().Set("Mcp-Session-Id", "session")
			json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": body["id"], "result": map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}, "serverInfo": map[string]any{"name": "test", "version": "1"}}})
			return
		}
		if r.Header.Get("Mcp-Session-Id") != "session" {
			t.Error("missing negotiated session")
		}
		if method == "notifications/initialized" {
			w.WriteHeader(202)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": body["id"], "result": map[string]any{"contents": []any{}}})
	}))
	defer server.Close()
	result, err := mcpRequest(context.Background(), MCPServer{Type: "http", URL: server.URL, Headers: map[string]string{"Authorization": "Bearer server-secret"}}, "resources/read", map[string]any{"uri": "ui://app"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := object(result)["contents"]; !ok {
		t.Fatal(result)
	}
	if len(methods) != 4 || methods[len(methods)-1] != "DELETE" {
		t.Fatal(methods)
	}
}

// A 2xx response can carry a session ID even if initialization fails.
func TestMCPInitializeFailureReleasesAllocatedSession(t *testing.T) {
	for _, tc := range []struct {
		name, session, body, wantError string
	}{
		{"truncated", "allocated", `{"jsonrpc":"2.0","id":1,`, "invalid MCP JSON response"},
		{"unsupported", "allocated", `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"unknown"}}`, "unsupported MCP protocol version"},
		{"no session", "", `{`, "invalid MCP JSON response"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var deletes atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodDelete {
					deletes.Add(1)
					if r.Header.Get("Mcp-Session-Id") != tc.session {
						t.Error("wrong session ID on DELETE")
					}
					// A rejected cleanup must not mask the initialization error.
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				if tc.session != "" {
					w.Header().Set("Mcp-Session-Id", tc.session)
				}
				w.Write([]byte(tc.body))
			}))
			defer server.Close()

			_, err := newMCPSession(t.Context(), MCPServer{Type: "http", URL: server.URL})
			if err == nil || err.Error() != tc.wantError {
				t.Fatalf("got %v, want %q", err, tc.wantError)
			}
			var want int32
			if tc.session != "" {
				want = 1
			}
			if got := deletes.Load(); got != want {
				t.Fatalf("got %d DELETE requests, want %d", got, want)
			}
		})
	}
}

func TestMCPProxyRejectsUnconfiguredServerBeforeNetworkOrAgent(t *testing.T) {
	called := false
	agent := &uiAgent{next: agentFunc(func(context.Context, map[string]any, func(Event) error) error { called = true; return nil })}
	events := []Event{}
	err := agent.Run(context.Background(), map[string]any{"forwardedProps": map[string]any{"__proxiedMCPRequest": map[string]any{"serverId": "unknown", "method": "resources/read"}}}, func(e Event) error { events = append(events, e); return nil })
	if err != nil {
		t.Fatal(err)
	}
	if called || len(events) != 2 || object(events[1]["result"])["error"] == nil {
		t.Fatalf("called=%v events=%v", called, events)
	}
}
