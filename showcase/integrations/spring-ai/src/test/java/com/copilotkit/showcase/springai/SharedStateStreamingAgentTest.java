package com.copilotkit.showcase.springai;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.EventType;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.event.StateDeltaEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.agui.community.core.message.UserMessage;
import com.copilotkit.showcase.springai.agui.AgentSubscriber;
import com.copilotkit.showcase.springai.agui.AgentSubscriberParams;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Drives the shared-state streaming agent against a stub OpenAI server that
 * streams write_document argument fragments.
 */
class SharedStateStreamingAgentTest {

    private static final ObjectMapper JSON = new ObjectMapper();

    private HttpServer server;
    private volatile List<String> fragments = List.of();
    private volatile boolean failAfterFragments;
    private volatile long pauseAfterFirstFragmentMillis;
    private volatile int pauseAfterFragmentIndex = 1;
    /** Counted down when a stub response handler has finished (or failed) writing. */
    private final java.util.concurrent.Semaphore stubFinished = new java.util.concurrent.Semaphore(0);
    private ConfigurableApplicationContext context;

    @BeforeEach
    void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
          try {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            try (OutputStream out = exchange.getResponseBody()) {
                send(out, toolCallChunk("call_1", "write_document", ""));
                for (int i = 0; i < fragments.size(); i++) {
                    send(out, toolCallChunk(null, null, fragments.get(i)));
                    if (i == pauseAfterFragmentIndex && pauseAfterFirstFragmentMillis > 0) {
                        try {
                            Thread.sleep(pauseAfterFirstFragmentMillis);
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }
                if (failAfterFragments) {
                    out.write("data: {not json\n\n".getBytes(StandardCharsets.UTF_8));
                    out.flush();
                    return;
                }
                send(out, Map.of("id", "c1", "object", "chat.completion.chunk", "created", 1,
                        "model", "stub", "choices", List.of(Map.of("index", 0, "delta", Map.of(),
                                "finish_reason", "tool_calls"))));
                out.write("data: [DONE]\n\n".getBytes(StandardCharsets.UTF_8));
            }
          } finally {
            stubFinished.release();
          }
        });
        server.start();
        context = new SpringApplicationBuilder(Application.class)
                .web(WebApplicationType.NONE)
                .run("--spring.ai.openai.base-url=http://127.0.0.1:" + server.getAddress().getPort(),
                        "--spring.ai.openai.api-key=test-key-not-used",
                        "--spring.ai.openai.chat.max-retries=0");
    }

    @AfterEach
    void stop() {
        context.close();
        server.stop(0);
    }

    private static Map<String, Object> toolCallChunk(String id, String name, String args) {
        Map<String, Object> function = new LinkedHashMap<>();
        if (name != null) {
            function.put("name", name);
        }
        function.put("arguments", args);
        Map<String, Object> call = new LinkedHashMap<>();
        call.put("index", 0);
        if (id != null) {
            call.put("id", id);
            call.put("type", "function");
        }
        call.put("function", function);
        Map<String, Object> delta = new LinkedHashMap<>();
        delta.put("role", "assistant");
        delta.put("tool_calls", List.of(call));
        Map<String, Object> choice = new LinkedHashMap<>();
        choice.put("index", 0);
        choice.put("delta", delta);
        choice.put("finish_reason", null);
        return Map.of("id", "c1", "object", "chat.completion.chunk", "created", 1,
                "model", "stub", "choices", List.of(choice));
    }

    private static void send(OutputStream out, Object chunk) throws java.io.IOException {
        out.write(("data: " + JSON.writeValueAsString(chunk) + "\n\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    /**
     * The internal live-preview option for the agent under test. The draft-path
     * tests keep it on; the production default (off) is covered by the
     * defaultPath* tests, which set it to false.
     */
    private boolean livePreviews = true;

    private List<Event> run(Map<String, Object> priorState) throws Exception {
        return run(priorState, java.time.Duration.ofSeconds(120));
    }

    private List<Event> run(Map<String, Object> priorState, java.time.Duration timeout) throws Exception {
        return run(priorState, timeout, agent -> { });
    }

    private List<Event> run(Map<String, Object> priorState, java.time.Duration timeout,
            java.util.function.Consumer<SharedStateStreamingController.SharedStateStreamingAgent> configure)
            throws Exception {
        List<Event> events = new CopyOnWriteArrayList<>();
        CountDownLatch done = new CountDownLatch(1);
        AgentSubscriber subscriber = new AgentSubscriber() {
            @Override
            public void onEvent(Event event) {
                events.add(event);
            }

            @Override
            public void onRunFinalized(AgentSubscriberParams params) {
                done.countDown();
            }

            @Override
            public void onRunFailed(AgentSubscriberParams params, Throwable throwable) {
                done.countDown();
            }
        };
        var agent = new SharedStateStreamingController.SharedStateStreamingAgent(
                observedChatModel(), timeout, livePreviews);
        configure.accept(agent);
        agent.runAgent(new RunAgentInput("t1", "r1", priorState,
                List.of(new UserMessage("u1", "write something")), List.of(), List.of(), null),
                subscriber);
        assertThat(done.await(30, TimeUnit.SECONDS)).isTrue();
        return events;
    }

    /**
     * Released when the client side of the model stream has finished: after its
     * last element was processed (normal or error end) or after it was
     * cancelled. Waiting on it is a bounded, client-side synchronization point.
     */
    private final java.util.concurrent.Semaphore clientStreamFinished = new java.util.concurrent.Semaphore(0);

    private ChatModel observedChatModel() {
        ChatModel real = context.getBean(ChatModel.class);
        return new ChatModel() {
            @Override
            public org.springframework.ai.chat.model.ChatResponse call(
                    org.springframework.ai.chat.prompt.Prompt prompt) {
                return real.call(prompt);
            }

            @Override
            public reactor.core.publisher.Flux<org.springframework.ai.chat.model.ChatResponse> stream(
                    org.springframework.ai.chat.prompt.Prompt prompt) {
                return real.stream(prompt).doFinally(signal -> clientStreamFinished.release());
            }

            @Override
            public org.springframework.ai.chat.prompt.ChatOptions getDefaultOptions() {
                return real.getDefaultOptions();
            }

            @Override
            public org.springframework.ai.chat.prompt.ChatOptions getOptions() {
                return real.getOptions();
            }
        };
    }

    private static List<StateDeltaEvent> deltas(List<Event> events) {
        return events.stream().filter(StateDeltaEvent.class::isInstance)
                .map(StateDeltaEvent.class::cast).toList();
    }

    private static List<StateSnapshotEvent> snapshots(List<Event> events) {
        return events.stream().filter(StateSnapshotEvent.class::isInstance)
                .map(StateSnapshotEvent.class::cast).toList();
    }

    @Test
    void draftsPatchOnlyTheDocumentAndFinalSnapshotHasTheExactDocument() throws Exception {
        String body = "a".repeat(70);
        // The escape for the final quote is split after its backslash. A draft
        // of the same length ("...hello \") must never be shown, and the final
        // document must end in a quote.
        fragments = List.of("{\"content\":\"", body.substring(0, 35), body.substring(35),
                "hello \\", "\"\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of("other", "keep")));

        List<StateDeltaEvent> deltas = deltas(events);
        assertThat(deltas).isNotEmpty();
        for (StateDeltaEvent delta : deltas) {
            assertThat(delta.delta()).hasSize(1);
            JsonPatchOperation op = delta.delta().get(0);
            assertThat(op.path()).isEqualTo("/documentDraft");
            assertThat((String) op.value()).doesNotContain("\\");
        }
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        @SuppressWarnings("unchecked")
        Map<String, Object> finalState = (Map<String, Object>) snapshots.get(0).snapshot();
        assertThat(finalState).containsEntry("document", body + "hello \"")
                .containsEntry("other", "keep");
        assertThat(events.stream()
                .filter(com.agui.community.core.event.ToolCallResultEvent.class::isInstance)
                .map(e -> ((com.agui.community.core.event.ToolCallResultEvent) e).content()))
                .containsExactly("Document written to shared state.");
        assertThat(events.stream().map(Event::type)).doesNotContain(EventType.RUN_ERROR);
    }

    @Test
    void failedStreamAfterADraftRestoresThePriorState() throws Exception {
        fragments = List.of("{\"content\":\"", "d".repeat(80));
        failAfterFragments = true;
        Map<String, Object> prior = new LinkedHashMap<>(Map.of("document", "OLD", "other", "keep"));

        List<Event> events = run(prior);

        assertThat(deltas(events)).isNotEmpty();
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(snapshots.get(0).snapshot()).isEqualTo(prior);
        List<EventType> types = new ArrayList<>(events.stream().map(Event::type).toList());
        assertThat(types).contains(EventType.RUN_ERROR);
        assertThat(types.indexOf(EventType.STATE_SNAPSHOT)).isLessThan(types.indexOf(EventType.RUN_ERROR));
    }

    @Test
    void whitespaceOnlyFinalDocumentReplacesThePriorOne() throws Exception {
        fragments = List.of("{\"content\":\"\\n\\n\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")));

        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(((Map<?, ?>) snapshots.get(0).snapshot()).get("document")).isEqualTo("\n\n");
    }

    @Test
    void emptyFinalDocumentClearsThePriorOne() throws Exception {
        // A complete write of "" is a real (empty) document, distinct from
        // whitespace: it must replace a nonempty prior document exactly once.
        fragments = List.of("{\"content\":\"\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")));

        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(((Map<?, ?>) snapshots.get(0).snapshot()).get("document")).isEqualTo("");
        assertThat(deltas(events)).isEmpty();
        assertThat(events.stream().map(Event::type)).doesNotContain(EventType.RUN_ERROR);
    }

    @Test
    void draftsWithoutValidCompleteArgumentsAreDiscarded() throws Exception {
        // The stream ends normally, but the merged arguments are cut-off JSON.
        fragments = List.of("{\"content\":\"", "e".repeat(80));
        Map<String, Object> prior = new LinkedHashMap<>(Map.of("document", "OLD", "other", "keep"));

        List<Event> events = run(prior);

        assertThat(deltas(events)).isNotEmpty();
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(snapshots.get(0).snapshot()).isEqualTo(prior);
        assertThat(events.stream().map(Event::type)).doesNotContain(EventType.RUN_ERROR);
        // The tool result must not claim a write that was rejected.
        assertThat(events.stream()
                .filter(com.agui.community.core.event.ToolCallResultEvent.class::isInstance)
                .map(e -> ((com.agui.community.core.event.ToolCallResultEvent) e).content()))
                .singleElement().asString().startsWith("Document not written");
    }

    @Test
    void noDraftIsSentAfterTheTimeoutRestore() throws Exception {
        // First draft, then the model stalls past the agent's timeout and keeps
        // streaming drafts afterwards.
        fragments = List.of("{\"content\":\"", "f".repeat(40), "g".repeat(40), "h".repeat(40), "\"}");
        pauseAfterFirstFragmentMillis = 2500;
        Map<String, Object> prior = new LinkedHashMap<>(Map.of("document", "OLD"));

        List<Event> events = run(prior, java.time.Duration.ofSeconds(1));
        // Wait until the stub has tried its late writes (after the stall), so
        // the "drafts after the timeout" part of the scenario really ran.
        assertThat(stubFinished.tryAcquire(15, TimeUnit.SECONDS)).isTrue();
        // And until the client side of the model stream has finished: every
        // late chunk it received was processed, or the subscription was
        // cancelled. No fixed sleep.
        assertThat(clientStreamFinished.tryAcquire(15, TimeUnit.SECONDS)).isTrue();

        List<EventType> types = events.stream().map(Event::type).toList();
        assertThat(types).contains(EventType.STATE_DELTA, EventType.RUN_ERROR);
        int restore = types.indexOf(EventType.STATE_SNAPSHOT);
        assertThat(restore).isGreaterThanOrEqualTo(0);
        assertThat(snapshots(events).get(0).snapshot()).isEqualTo(prior);
        assertThat(types.lastIndexOf(EventType.STATE_DELTA)).isLessThan(restore);
        assertThat(types.subList(restore + 1, types.size())).doesNotContain(EventType.STATE_DELTA);
    }

    @Test
    void staleDraftInInputIsNeverCommitted() throws Exception {
        // The client lost the previous stream and sent its leftover draft back.
        fragments = List.of("{\"content\":\"", "n".repeat(40), "\"}");
        Map<String, Object> input = new LinkedHashMap<>(Map.of(
                "document", "OLD", SharedStateStreamingController.DRAFT_KEY, "STALE DRAFT"));

        List<Event> events = run(input);

        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        Map<?, ?> state = (Map<?, ?>) snapshots.get(0).snapshot();
        assertThat(state.get("document")).isEqualTo("n".repeat(40));
        assertThat(state.containsKey(SharedStateStreamingController.DRAFT_KEY)).isFalse();
    }

    @Test
    void failureRestoresCommittedStateWithoutTheStaleDraft() throws Exception {
        fragments = List.of("{\"content\":\"", "s".repeat(80));
        failAfterFragments = true;
        Map<String, Object> input = new LinkedHashMap<>(Map.of(
                "document", "OLD", SharedStateStreamingController.DRAFT_KEY, "STALE DRAFT"));

        List<Event> events = run(input);

        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(snapshots.get(0).snapshot()).isEqualTo(Map.of("document", "OLD"));
    }

    /** How long the held callback waits for the test to release it. */
    private volatile long lateCallbackGateMillis = 30_000;

    @Test
    void lateCallbackHeldPastTheRestoreSendsNoDraft() throws Exception {
        // Fragments 0..2 arrive at once, then the stub stalls past the 1 s
        // timeout. The callback for fragment 2 (which would publish a second
        // draft) is held right before publishPartial until the restore has
        // been sent and the run has ended; then it is released and we wait
        // for it to finish before checking the event order.
        fragments = List.of("{\"content\":\"", "f".repeat(40), "g".repeat(40), "h".repeat(40), "\"}");
        pauseAfterFragmentIndex = 2;
        pauseAfterFirstFragmentMillis = 3000;
        Map<String, Object> prior = new LinkedHashMap<>(Map.of("document", "OLD"));
        CountDownLatch lateCallbackArrived = new CountDownLatch(1);
        CountDownLatch releaseLateCallback = new CountDownLatch(1);
        CountDownLatch lateCallbackFinished = new CountDownLatch(1);
        java.util.concurrent.atomic.AtomicBoolean released = new java.util.concurrent.atomic.AtomicBoolean();
        java.util.concurrent.atomic.AtomicBoolean holding = new java.util.concurrent.atomic.AtomicBoolean();
        java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger();
        // Set by the callback thread if its gate ended without the test's
        // release (deadline passed); checked on the test thread.
        java.util.concurrent.atomic.AtomicReference<String> gateFailure =
                new java.util.concurrent.atomic.AtomicReference<>();

        try {
            List<Event> events = run(prior, java.time.Duration.ofSeconds(1), agent -> {
                agent.beforeDraftPublish = delta -> {
                    // Hold the callback for fragment 2, which would send a second draft.
                    if (!delta.startsWith("g") || calls.incrementAndGet() != 1) {
                        return;
                    }
                    holding.set(true);
                    lateCallbackArrived.countDown();
                    // Disposing the stream interrupts this thread; keep holding
                    // until the test releases it, then restore the flag.
                    boolean interrupted = false;
                    long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(lateCallbackGateMillis);
                    while (releaseLateCallback.getCount() > 0 && System.nanoTime() < deadline) {
                        try {
                            releaseLateCallback.await(50, TimeUnit.MILLISECONDS);
                        } catch (InterruptedException e) {
                            interrupted = true;
                        }
                    }
                    if (!released.get()) {
                        gateFailure.set("late callback gate expired before the test released it");
                    }
                    if (interrupted) {
                        Thread.currentThread().interrupt();
                    }
                };
                agent.afterDraftPublish = delta -> {
                    if (holding.compareAndSet(true, false)) {
                        lateCallbackFinished.countDown();
                    }
                };
            });

            // run() returned: the restore snapshot and RUN_ERROR were sent.
            // The late callback must have arrived and must still be held now,
            // after the restore and before the release.
            assertThat(lateCallbackArrived.getCount()).isZero();
            assertThat(gateFailure.get()).isNull();
            assertThat(holding.get()).as("late callback still held after the restore").isTrue();
            assertThat(lateCallbackFinished.getCount()).as("late callback not finished before release").isOne();
            List<EventType> beforeRelease = events.stream().map(Event::type).toList();
            assertThat(beforeRelease).contains(EventType.STATE_SNAPSHOT, EventType.RUN_ERROR);

            released.set(true);
            releaseLateCallback.countDown();
            assertThat(lateCallbackFinished.await(15, TimeUnit.SECONDS))
                    .as("late callback finished after release").isTrue();
            assertThat(gateFailure.get()).isNull();

            List<EventType> types = events.stream().map(Event::type).toList();
            int restore = types.indexOf(EventType.STATE_SNAPSHOT);
            assertThat(snapshots(events).get(0).snapshot()).isEqualTo(prior);
            assertThat(types.subList(restore + 1, types.size())).doesNotContain(EventType.STATE_DELTA);
            assertThat(types).hasSameSizeAs(beforeRelease);
        } finally {
            // Never leave the callback thread blocked, even if an assertion failed.
            released.set(true);
            releaseLateCallback.countDown();
        }
    }

    // ---- Production default: live previews off -------------------------

    private List<StateDeltaEvent> runDefaultAndCheckNoDrafts(List<Event> events) {
        List<StateDeltaEvent> drafts = deltas(events);
        assertThat(drafts).as("no partial value leaves the server by default").isEmpty();
        return drafts;
    }

    private static List<String> toolResults(List<Event> events) {
        return events.stream()
                .filter(com.agui.community.core.event.ToolCallResultEvent.class::isInstance)
                .map(e -> ((com.agui.community.core.event.ToolCallResultEvent) e).content())
                .toList();
    }

    @Test
    void defaultPathValidWriteSendsOnlyTheExactFinalDocument() throws Exception {
        livePreviews = false;
        String body = "p".repeat(70);
        fragments = List.of("{\"content\":\"", body.substring(0, 35), body.substring(35), "hello \\", "\"\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD", "other", "keep")));

        runDefaultAndCheckNoDrafts(events);
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        Map<?, ?> finalState = (Map<?, ?>) snapshots.get(0).snapshot();
        assertThat(finalState.get("document")).isEqualTo(body + "hello \"");
        assertThat(finalState.get("other")).isEqualTo("keep");
        assertThat(toolResults(events)).containsExactly("Document written to shared state.");
        assertThat(events.get(events.size() - 1).type()).isEqualTo(EventType.RUN_FINISHED);
    }

    @Test
    void defaultPathEmptyWriteClearsThePriorDocument() throws Exception {
        livePreviews = false;
        fragments = List.of("{\"content\":\"\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")));

        runDefaultAndCheckNoDrafts(events);
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        assertThat(((Map<?, ?>) snapshots.get(0).snapshot()).get("document")).isEqualTo("");
    }

    @Test
    void defaultPathInvalidWriteChangesNothing() throws Exception {
        livePreviews = false;
        fragments = List.of("{\"content\":\"", "i".repeat(80)); // cut-off JSON, normal end

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")));

        runDefaultAndCheckNoDrafts(events);
        // No draft was sent, so there is nothing to restore and no snapshot:
        // the client keeps its committed "OLD".
        assertThat(snapshots(events)).isEmpty();
        assertThat(toolResults(events)).singleElement().asString().startsWith("Document not written");
        assertThat(events.stream().map(Event::type)).doesNotContain(EventType.RUN_ERROR);
    }

    @Test
    void defaultPathStreamFailureSendsNoDraftAndNoSnapshot() throws Exception {
        livePreviews = false;
        fragments = List.of("{\"content\":\"", "j".repeat(80));
        failAfterFragments = true;

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")));

        runDefaultAndCheckNoDrafts(events);
        assertThat(snapshots(events)).isEmpty();
        assertThat(events.stream().map(Event::type)).contains(EventType.RUN_ERROR);
    }

    @Test
    void defaultPathTimeoutSendsNoDraftAndNoSnapshot() throws Exception {
        livePreviews = false;
        fragments = List.of("{\"content\":\"", "k".repeat(40), "k".repeat(40), "\"}");
        pauseAfterFirstFragmentMillis = 2500;

        List<Event> events = run(new LinkedHashMap<>(Map.of("document", "OLD")), java.time.Duration.ofSeconds(1));
        assertThat(stubFinished.tryAcquire(15, TimeUnit.SECONDS)).isTrue();
        assertThat(clientStreamFinished.tryAcquire(15, TimeUnit.SECONDS)).isTrue();

        runDefaultAndCheckNoDrafts(events);
        assertThat(snapshots(events)).isEmpty();
        assertThat(events.stream().map(Event::type)).contains(EventType.RUN_ERROR);
    }

    @Test
    void defaultPathStripsAStaleDraftFromInput() throws Exception {
        livePreviews = false;
        fragments = List.of("{\"content\":\"", "q".repeat(40), "\"}");

        List<Event> events = run(new LinkedHashMap<>(Map.of(
                "document", "OLD", SharedStateStreamingController.DRAFT_KEY, "STALE DRAFT")));

        runDefaultAndCheckNoDrafts(events);
        List<StateSnapshotEvent> snapshots = snapshots(events);
        assertThat(snapshots).hasSize(1);
        Map<?, ?> state = (Map<?, ?>) snapshots.get(0).snapshot();
        assertThat(state.get("document")).isEqualTo("q".repeat(40));
        assertThat(state.containsKey(SharedStateStreamingController.DRAFT_KEY)).isFalse();
    }
}
