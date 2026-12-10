package runtime

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAllowedOriginReceivesCredentialsHeader(t *testing.T) {
	platform := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer platform.Close()
	rt, err := New(Config{APIKey: "secret", APIURL: platform.URL, TelemetryDisabled: true, AllowedOrigins: []string{"https://app.example.com"}, IdentifyUser: func(*http.Request) (User, error) { return User{ID: "u", Name: "U"}, nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close()

	// A browser sending credentials="include" needs Access-Control-Allow-Credentials on both the
	// preflight and the actual response; without it the fetch is blocked after the preflight passes.
	for _, method := range []string{"OPTIONS", "GET"} {
		response := httptest.NewRecorder()
		req := httptest.NewRequest(method, "/copilotkit/info", nil)
		req.Header.Set("Origin", "https://app.example.com")
		rt.ServeHTTP(response, req)
		if got := response.Header().Get("Access-Control-Allow-Origin"); got != "https://app.example.com" {
			t.Errorf("%s allowed origin: Access-Control-Allow-Origin=%q", method, got)
		}
		if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "true" {
			t.Errorf("%s allowed origin: Access-Control-Allow-Credentials=%q", method, got)
		}
	}

	response := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/copilotkit/info", nil)
	req.Header.Set("Origin", "https://evil.example.com")
	rt.ServeHTTP(response, req)
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("unlisted origin: Access-Control-Allow-Origin=%q", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "" {
		t.Errorf("unlisted origin: Access-Control-Allow-Credentials=%q", got)
	}
}
