package com.copilotkit.showcase.springai;

// @region[state-streaming-middleware]
import com.copilotkit.showcase.springai.agui.AgentSubscriber;
import com.copilotkit.showcase.springai.agui.AgentSubscriberParams;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.event.StateDeltaEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.copilotkit.showcase.springai.agui.AGUIException;
import com.agui.community.core.message.FunctionCall;
import com.copilotkit.showcase.springai.agui.AssistantMessageDraft;
import com.agui.community.core.message.Role;
import com.copilotkit.showcase.springai.agui.State;
import com.agui.community.core.message.ToolCall;
import com.copilotkit.showcase.springai.agui.AgUiService;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.messages.part.MessagePart;
import org.springframework.ai.chat.messages.part.ToolCallPart;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.util.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.function.FunctionToolCallback;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.copilotkit.showcase.springai.agui.EventFactory.runErrorEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runFinishedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runStartedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.stateSnapshotEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageContentEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageEndEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageStartEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallArgsEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallEndEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallResultEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallStartEvent;

/**
 * Shared State Streaming demo — dedicated controller at
 * {@code /shared-state-streaming/run}.
 *
 * Shared State Streaming demo backend. The agent has a {@code write_document}
 * tool; this controller commits the document that tool writes into
 * {@code state.document}.
 *
 * <p><b>Implementation approach:</b> the model call is streamed with
 * {@code ChatClient.stream()} and Spring AI does not run the tool. The complete
 * arguments of the merged {@code write_document} call give the final document,
 * sent once as a full {@code STATE_SNAPSHOT} (only valid arguments commit;
 * equal, shorter, empty or blank values included). Live previews are off by
 * default and unsupported: the shared demo frontend renders only the committed
 * {@code document} and cannot keep or clear a separate draft, so partial
 * documents are not published. The internal live-preview option (used by
 * tests) sends drafts through {@link DocumentStream} as {@code STATE_DELTA}
 * patches of {@code /documentDraft}, with the prior state restored if the run
 * fails, times out or ends without valid complete arguments. Spring AI 2
 * exposes the raw argument deltas as partial {@link ToolCallPart}s; Spring AI
 * 1.0.1 merged them before the controller could see them.
 */
@RestController
public class SharedStateStreamingController {

    private static final Logger log =
            LoggerFactory.getLogger(SharedStateStreamingController.class);

    private static final String AGENT_ID = "shared-state-streaming";

    /**
     * State key for the in-progress draft. Kept apart from {@code document} so
     * an interrupted stream cannot leave a draft in committed state. The final
     * or restoring snapshot is the full state without this key, so it clears
     * the draft.
     */
    static final String DRAFT_KEY = "documentDraft";

    private final AgUiService agUiService;
    private final ChatModel chatModel;

    @Autowired
    public SharedStateStreamingController(AgUiService agUiService, ChatModel chatModel) {
        this.agUiService = agUiService;
        this.chatModel = chatModel;
    }

    @PostMapping("/shared-state-streaming/run")
    public ResponseEntity<SseEmitter> run(@RequestBody String body) throws Exception {
        RunAgentInput input = agUiService.parse(body);
        SharedStateStreamingAgent agent = new SharedStateStreamingAgent(chatModel);
        SseEmitter emitter = agUiService.runAgent(agent, input);
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noCache())
                .body(emitter);
    }

    /**
     * Per-request agent that streams tool call arguments and emits
     * STATE_SNAPSHOT events as the {@code write_document.content} argument
     * grows token-by-token.
     */
    static class SharedStateStreamingAgent extends PropagatingLocalAgent {

        private final ChatClient chatClient;
        private final java.time.Duration streamTimeout;
        private final boolean livePreviews;
        /**
         * Test hooks run on the stream callback thread right before and right
         * after an argument delta is handed to {@link DocumentStream#publishPartial}.
         * They receive the raw delta. No-ops in production.
         */
        volatile java.util.function.Consumer<String> beforeDraftPublish = delta -> { };
        volatile java.util.function.Consumer<String> afterDraftPublish = delta -> { };

        SharedStateStreamingAgent(ChatModel chatModel) throws AGUIException {
            this(chatModel, java.time.Duration.ofSeconds(120), false);
        }

        SharedStateStreamingAgent(ChatModel chatModel, java.time.Duration streamTimeout)
                throws AGUIException {
            this(chatModel, streamTimeout, false);
        }

        /**
         * @param livePreviews internal option, off in production: when on, drafts
         *        are sent as {@code STATE_DELTA} patches of {@code /documentDraft}.
         *        The shared demo frontend does not show or clear that key, so with
         *        previews on, a client that lost the stream would send a stale
         *        draft back with its next turn. Live previews are therefore
         *        unsupported and stay off; tests turn them on to cover the
         *        draft path.
         */
        SharedStateStreamingAgent(ChatModel chatModel, java.time.Duration streamTimeout,
                boolean livePreviews) throws AGUIException {
            super(AGENT_ID, new State(), new ArrayList<>());
            this.chatClient = ShowcaseChatClients.builder(chatModel).build();
            this.streamTimeout = streamTimeout;
            this.livePreviews = livePreviews;
        }

        @Override
        protected void run(RunAgentInput input, AgentSubscriber subscriber) {
            this.combineMessages(input);

            String messageId = UUID.randomUUID().toString();
            String threadId = input.threadId();
            String runId = input.runId();

            State runState = State.from(input.state());
            // A draft left over from an interrupted run (the client lost the
            // stream before the final snapshot) is never committed state.
            runState.getState().remove(DRAFT_KEY);
            this.state = runState;
            // The caller's state before this run, restored if the run fails
            // after document previews were published.
            java.util.Map<String, Object> priorState = new java.util.LinkedHashMap<>(runState.getState());
            DocumentStream documentStream = new DocumentStream();

            // RUN_STARTED must precede every terminal RUN_ERROR — AG-UI clients
            // drop a RUN_ERROR that arrives without a started run, hanging the
            // UI. Emit it BEFORE reading the user message so the no-user-message
            // / null-content error paths still terminate a started run.
            this.emitEvent(runStartedEvent(threadId, runId), subscriber);

            // Null-guard the message + content: getLatestUserMessage only throws
            // AGUIException when NO user message exists; a present-but-empty or
            // null-content message returns normally and would NPE downstream.
            // Treat empty content as a handled error.
            String userContent;
            try {
                userContent = this.getLatestUserMessage(messages).content();
            } catch (AGUIException e) {
                log.error("Failed to read latest user message", e);
                this.emitEvent(runErrorEvent(String.format(
                        "agent run failed: %s (see server logs)",
                        e.getClass().getSimpleName())), subscriber);
                this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                subscriber.onRunFinalized(
                        new AgentSubscriberParams(input.messages(), runState, this, input));
                return;
            }
            if (!StringUtils.hasText(userContent)) {
                log.warn("Latest user message has null/blank content");
                this.emitEvent(runErrorEvent(
                        "agent run failed: user message was empty"), subscriber);
                this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                subscriber.onRunFinalized(
                        new AgentSubscriberParams(input.messages(), runState, this, input));
                return;
            }

            AssistantMessageDraft assistantMessage = new AssistantMessageDraft();
            assistantMessage.setId(messageId);
            assistantMessage.setName(this.agentId);
            assistantMessage.setContent("");

            this.emitEvent(textMessageStartEvent(messageId, "assistant"), subscriber);

            List<Event> deferredEvents = new ArrayList<>();

            try {
                streamWithStateUpdates(input, userContent, messageId, runState,
                        priorState, documentStream, assistantMessage, deferredEvents, subscriber);
            } catch (Exception e) {
                log.error("Agent run failed", e);
                // Previews are drafts. If the run fails before the complete
                // write_document call, put the caller's prior state back so a
                // draft is not left in place as the document.
                // close() waits for a preview send in progress and stops later
                // ones, so the restoring snapshot is the last state event.
                if (documentStream.close()) {
                    this.emitEvent(new StateSnapshotEvent(priorState), subscriber);
                }
                // textMessageStart was already emitted — close the message
                // before RUN_ERROR so subscribers tear down cleanly, then
                // finalize so the SSE stream completes (no double textMessageEnd:
                // this path returns before the happy-path textMessageEnd below).
                this.emitEvent(textMessageEndEvent(messageId), subscriber);
                this.emitEvent(runErrorEvent(String.format(
                        "agent run failed: %s (see server logs)",
                        e.getClass().getSimpleName())), subscriber);
                this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                subscriber.onRunFinalized(
                        new AgentSubscriberParams(input.messages(), runState, this, input));
                return;
            }

            // Emit tool call events BEFORE textMessageEnd so the frontend sees
            // them while the message is still "open".
            for (Event ev : deferredEvents) {
                this.emitEvent(ev, subscriber);
            }
            this.emitEvent(textMessageEndEvent(messageId), subscriber);
            subscriber.onNewMessage(assistantMessage);
            this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
            subscriber.onRunFinalized(
                    new AgentSubscriberParams(input.messages(), runState, this, input));
        }

        /**
         * Streams the LLM response with tool execution disabled. When the model
         * generates a {@code write_document} tool call, the argument deltas go to
         * {@link DocumentStream}, which returns drafts to publish as
         * {@code STATE_DELTA} patches of {@code /documentDraft}. The final document is
         * sent as a full {@code STATE_SNAPSHOT} at the end.
         */
        private void streamWithStateUpdates(
                RunAgentInput input, String userContent, String messageId,
                State runState, java.util.Map<String, Object> priorState,
                DocumentStream documentStream,
                AssistantMessageDraft assistantMessage,
                List<Event> deferredEvents, AgentSubscriber subscriber)
                throws InterruptedException {

            StringBuilder textAccumulator = new StringBuilder();
            AtomicReference<Throwable> streamError = new AtomicReference<>();
            CountDownLatch latch = new CountDownLatch(1);

            CopyOnWriteArrayList<DetectedToolCall> detectedToolCalls = new CopyOnWriteArrayList<>();

            // Register the write_document tool so the model knows about it,
            // but disable internal tool execution so Spring AI doesn't
            // auto-invoke it. We intercept the streaming arguments ourselves.
            ToolCallback writeDocCallback = FunctionToolCallback
                    .builder("write_document", (WriteDocumentRequest req) -> {
                        // This handler is never called because internal tool
                        // execution is disabled during streaming. The tool
                        // call is intercepted and handled manually above.
                        return "Document written.";
                    })
                    .description(
                        "Write a document for the user. Always call this tool when the "
                        + "user asks you to write or draft something of any length. "
                        + "The content argument should contain the full document text.")
                    .inputType(WriteDocumentRequest.class)
                    .build();

            ChatClient.ChatClientRequestSpec request = ShowcaseChatClients.withoutToolExecution(
                    chatClient.prompt(
                        Prompt.builder().content(userContent).build())
                    .system(SYSTEM_PROMPT)
                    .toolCallbacks(writeDocCallback));

            reactor.core.Disposable subscription = request.stream()
                    .chatResponse()
                    .subscribe(
                            evt -> {
                                // Spring AI 2 also streams chunks without a generation
                                // (for example the usage-only last chunk); skip them.
                                if (evt.getResult() == null || evt.getResult().getOutput() == null) {
                                    return;
                                }
                                // Handle text content (non-tool-call chunks)
                                String content = evt.getResult().getOutput().getText();
                                if (StringUtils.hasText(content)) {
                                    this.emitEvent(
                                            textMessageContentEvent(messageId, content),
                                            subscriber);
                                    textAccumulator.append(content);
                                }

                                // Spring AI equivalent of LangGraph's
                                // StateStreamingMiddleware(StateItem(...)): as the LLM
                                // streams the `write_document` tool's `content` argument,
                                // forward the growing partial value into state.document
                                // as a STATE_DELTA draft so the UI re-renders while the
                                // model writes.
                                //
                                // Spring AI 2 emits each raw argument delta as a
                                // ToolCallPart with attribute partial=true (the merged
                                // call only arrives in the final chunk). Append the
                                // deltas per tool call and parse the partial content.
                                for (MessagePart part : evt.getResult().getOutput().getParts()) {
                                    if (!(part instanceof ToolCallPart tcp)
                                            || !"true".equals(tcp.attributes().get("partial"))) {
                                        continue;
                                    }
                                    var tc = tcp.toolCall();
                                    if (!"write_document".equals(tc.name()) || tc.arguments() == null) {
                                        continue;
                                    }
                                    if (!livePreviews) {
                                        // Live previews are off (the default): no
                                        // partial value leaves the server. The final
                                        // document comes from the complete call below.
                                        continue;
                                    }
                                    String key = tc.id() != null ? tc.id() : "index-" + tcp.attributes().get("partIndex");
                                    // Draft update: patch only /documentDraft, never
                                    // /document. The committed document changes only
                                    // with the final snapshot, so a client that loses
                                    // the stream keeps the committed value.
                                    beforeDraftPublish.accept(tc.arguments());
                                    documentStream.publishPartial(key, tc.arguments(),
                                            preview -> this.emitEvent(new StateDeltaEvent(List.of(
                                                    new JsonPatchOperation("add", "/" + DRAFT_KEY, preview))),
                                                    subscriber));
                                    afterDraftPublish.accept(tc.arguments());
                                }

                                // Final (merged) tool call: record it for the envelope
                                // events and make sure the full document is in state.
                                if (evt.hasToolCalls()) {
                                    var tcs = evt.getResult().getOutput().getToolCalls();
                                    for (var tc : tcs) {
                                        // Track the latest detected tool call
                                        detectedToolCalls.add(new DetectedToolCall(
                                                tc.id(), tc.name(), tc.arguments()));

                                        // The complete arguments are authoritative for
                                        // the final document (see DocumentStream).
                                        if ("write_document".equals(tc.name())) {
                                            documentStream.onComplete(tc.arguments());
                                        }
                                    }
                                }
                                // @endregion[state-streaming-middleware]
                            },
                            err -> {
                                streamError.set(err);
                                latch.countDown();
                            },
                            latch::countDown
                    );

            if (!latch.await(streamTimeout.toMillis(), TimeUnit.MILLISECONDS)) {
                // Stop the model stream; the caller then closes the document
                // stream before it restores the prior state.
                subscription.dispose();
                throw new RuntimeException("Streaming timed out after " + streamTimeout);
            }

            Throwable err = streamError.get();
            if (err != null) {
                throw new RuntimeException("Streaming failed", err);
            }

            // Set final text content
            assistantMessage.setContent(textAccumulator.toString());

            // Emit tool call envelope events for detected write_document calls.
            // Deduplicate by tool call id (streaming delivers the same tool call
            // in multiple chunks with growing arguments; take the last one per id).
            java.util.Map<String, DetectedToolCall> byId = new java.util.LinkedHashMap<>();
            for (DetectedToolCall dtc : detectedToolCalls) {
                if (dtc.id() != null) {
                    byId.put(dtc.id(), dtc);
                }
            }
            for (DetectedToolCall dtc : byId.values()) {
                String toolCallId = dtc.id() != null ? dtc.id()
                        : UUID.randomUUID().toString();
                String args = dtc.arguments() != null ? dtc.arguments() : "{}";

                deferredEvents.add(toolCallStartEvent(messageId, dtc.name(), toolCallId));
                deferredEvents.add(toolCallArgsEvent(args, toolCallId));
                deferredEvents.add(toolCallEndEvent(toolCallId));
                // The result follows the same check as the state commit: only
                // valid complete arguments write the document.
                boolean written = !"write_document".equals(dtc.name())
                        || DocumentStream.completeContent(args) != null;
                deferredEvents.add(toolCallResultEvent(
                        toolCallId,
                        written
                                ? "Document written to shared state."
                                : "Document not written: the write_document arguments were not"
                                        + " valid JSON with a string content.",
                        UUID.randomUUID().toString(),
                        Role.TOOL));

                // Attach to assistant message
                FunctionCall fc = new FunctionCall(dtc.name(), args);
                ToolCall call = new ToolCall(toolCallId, fc);
                if (assistantMessage.getToolCalls() == null) {
                    assistantMessage.setToolCalls(new ArrayList<>());
                }
                assistantMessage.getToolCalls().add(call);
                subscriber.onNewToolCall(call);
            }

            // Final state snapshot with the complete document. Sent whenever a
            // valid complete write_document call arrived, so it replaces the
            // last draft even when it is equal in length, shorter or blank.
            // Without one, drafts were never confirmed: put the prior state back.
            boolean previewPublished = documentStream.close();
            String finalDoc = documentStream.finalDocument();
            if (finalDoc != null) {
                runState.set("document", finalDoc);
                this.emitEvent(stateSnapshotEvent(runState), subscriber);
            } else if (previewPublished) {
                this.emitEvent(new StateSnapshotEvent(priorState), subscriber);
            }
        }

        /** Captured tool call from streaming. */
        private record DetectedToolCall(String id, String name, String arguments) {}

        /**
         * Extracts the decoded {@code "content"} value from a possibly
         * incomplete arguments JSON string. See
         * {@link DocumentStream#partialContent(String)}.
         *
         * @return the partial content string, or null if not found
         */
        static String extractContentValue(String argsJson) {
            return DocumentStream.partialContent(argsJson);
        }

        private static final String SYSTEM_PROMPT =
                "You are a collaborative writing assistant. Whenever the user asks "
                + "you to write, draft, or revise any piece of text, ALWAYS call the "
                + "`write_document` tool with the full content as a single string in "
                + "the `content` argument. Never paste the document into a chat "
                + "message directly — the document belongs in shared state and the "
                + "UI renders it live as you type.";
    }

    /** Tool input schema for write_document. */
    public record WriteDocumentRequest(String content) {}
}
