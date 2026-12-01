package intelligence_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/CopilotKit/CopilotKit/packages/runtime-go/intelligence"
)

func TestThreadRunHistoryReturnsOnlyACompleteAGUIResponse(t *testing.T) {
	for _, tc := range []struct {
		name  string
		body  string
		valid bool
	}{
		{"extension metadata", `{"metadata":{"array":[true,{"nested":null}]},"messages":[{"id":"one"}],"format":"agui"}`, true},
		{"empty", `{"messages":[],"format":"agui"}`, true},
		{"old server", `{"messages":[{"id":"one"}]}`, false},
		{"wrong format", `{"format":"text","messages":[]}`, false},
		{"non-string format", `{"format": ["agui"],"messages":[]}`, false},
		{"null messages", `{"format":"agui","messages":null}`, false},
		{"missing messages", `{"format":"agui"}`, false},
		{"partial body", `{"format":"agui","messages":[{"id":"one"},`, false},
		{"trailing data", `{"format":"agui","messages":[]} {}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, tc.body) }))
			defer server.Close()
			client, err := intelligence.New(intelligence.Config{APIKey: "secret", APIURL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			messages, err := client.GetThreadRunHistory(context.Background(), "thread", "user")
			if !tc.valid {
				var sdkErr *intelligence.Error
				if !errors.As(err, &sdkErr) || sdkErr.Status != 502 || messages != nil {
					t.Fatalf("malformed response returned %d messages, error %v", len(messages), err)
				}
				return
			}
			if err != nil || messages == nil {
				t.Fatalf("valid response: %v, %v", messages, err)
			}
			if tc.name == "extension metadata" && !reflect.DeepEqual(messages, []any{map[string]any{"id": "one"}}) {
				t.Fatalf("unexpected messages: %v", messages)
			}
		})
	}
}

func TestCancelWhileReadingThreadRunHistory(t *testing.T) {
	started, closed := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"format":"agui","messages":[{"id":"one"},{"id":"two","content":"`)
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		close(closed)
	}))
	defer server.Close()
	client, err := intelligence.New(intelligence.Config{APIKey: "secret", APIURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		messages, err := client.GetThreadRunHistory(ctx, "thread", "user")
		if messages != nil {
			t.Errorf("canceled response returned %d partial messages", len(messages))
		}
		result <- err
	}()
	select {
	case <-started:
		cancel()
	case <-time.After(5 * time.Second):
		t.Fatal("server never began the response")
	}
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancellation lost: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("history reader did not return")
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("server did not observe response cancellation")
	}
}

func TestGenericRequestRetainsSizeLimitForHistoryURL(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, `{"format":"agui","messages":[{"id":"one","content":"`)
		io.WriteString(w, strings.Repeat("x", 16<<20))
		io.WriteString(w, `"}]}`)
	}))
	defer server.Close()
	client, err := intelligence.New(intelligence.Config{APIKey: "secret", APIURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	body, err := client.Request(context.Background(), "GET", "/api/threads/thread/messages?userId=user&format=agui", nil, nil)
	var sdkErr *intelligence.Error
	if !errors.As(err, &sdkErr) || sdkErr.Status != 502 || body != nil {
		t.Fatalf("generic Request returned %d bytes, error %v", len(body), err)
	}
}
