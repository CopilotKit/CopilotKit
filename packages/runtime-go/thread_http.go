package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const httpRunRoot = "/api/v2/runtime/threads/"
const httpEventBudget = 8 << 20
const httpBodyBudget = 9 << 20

var errEventTooLarge = errors.New("agent event exceeds Intelligence's HTTP write limit")

// jsonWire keeps UTF-8 and HTML characters intact for the platform's byte accounting.
func jsonWire(value any) ([]byte, error) {
	var data bytes.Buffer
	encoder := json.NewEncoder(&data)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(data.Bytes(), []byte{'\n'}), nil
}

// directError exposes only the documented platform problem code to its consumer.
type directError struct {
	status int
	code   string
}

func (e *directError) Error() string { return "Intelligence HTTP thread request failed" }

func startWriteKey(thread, run string) string {
	sum := sha256.Sum256([]byte(thread + "\x00" + run))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// directRequest keeps private credentials in this server. Every retry uses the same immutable bytes and headers.
func (r *Runtime) directRequest(ctx context.Context, method, path string, body any, headers map[string]string, retry bool) (map[string]any, http.Header, error) {
	var payload []byte
	var err error
	if body != nil {
		payload, err = jsonWire(body)
		if err != nil {
			return nil, nil, err
		}
	}
	client := http.Client{Timeout: 30 * time.Second}
	if r.config.HTTPClient != nil {
		client = *r.config.HTTPClient
		if client.Timeout == 0 {
			client.Timeout = 30 * time.Second
		}
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	for attempt := 0; ; attempt++ {
		req, e := http.NewRequestWithContext(ctx, method, strings.TrimRight(r.config.APIURL, "/")+path, bytes.NewReader(payload))
		if e != nil {
			return nil, nil, e
		}
		req.Header.Set("Authorization", "Bearer "+r.config.APIKey)
		req.Header.Set("Content-Type", "application/json")
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		resp, e := client.Do(req)
		var failure error = e
		transient := true
		delay := (100 * time.Millisecond) << attempt
		if e == nil {
			success := resp.StatusCode >= 200 && resp.StatusCode < 300
			var value map[string]any
			var readErr error
			if success && strings.HasSuffix(path, "/replay-pages") {
				// A platform-authorized page can contain one whole state or message snapshot.
				// Decode that page directly; receipts and error bodies keep their normal bound.
				decoder := json.NewDecoder(resp.Body)
				readErr = decoder.Decode(&value)
			} else {
				raw, err := io.ReadAll(io.LimitReader(resp.Body, (16<<20)+1))
				readErr = err
				if len(raw) > 16<<20 {
					resp.Body.Close()
					return nil, nil, &directError{502, ""}
				}
				if err == nil {
					parse := json.Unmarshal(raw, &value)
					if success {
						readErr = parse
					}
				}
			}
			resp.Body.Close()
			if readErr != nil {
				failure = readErr
			} else if success {
				if value == nil {
					return nil, nil, &directError{502, ""}
				}
				return value, resp.Header, nil
			} else {
				code := str(value["code"])
				if code == "" {
					code = str(object(value["error"])["code"])
				}
				status := resp.StatusCode
				transient = status >= 500 || status == 429 || status == 408 || code == "IDEMPOTENCY_IN_PROGRESS" || code == "V2_WRITE_BUSY"
				if status == 404 && code != "THREAD_NOT_FOUND" && code != "AGENT_RUN_NOT_FOUND" && code != "RUN_NOT_FOUND" {
					status = 502
					transient = false
				}
				failure = &directError{status, code}
				if seconds, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && seconds > 0 {
					if seconds > 30 {
						return nil, nil, failure
					}
					delay = time.Duration(seconds) * time.Second
				}
			}
		}
		if !retry || !transient || attempt >= 3 || ctx.Err() != nil {
			return nil, nil, failure
		}
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-time.After(delay):
		}
	}
}

func httpThreadAck(thread string, run any) map[string]any {
	return map[string]any{"threadId": thread, "runId": run, "transport": "http", "runHistoryVersion": 1}
}

func httpFailure(w http.ResponseWriter, err error) {
	var d *directError
	if errors.As(err, &d) && d.code == "THREAD_NOT_FOUND" && d.status == 404 {
		w.Header().Set("Content-Type", "application/problem+json")
		w.Header().Set("Cache-Control", "private, no-store")
		w.WriteHeader(404)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": 404, "code": "THREAD_NOT_FOUND", "title": "Thread not found"})
		return
	}
	status := statusOf(err)
	if status < 400 || status > 599 {
		status = 502
	}
	bad(w, status, "Intelligence HTTP thread request failed")
}

func (r *Runtime) directConnect(w http.ResponseWriter, req *http.Request, user User, agent string, input map[string]any) {
	thread := str(input["threadId"])
	if !identifier(thread) {
		bad(w, 400, "Invalid threadId")
		return
	}
	scope := map[string]any{"endUserId": user.ID, "agentId": agent}
	replay, present := input["threadReplay"]
	if present {
		fields, ok := replay.(map[string]any)
		if !ok || (fields["streamMode"] != "connect" && fields["streamMode"] != "run") {
			bad(w, 400, "Invalid replay request")
			return
		}
		for _, key := range []string{"streamMode", "runId", "runHistory", "lastSeenEventId", "cursor", "limit"} {
			if val, ok := fields[key]; ok {
				scope[key] = val
			}
		}
	} else {
		scope["streamMode"] = "connect"
		scope["limit"] = 1
		scope["runHistory"] = map[string]any{"version": 1, "limit": 1}
	}
	page, e := r.readReplayPage(req.Context(), thread, scope)
	if e != nil {
		httpFailure(w, e)
		return
	}
	if present {
		reply(w, 200, page)
	} else {
		reply(w, 200, httpThreadAck(thread, page["activeRunId"]))
	}
}

// readReplayPage returns only the browser-facing fields of an authorized page.
func (r *Runtime) readReplayPage(ctx context.Context, thread string, params map[string]any) (map[string]any, error) {
	page, _, err := r.directRequest(ctx, "POST", httpRunRoot+url.PathEscape(thread)+"/replay-pages", params, nil, false)
	if err != nil {
		return nil, err
	}
	_, events := page["events"].([]any)
	_, lock := page["lockFree"].(bool)
	next, present := page["nextCursor"]
	if !events || !lock || !present || (next != nil && str(next) == "") {
		return nil, &directError{502, ""}
	}
	result := map[string]any{}
	for _, key := range []string{"events", "lockFree", "nextCursor", "latestEventId", "activeRunId", "historyWindow", "runHistory"} {
		if value, ok := page[key]; ok {
			result[key] = value
		}
	}
	return result, nil
}

func (r *Runtime) directStop(w http.ResponseWriter, req *http.Request, user User, agent, thread string, input map[string]any) {
	run := str(input["runId"])
	_, specified := input["runId"]
	if !identifier(thread) || (specified && !identifier(run)) {
		bad(w, 400, "Invalid stop request")
		return
	}
	for key := range input {
		if key != "runId" && key != "threadTransport" {
			bad(w, 400, "Invalid stop request")
			return
		}
	}
	if !specified {
		page, err := r.readReplayPage(req.Context(), thread, map[string]any{"streamMode": "connect", "limit": 1, "runHistory": map[string]any{"version": 1, "limit": 1}, "endUserId": user.ID, "agentId": agent})
		if err != nil {
			httpFailure(w, err)
			return
		}
		run = str(page["activeRunId"])
		if run == "" {
			reply(w, 200, map[string]any{"stopped": false})
			return
		}
	}
	v, _, e := r.directRequest(req.Context(), "PUT", httpRunPath(thread, run)+"/stop-request", map[string]any{"endUserId": user.ID, "agentId": agent}, nil, false)
	if e != nil {
		httpFailure(w, e)
		return
	}
	requested, ok := v["stopRequested"].(bool)
	if !ok {
		bad(w, 502, "Invalid stop response")
		return
	}
	reply(w, 200, map[string]any{"stopped": requested})
}

func httpRunPath(thread, run string) string {
	return httpRunRoot + url.PathEscape(thread) + "/agent-runs/" + url.PathEscape(run)
}

type directRun struct {
	runtime                           *Runtime
	thread, run, backend, user, agent string
	mu                                sync.Mutex
	proof, renewal                    string
	expires                           time.Time
	generation                        int
	terminal                          bool
}

func (r *Runtime) startDirect(ctx context.Context, thread, run, user, agent string, parent any) (*directRun, bool, error) {
	attempt := uuid()
	body := map[string]any{"runId": run, "endUserId": user, "agentId": agent, "supportsBackendThreadId": true}
	if parent != nil {
		body["parentRunId"] = parent
	}
	value, header, e := r.directRequest(ctx, "POST", httpRunRoot+url.PathEscape(thread)+"/agent-runs", body, map[string]string{"Idempotency-Key": startWriteKey(thread, run), "X-CPKI-Run-Attempt": attempt}, true)
	if e != nil {
		return nil, false, e
	}
	canonical := object(value["run"])
	if str(canonical["runId"]) != run || str(canonical["threadId"]) != thread {
		return nil, false, &directError{502, ""}
	}
	receiptAttempt := header.Get("X-CPKI-Run-Attempt")
	if receiptAttempt == "" {
		return nil, false, &directError{502, ""}
	}
	d := &directRun{runtime: r, thread: thread, run: run, agent: agent, user: user, backend: str(value["backendThreadId"])}
	if d.backend == "" {
		d.backend = str(canonical["backendThreadId"])
	}
	if receiptAttempt != attempt {
		if header.Get("Idempotency-Replayed") != "true" {
			return nil, false, &directError{502, ""}
		}
		return d, true, nil
	}
	return d, false, d.setLease(object(value["runnerWrite"]))
}

func (d *directRun) setLease(v map[string]any) error {
	proof, secret := str(v["proof"]), str(v["renewalSecret"])
	p, err := base64.RawURLEncoding.DecodeString(proof)
	s, e := base64.RawURLEncoding.DecodeString(secret)
	expires, te := time.Parse(time.RFC3339Nano, str(v["proofExpiresAt"]))
	lease, le := time.Parse(time.RFC3339Nano, str(v["leaseExpiresAt"]))
	gen, ok := v["leaseGeneration"].(float64)
	if err != nil || e != nil || len(p) != 32 || len(s) != 32 || te != nil || le != nil || !lease.After(time.Now()) || !ok || gen != float64(int(gen)) || int(gen) <= d.generation {
		return &directError{502, ""}
	}
	d.proof, d.renewal, d.expires, d.generation = proof, secret, expires, int(gen)
	return nil
}

// rotateLocked serializes proof rotation with appends so an acknowledged generation is never used twice.
func (d *directRun) rotateLocked(ctx context.Context) error {
	if time.Until(d.expires) > 10*time.Second {
		return nil
	}
	v, _, e := d.runtime.directRequest(ctx, "POST", httpRunPath(d.thread, d.run)+"/runner-write-renewals", map[string]any{"renewalSecret": d.renewal}, map[string]string{"Idempotency-Key": uuid()}, true)
	if e != nil {
		return e
	}
	return d.setLease(v)
}

func (d *directRun) maintain(ctx context.Context, stop func()) error {
	d.mu.Lock()
	if d.terminal {
		d.mu.Unlock()
		return nil
	}
	e := d.rotateLocked(ctx)
	d.mu.Unlock()
	if e != nil {
		return e
	}
	q := url.Values{"endUserId": {d.user}, "agentId": {d.agent}}
	v, _, e := d.runtime.directRequest(ctx, "GET", httpRunPath(d.thread, d.run)+"/stop-request?"+q.Encode(), nil, nil, true)
	if e != nil {
		return e
	}
	requested, ok := v["stopRequested"].(bool)
	if !ok {
		return &directError{502, ""}
	}
	if requested {
		stop()
	}
	return nil
}

func (d *directRun) append(ctx context.Context, raw []any) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	batch := make([]writeFrame, 0, len(raw))
	bytes := 0
	for _, value := range raw {
		event := object(value)
		encoded, err := jsonWire(event)
		if err != nil {
			return err
		}
		if len(batch) > 0 && bytes+len(encoded) > httpEventBudget {
			if err := d.appendFrames(ctx, batch); err != nil {
				return err
			}
			batch = batch[:0]
			bytes = 0
		}
		meta := object(event["metadata"])
		batch = append(batch, writeFrame{EventID: str(meta["cpki_event_id"]), Raw: encoded, sequence: meta["cpki_event_seq"].(int), kind: str(event["type"])})
		bytes += len(encoded)
	}
	return d.appendFrames(ctx, batch)
}

type writeFrame struct {
	EventID  string          `json:"eventId"`
	Raw      json.RawMessage `json:"raw"`
	sequence int
	kind     string
}

// appendFrames retries identical bytes after ambiguity and subdivides only a definite size rejection.
func (d *directRun) appendFrames(ctx context.Context, frames []writeFrame) error {
	if err := d.rotateLocked(ctx); err != nil {
		return err
	}
	v, _, err := d.runtime.directRequest(ctx, "POST", httpRunPath(d.thread, d.run)+"/events", map[string]any{"events": frames}, map[string]string{"X-CPKI-Runner-Write-Proof": d.proof, "Idempotency-Key": uuid()}, true)
	if err != nil {
		var problem *directError
		if !errors.As(err, &problem) || problem.status != 413 {
			return err
		}
		if len(frames) > 1 {
			middle := len(frames) / 2
			if err := d.appendFrames(ctx, frames[:middle]); err != nil {
				return err
			}
			return d.appendFrames(ctx, frames[middle:])
		}
		seq := frames[0].sequence
		terminal := Event{"type": "RUN_ERROR", "code": "RUN_EVENT_TOO_LARGE", "message": errEventTooLarge.Error(), "threadId": d.thread, "runId": d.run}
		id := uuid()
		terminal["metadata"] = map[string]any{"cpki_event_id": id, "cpki_event_seq": seq}
		payload, err := jsonWire(terminal)
		if err != nil {
			return err
		}
		replacement := writeFrame{EventID: id, Raw: payload, sequence: seq, kind: "RUN_ERROR"}
		// If the service also rejects the small error, return to the operator instead of trying forever.
		if len(frames[0].Raw) <= len(payload) {
			return problem
		}
		if err := d.appendFrames(ctx, []writeFrame{replacement}); err != nil {
			return err
		}
		return errEventTooLarge
	}
	first, last := frames[0], frames[len(frames)-1]
	status := "running"
	switch last.kind {
	case "RUN_FINISHED":
		status = "succeeded"
	case "RUN_ERROR":
		status = "failed"
	}
	if v["runId"] != d.run || v["firstEventSeq"] != float64(first.sequence) || v["lastEventSeq"] != float64(last.sequence) || v["status"] != status {
		return &directError{502, ""}
	}
	d.terminal = status != "running"
	return nil
}

// abandon closes an admitted run that failed before any agent event was produced.
func (d *directRun) abandon() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw := []any{}
	for i, kind := range []string{"RUN_STARTED", "RUN_ERROR"} {
		m := map[string]any{"type": kind, "threadId": d.thread, "runId": d.run, "metadata": map[string]any{"cpki_event_id": uuid(), "cpki_event_seq": i + 1}}
		if i == 1 {
			m["message"] = "Run could not start"
		}
		raw = append(raw, m)
	}
	if err := d.append(ctx, raw); err != nil {
		d.runtime.reportError(RuntimeError{Operation: "run.cleanup", ThreadID: d.thread, RunID: d.run, Err: err})
	}
}
