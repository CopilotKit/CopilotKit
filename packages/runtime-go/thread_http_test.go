package runtime

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// An authorized replay page can contain one compact snapshot larger than the general API limit.
func TestHTTPThreadsForwardLargeAuthorizedPage(t *testing.T) {
	content := strings.Repeat("x", 17<<20)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v2/runtime/threads/t/replay-pages" || r.Header.Get("Authorization") != "Bearer key" {
			t.Error("unexpected platform call")
		}
		json.NewEncoder(w).Encode(map[string]any{"events": []any{map[string]any{"type": "STATE_SNAPSHOT", "snapshot": content}}, "lockFree": true, "nextCursor": nil})
	}))
	defer api.Close()
	runtime, err := New(Config{APIKey: "key", APIURL: api.URL + "/", ThreadTransport: "http", TelemetryDisabled: true, IdentifyUser: func(*http.Request) (User, error) { return User{ID: "u", Name: "U"}, nil }, Agents: map[string]Agent{"default": &HTTPAgent{URL: api.URL}}})
	if err != nil {
		t.Fatal(err)
	}
	defer runtime.Close()
	res := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/copilotkit/agent/default/connect", strings.NewReader(`{"threadId":"t","threadTransport":"http","threadReplay":{"streamMode":"connect"}}`))
	runtime.ServeHTTP(res, req)
	if res.Code != 200 {
		t.Fatalf("HTTP %d: %s", res.Code, res.Body.String())
	}
	var page struct{ Events []struct{ Snapshot string } }
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil || len(page.Events) != 1 || page.Events[0].Snapshot != content {
		t.Fatal("large snapshot changed in transit")
	}
}
