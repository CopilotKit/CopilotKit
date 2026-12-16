package com.copilotkit.showcase.springai;

// @region[state-streaming-middleware]
import com.copilotkit.showcase.springai.agui.AgentSubscriber;
import com.copilotkit.showcase.springai.agui.AgentSubscriberParams;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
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
 * Demonstrates per-token state streaming for Spring AI, mirroring the
 * LangGraph Python reference's {@code StateStreamingMiddleware} pattern.
 * The agent has a {@code write_document} tool. As the LLM streams the
 * tool-call arguments for {@code write_document.content}, this controller
 * detects the growing argument string, extracts the partial content value,
 * and emits {@code STATE_SNAPSHOT} events with the growing document text.
 * The frontend's {@code useAgent({ updates: [OnStateChanged] })} subscription
 * re-renders on each snapshot, producing per-token document updates.
 *
 * <p><b>Implementation approach:</b> Spring AI 2's {@code ChatClient.stream()}
 * delivers each raw tool-call argument delta as a partial
 * {@link ToolCallPart}. We append the deltas for {@code write_document},
 * extract the partial value of the {@code content} JSON key and emit a
 * {@code STATE_SNAPSHOT} with the growing document. (Spring AI 1.0.1 merged
 * the deltas before the controller saw them, so this demo could not stream
 * until the Spring AI 2 upgrade.)
 */
@RestController
public class SharedStateStreamingController {

    private static final Logger log =
            LoggerFactory.getLogger(SharedStateStreamingController.class);

    private static final String AGENT_ID = "shared-state-streaming";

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

        SharedStateStreamingAgent(ChatModel chatModel) throws AGUIException {
            super(AGENT_ID, new State(), new ArrayList<>());
            this.chatClient = ShowcaseChatClients.builder(chatModel).build();
        }

        @Override
        protected void run(RunAgentInput input, AgentSubscriber subscriber) {
            this.combineMessages(input);

            String messageId = UUID.randomUUID().toString();
            String threadId = input.threadId();
            String runId = input.runId();

            State runState = State.from(input.state());
            this.state = runState;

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
                        assistantMessage, deferredEvents, subscriber);
            } catch (Exception e) {
                log.error("Agent run failed", e);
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
         * generates a {@code write_document} tool call, the growing arguments
         * string is parsed per-chunk to extract the partial {@code content}
         * value, and a {@code STATE_SNAPSHOT} is emitted for each increment.
         *
         * <p>This produces the per-token state-streaming effect: the frontend
         * sees {@code state.document} grow character-by-character as the LLM
         * generates the tool call arguments.
         */
        private void streamWithStateUpdates(
                RunAgentInput input, String userContent, String messageId,
                State runState, AssistantMessageDraft assistantMessage,
                List<Event> deferredEvents, AgentSubscriber subscriber)
                throws InterruptedException {

            StringBuilder textAccumulator = new StringBuilder();
            AtomicReference<Throwable> streamError = new AtomicReference<>();
            CountDownLatch latch = new CountDownLatch(1);

            // Track the write_document tool call arguments as they accumulate
            AtomicReference<String> lastDocContent = new AtomicReference<>("");
            CopyOnWriteArrayList<DetectedToolCall> detectedToolCalls = new CopyOnWriteArrayList<>();
            // Raw write_document argument text built up from the streamed
            // deltas, keyed by tool call id.
            java.util.Map<String, StringBuilder> partialArgs = new java.util.concurrent.ConcurrentHashMap<>();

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

            request.stream()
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
                                // and emit a STATE_SNAPSHOT so the UI re-renders per token.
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
                                    String key = tc.id() != null ? tc.id() : "index-" + tcp.attributes().get("partIndex");
                                    StringBuilder args = partialArgs.computeIfAbsent(key, k -> new StringBuilder());
                                    args.append(tc.arguments());
                                    String partialContent = extractContentValue(args.toString());
                                    if (partialContent != null
                                            && partialContent.length() > lastDocContent.get().length()) {
                                        lastDocContent.set(partialContent);
                                        runState.set("document", partialContent);
                                        this.emitEvent(stateSnapshotEvent(runState), subscriber);
                                    }
                                }

                                // Final (merged) tool call: record it for the envelope
                                // events and make sure the full document is in state.
                                if (evt.hasToolCalls()) {
                                    var tcs = evt.getResult().getOutput().getToolCalls();
                                    for (var tc : tcs) {
                                        // Track the latest detected tool call
                                        detectedToolCalls.add(new DetectedToolCall(
                                                tc.id(), tc.name(), tc.arguments()));

                                        // If this is a write_document call, extract
                                        // the partial content from the growing args
                                        if ("write_document".equals(tc.name())
                                                && tc.arguments() != null) {
                                            String partialContent = extractContentValue(
                                                    tc.arguments());
                                            String prev = lastDocContent.get();
                                            if (partialContent != null
                                                    && partialContent.length() > prev.length()) {
                                                lastDocContent.set(partialContent);
                                                // Forward tool argument -> state key
                                                runState.set("document", partialContent);
                                                this.emitEvent(
                                                        stateSnapshotEvent(runState),
                                                        subscriber);
                                            }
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

            if (!latch.await(120, TimeUnit.SECONDS)) {
                throw new RuntimeException("Streaming timed out after 120 seconds");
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
                deferredEvents.add(toolCallResultEvent(
                        toolCallId,
                        "Document written to shared state.",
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

            // Final state snapshot with the complete document
            String finalDoc = lastDocContent.get();
            if (StringUtils.hasText(finalDoc)) {
                runState.set("document", finalDoc);
                this.emitEvent(stateSnapshotEvent(runState), subscriber);
            }
        }

        /** Captured tool call from streaming. */
        private record DetectedToolCall(String id, String name, String arguments) {}

        /**
         * Extracts the value of the {@code "content"} key from a partial JSON
         * arguments string. Since the arguments are streamed incrementally, the
         * JSON may be incomplete (e.g. {@code {"content": "Once upon a ti}).
         *
         * <p>Strategy: find {@code "content"} key, skip to the opening quote of
         * the value, then extract everything up to the closing quote or end of
         * string. Handles JSON escape sequences (\\, \", \n, \t, etc.) to
         * reconstruct the actual content string.
         *
         * @return the partial content string, or null if not found
         */
        static String extractContentValue(String argsJson) {
            if (argsJson == null) return null;

            // Find "content" key — look for "content" followed by optional
            // whitespace and a colon
            int keyIdx = argsJson.indexOf("\"content\"");
            if (keyIdx < 0) {
                // Also try single-key shorthand (some models omit quotes on keys)
                keyIdx = argsJson.indexOf("content");
                if (keyIdx < 0) return null;
            }

            // Skip past the key and find the colon
            int colonIdx = argsJson.indexOf(':', keyIdx + 7);
            if (colonIdx < 0) return null;

            // Skip whitespace after colon
            int valueStart = colonIdx + 1;
            while (valueStart < argsJson.length()
                    && Character.isWhitespace(argsJson.charAt(valueStart))) {
                valueStart++;
            }

            if (valueStart >= argsJson.length()) return null;

            // The value should start with a quote
            if (argsJson.charAt(valueStart) != '"') return null;
            valueStart++; // skip opening quote

            // Extract the value, handling escape sequences
            StringBuilder value = new StringBuilder();
            for (int i = valueStart; i < argsJson.length(); i++) {
                char c = argsJson.charAt(i);
                if (c == '\\' && i + 1 < argsJson.length()) {
                    char next = argsJson.charAt(i + 1);
                    switch (next) {
                        case '"' -> { value.append('"'); i++; }
                        case '\\' -> { value.append('\\'); i++; }
                        case 'n' -> { value.append('\n'); i++; }
                        case 't' -> { value.append('\t'); i++; }
                        case 'r' -> { value.append('\r'); i++; }
                        case '/' -> { value.append('/'); i++; }
                        default -> value.append(c);
                    }
                } else if (c == '"') {
                    // End of string value
                    break;
                } else {
                    value.append(c);
                }
            }

            return value.toString();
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
