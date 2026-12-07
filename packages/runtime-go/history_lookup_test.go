package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const historyLookupRunBody = `{"threadId":"thread","runId":"run","messages":[{"id":"msg-existing","role":"user","content":"First turn"},{"id":"msg-new","role":"user","content":"Second turn"}]}`

func TestHistoryLookupRequestsOnlyMessageIDs(t *testing.T) {
	for name, history := range map[string][]any{
		"ids only": {map[string]any{"id": "msg-existing"}},
		"full transcript from a server that ignores fields": {
			map[string]any{"id": "msg-existing", "role": "user", "content": "First turn"},
			map[string]any{"id": "msg-reply", "role": "assistant", "content": "Reply"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			queries := make(chan url.Values, 1)
			started := make(chan Event, 1)
			socket := socketFixture(t, func(conn *websocket.Conn, frame []any) {
				if frame[3] == "event" && str(object(frame[4])["type"]) == "RUN_STARTED" {
					started <- Event(object(frame[4]))
				}
				acknowledge(conn, frame)
			})
			platform := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if strings.HasSuffix(req.URL.Path, "/messages") {
					queries <- req.URL.Query()
					json.NewEncoder(w).Encode(map[string]any{"messages": history})
					return
				}
				json.NewEncoder(w).Encode(map[string]any{"threadId": "thread", "runId": "run", "joinToken": "token"})
			}))
			t.Cleanup(platform.Close)
			rt, err := New(Config{APIKey: "secret", APIURL: platform.URL, RunnerURL: socket, TelemetryDisabled: true, IdentifyUser: func(*http.Request) (User, error) { return User{ID: "user", Name: "User"}, nil }, Agents: map[string]Agent{"default": lifecycleAgent(func(_ context.Context, _ map[string]any, emit func(Event) error) error {
				if err := emit(Event{"type": "RUN_STARTED"}); err != nil {
					return err
				}
				return emit(Event{"type": "RUN_FINISHED"})
			})}})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { rt.Close() })

			recorder := httptest.NewRecorder()
			rt.ServeHTTP(recorder, httptest.NewRequest("POST", "/copilotkit/agent/default/run", strings.NewReader(historyLookupRunBody)))
			if recorder.Code != 200 {
				t.Fatalf("expected 200, got %d: %s", recorder.Code, recorder.Body.String())
			}

			select {
			case query := <-queries:
				if query.Get("fields") != "id" || query.Get("userId") != "user" {
					t.Fatalf("unexpected history query: %v", query)
				}
			case <-time.After(time.Second):
				t.Fatal("history was not requested")
			}
			select {
			case event := <-started:
				messages, _ := object(event["input"])["messages"].([]any)
				if len(messages) != 1 || str(object(messages[0])["id"]) != "msg-new" {
					t.Fatalf("expected only the unseen input message, got %v", messages)
				}
			case <-time.After(time.Second):
				t.Fatal("run did not start")
			}
		})
	}
}

func TestHistoryLookupFailureReturns502AndReleasesLock(t *testing.T) {
	released := make(chan struct{}, 1)
	platform := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/messages") {
			w.WriteHeader(500)
			return
		}
		if req.Method == "DELETE" && strings.HasSuffix(req.URL.Path, "/lock") {
			released <- struct{}{}
			w.WriteHeader(204)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"threadId": "thread", "runId": "run", "joinToken": "token"})
	}))
	t.Cleanup(platform.Close)
	rt, err := New(Config{APIKey: "secret", APIURL: platform.URL, TelemetryDisabled: true, IdentifyUser: func(*http.Request) (User, error) { return User{ID: "user", Name: "User"}, nil }, Agents: map[string]Agent{"default": lifecycleAgent(func(context.Context, map[string]any, func(Event) error) error {
		t.Error("agent started after failed history lookup")
		return nil
	})}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { rt.Close() })

	recorder := httptest.NewRecorder()
	rt.ServeHTTP(recorder, httptest.NewRequest("POST", "/copilotkit/agent/default/run", strings.NewReader(historyLookupRunBody)))
	if recorder.Code != 502 || !strings.Contains(recorder.Body.String(), "Thread history lookup failed") {
		t.Fatalf("expected 502 history failure, got %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case <-released:
	case <-time.After(time.Second):
		t.Fatal("thread lock was not released")
	}
}

func TestPagedRunRestoresLargeHistoryInOneAuthorizedRead(t *testing.T) {
	for _, test := range []struct {
		name  string
		sizes []int
	}{
		{"large transcript", []int{6 << 20, 6 << 20, 6 << 20}},
		{"one large message", []int{(16 << 20) + 1}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var reads atomic.Int32
			platform := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.URL.Path != "/api/threads/thread/messages" {
					io.WriteString(w, `{"threadId":"thread","runId":"run","joinToken":"token"}`)
					return
				}
				reads.Add(1)
				if req.Method != "GET" || req.Header.Get("Authorization") != "Bearer secret" || req.URL.Query().Get("userId") != "user & owner" || req.URL.Query().Get("format") != "agui" {
					t.Errorf("unexpected history request: %s %s", req.Method, req.URL)
				}
				io.WriteString(w, `{"messages":[`)
				for i, size := range test.sizes {
					value := strings.Repeat("x", size)
					fmt.Fprintf(w, `{"id":"old-%d","role":"assistant","content":"%s","extension":{"index":%d}},`, i, value, i)
				}
				io.WriteString(w, `{"id":"msg-existing","role":"user","content":"stored"}],"format":"agui"}`)
			}))
			t.Cleanup(platform.Close)
			published := make(chan []any, 1)
			socket := socketFixture(t, func(conn *websocket.Conn, frame []any) {
				if frame[3] == "event" && str(object(frame[4])["type"]) == "RUN_STARTED" {
					published <- object(object(frame[4])["input"])["messages"].([]any)
				}
				acknowledge(conn, frame)
			})
			agent := lifecycleAgent(func(_ context.Context, input map[string]any, emit func(Event) error) error {
				messages := input["messages"].([]any)
				if len(messages) != len(test.sizes)+2 {
					t.Errorf("got %d model messages, want %d", len(messages), len(test.sizes)+2)
				} else {
					for i, size := range test.sizes {
						m := object(messages[i])
						if m["id"] != fmt.Sprintf("old-%d", i) || len(str(m["content"])) != size || object(m["extension"])["index"] != float64(i) {
							t.Errorf("agent received incomplete message %d", i)
						}
					}
					if object(messages[len(messages)-2])["content"] != "edited" || object(messages[len(messages)-1])["id"] != "msg-new" {
						t.Error("agent lost the submitted tail")
					}
				}
				if err := emit(Event{"type": "RUN_STARTED"}); err != nil {
					return err
				}
				return emit(Event{"type": "RUN_FINISHED"})
			})
			rt, err := New(Config{APIKey: "secret", APIURL: platform.URL, RunnerURL: socket, TelemetryDisabled: true, IdentifyUser: func(*http.Request) (User, error) { return User{ID: "user & owner", Name: "Owner"}, nil }, Agents: map[string]Agent{"default": agent}})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { rt.Close() })
			recorder := httptest.NewRecorder()
			const body = `{"threadId":"thread","runId":"run","messages":[{"id":"msg-existing","role":"user","content":"edited"},{"id":"msg-new","role":"user","content":"new"}],"forwardedProps":{"__copilotkitRunHistory":{"version":1,"fromMessageId":"msg-existing"}}}`
			rt.ServeHTTP(recorder, httptest.NewRequest("POST", "/copilotkit/agent/default/run", strings.NewReader(body)))
			if recorder.Code != http.StatusOK {
				t.Fatalf("run returned %d: %s", recorder.Code, recorder.Body.String())
			}
			select {
			case fresh := <-published:
				if len(fresh) != 1 || object(fresh[0])["id"] != "msg-new" {
					t.Fatalf("RUN_STARTED published %d messages instead of the new message", len(fresh))
				}
			case <-time.After(5 * time.Second):
				t.Fatal("agent did not publish RUN_STARTED")
			}
			if got := reads.Load(); got != 1 {
				t.Errorf("platform rebuilt the transcript %d times, want 1", got)
			}
		})
	}
}
