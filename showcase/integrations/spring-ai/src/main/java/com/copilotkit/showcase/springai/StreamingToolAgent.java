package com.copilotkit.showcase.springai;

import com.copilotkit.showcase.springai.agui.AgentSubscriber;
import com.copilotkit.showcase.springai.agui.AgentSubscriberParams;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.copilotkit.showcase.springai.agui.AGUIException;
import com.agui.community.core.message.FunctionCall;
import com.agui.community.core.message.AssistantMessage;
import com.copilotkit.showcase.springai.agui.AssistantMessageDraft;
import com.agui.community.core.message.Role;
import com.agui.community.core.message.ToolMessage;
import com.copilotkit.showcase.springai.agui.State;
import com.agui.community.core.tool.Tool;
import com.agui.community.core.message.ToolCall;
import com.copilotkit.showcase.springai.cvdiag.CvdiagBackend;
import com.copilotkit.showcase.springai.cvdiag.CvdiagRunContext;
import com.copilotkit.showcase.springai.cvdiag.CvdiagSchema.CvdiagOutcome;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.messages.Message;
import org.springframework.ai.chat.messages.ToolResponseMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.util.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.copilotkit.showcase.springai.agui.EventFactory.runErrorEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runFinishedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runStartedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageContentEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageEndEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageStartEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallArgsEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallEndEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallResultEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallStartEvent;

/**
 * Streaming agent that supports tool execution.
 *
 * <p>Spring AI's {@code ChatClient.stream()} does NOT auto-execute tool callbacks
 * (unlike {@code .call()} which has a built-in tool execution loop). The stock
 * AG-UI {@code SpringAIAgent} uses {@code .stream()} and therefore tools are
 * never invoked — the model returns {@code tool_calls} in the stream but the
 * tool functions are never called, leaving the CopilotKit runtime stuck in an
 * infinite re-invocation loop.
 *
 * <p>This agent implements a two-phase approach:
 * <ol>
 *   <li><b>Phase 1 — stream:</b> Use {@code .stream()} with
 *       {@code internalToolExecutionEnabled=false} for real-time text delivery.
 *       This prevents Spring AI's model layer from auto-executing tool calls
 *       through the global {@code ToolCallingManager} (which only knows about
 *       backend tools and would throw on frontend-provided tools like
 *       {@code generate_task_steps}, {@code show_card}, etc.). If the model
 *       wants to call tools, the stream will contain tool_calls metadata but
 *       they are detected without execution.</li>
 *   <li><b>Phase 2 — call with tools:</b> If tool calls were detected, re-invoke
 *       the model via {@code .call()} WITH tool callbacks attached. Spring AI's
 *       built-in tool execution loop handles all tool iterations automatically.
 *       The final text response is emitted as AG-UI events.</li>
 * </ol>
 *
 * <p>When no tools are needed, the agent behaves as a pure streaming agent.
 * When tools are needed, the first streamed response is discarded (it's just
 * the tool call request) and the {@code .call()} path produces the complete
 * response including tool execution.
 */
public class StreamingToolAgent extends PropagatingLocalAgent {

    private static final Logger log = LoggerFactory.getLogger(StreamingToolAgent.class);

    private final ChatClient chatClient;
    private final ChatMemory chatMemory;
    private final List<ToolCallback> toolCallbacks;
    private final String systemMessage;

    private StreamingToolAgent(Builder builder) {
        super(builder.agentId, new State(), new ArrayList<>());
        this.chatClient = ShowcaseChatClients.builder(builder.chatModel).build();
        this.chatMemory = builder.chatMemory;
        this.toolCallbacks = builder.toolCallbacks;
        this.systemMessage = builder.systemMessage;
    }

    @Override
    protected void run(RunAgentInput input, AgentSubscriber subscriber) {
        this.combineMessages(input);

        String messageId = UUID.randomUUID().toString();
        String threadId = input.threadId();
        String runId = input.runId();

        // CVDIAG backend.agent.enter (no-op when emission OFF / run unbound).
        CvdiagBackend.CvdiagRun cvdiag = CvdiagRunContext.get();
        if (cvdiag != null) {
            cvdiag.agentEnter(this.agentId, "gpt-6-luna");
        }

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
            var userMessage = this.getLatestUserMessage(messages);
            userContent = userMessage.content();
        } catch (AGUIException e) {
            log.error("Failed to read latest user message", e);
            this.emitEvent(runErrorEvent(String.format(
                    "agent run failed: %s (see server logs)",
                    e.getClass().getSimpleName())), subscriber);
            this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
            subscriber.onRunFinalized(
                    new AgentSubscriberParams(input.messages(), state, this, input));
            return;
        }
        if (!StringUtils.hasText(userContent)) {
            log.warn("Latest user message has null/blank content");
            this.emitEvent(runErrorEvent(
                    "agent run failed: user message was empty"), subscriber);
            this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
            subscriber.onRunFinalized(
                    new AgentSubscriberParams(input.messages(), state, this, input));
            return;
        }

        this.emitEvent(textMessageStartEvent(messageId, "assistant"), subscriber);

        var assistantMessage = new AssistantMessageDraft();
        assistantMessage.setId(messageId);
        assistantMessage.setName(this.agentId);
        assistantMessage.setContent("");

        List<Event> deferredEvents = new ArrayList<>();

        try {
            // Phase 1: Stream WITHOUT tool callbacks to detect whether tools
            // are needed. Text chunks are emitted in real time.
            List<DetectedToolCall> detectedToolCalls = streamFirstTurn(
                    input, userContent, messageId, assistantMessage, subscriber);

            if (!detectedToolCalls.isEmpty()) {
                // Classify tool calls as frontend vs backend.
                // A tool registered on BOTH sides (e.g. useRenderTool for
                // a backend-registered tool) is treated as FRONTEND because
                // the frontend registration means "I want to render this
                // tool's result in a custom component". The runtime will
                // re-invoke the agent with the tool result after the
                // frontend handler runs.
                Set<String> backendToolNames = getBackendToolNames();
                Set<String> frontendToolNames = getFrontendToolNames(input);

                boolean hasFrontendToolCalls = detectedToolCalls.stream()
                        .anyMatch(tc -> frontendToolNames.contains(tc.name()));
                boolean hasBackendOnlyToolCalls = detectedToolCalls.stream()
                        .anyMatch(tc -> backendToolNames.contains(tc.name())
                                && !frontendToolNames.contains(tc.name()));

                if (hasFrontendToolCalls && !hasBackendOnlyToolCalls) {
                    // All tool calls are frontend tools (HITL, useFrontendTool).
                    // Emit TOOL_CALL_START/ARGS/END events WITHOUT TOOL_CALL_RESULT
                    // so the CopilotKit runtime's processAgentResult detects the
                    // missing result and executes the frontend tool handler.
                    // The runtime will then re-invoke the agent with the tool result.
                    for (DetectedToolCall dtc : detectedToolCalls) {
                        String toolCallId = dtc.id() != null ? dtc.id()
                                : UUID.randomUUID().toString();

                        // AG-UI tool call envelope: start, args, end (NO result)
                        deferredEvents.add(toolCallStartEvent(messageId, dtc.name(), toolCallId));
                        deferredEvents.add(toolCallArgsEvent(
                                dtc.arguments() != null ? dtc.arguments() : "{}", toolCallId));
                        deferredEvents.add(toolCallEndEvent(toolCallId));

                        // Attach to assistant message so the runtime sees it
                        FunctionCall fc = new FunctionCall(dtc.name(),
                                dtc.arguments() != null ? dtc.arguments() : "{}");
                        ToolCall call = new ToolCall(toolCallId, fc);
                        if (assistantMessage.getToolCalls() == null) {
                            assistantMessage.setToolCalls(new ArrayList<>());
                        }
                        assistantMessage.getToolCalls().add(call);
                        subscriber.onNewToolCall(call);
                    }
                    // Clear any streamed text (it was the model's tool-call
                    // request preamble, not a final answer).
                    assistantMessage.setContent("");
                } else {
                    // Backend-only tools needed (or mixed with backend-only).
                    // Discard the streamed text and re-invoke with .call()
                    // + tool callbacks so Spring AI's internal loop handles
                    // execution.
                    assistantMessage.setContent("");
                    callWithTools(input, userContent, messageId,
                            assistantMessage, deferredEvents, subscriber);
                }
            }
        } catch (Exception e) {
            log.error("Agent run failed", e);
            // CVDIAG backend.error.caught + sse.aborted + agent.exit: the agent
            // loop threw; record the scrubbed error and the abnormal stream
            // termination, then the terminal agent exit (err).
            if (cvdiag != null) {
                cvdiag.errorCaught(e);
                cvdiag.sseAborted("agent_exception", 0L);
                cvdiag.agentExit(CvdiagOutcome.ERR);
            }
            // textMessageStart was already emitted — close the message before
            // RUN_ERROR so subscribers tear down cleanly, then finalize so the
            // SSE stream completes (no double textMessageEnd: this path returns
            // before the happy-path textMessageEnd below).
            this.emitEvent(textMessageEndEvent(messageId), subscriber);
            this.emitEvent(runErrorEvent(String.format(
                    "agent run failed: %s (see server logs)",
                    e.getClass().getSimpleName())), subscriber);
            this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
            subscriber.onRunFinalized(
                    new AgentSubscriberParams(input.messages(), state, this, input));
            return;
        }

        // Emit tool call events BEFORE textMessageEnd so the frontend's
        // useRenderTool sees them while the message is still "open". Events
        // emitted after textMessageEnd may be missed by renderers.
        for (Event ev : deferredEvents) {
            this.emitEvent(ev, subscriber);
        }
        this.emitEvent(textMessageEndEvent(messageId), subscriber);
        subscriber.onNewMessage(assistantMessage);
        this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
        subscriber.onRunFinalized(
                new AgentSubscriberParams(input.messages(), state, this, input));
        // CVDIAG backend.agent.exit: terminal success.
        if (cvdiag != null) {
            cvdiag.agentExit(CvdiagOutcome.OK);
        }
    }

    /** Captured tool call from the streaming phase. */
    private record DetectedToolCall(String id, String name, String arguments) {}

    /**
     * Streams the first model turn WITHOUT tool callbacks. Text chunks are
     * emitted as AG-UI events in real time. Returns a list of detected tool
     * calls (empty if none). Each entry captures the tool call id, name, and
     * arguments so the caller can decide whether to handle them as frontend
     * tools or fall back to Phase 2.
     */
    private List<DetectedToolCall> streamFirstTurn(
            RunAgentInput input, String userContent, String messageId,
            AssistantMessageDraft assistantMessage, AgentSubscriber subscriber)
            throws InterruptedException {

        StringBuilder textAccumulator = new StringBuilder();
        CopyOnWriteArrayList<DetectedToolCall> detectedToolCalls = new CopyOnWriteArrayList<>();
        AtomicReference<Throwable> streamError = new AtomicReference<>();
        CountDownLatch latch = new CountDownLatch(1);

        // CVDIAG backend.llm.call.start + a 10s heartbeat scheduler that fires
        // backend.llm.call.heartbeat while the streaming call is outstanding
        // (verbose+ per §6). first_byte/sse.event fire on the first/each
        // streamed chunk below; the response boundary fires after the latch.
        final CvdiagBackend.CvdiagRun cvdiag = CvdiagRunContext.get();
        final long llmStart = System.currentTimeMillis();
        final java.util.concurrent.atomic.AtomicBoolean firstByteSeen =
                new java.util.concurrent.atomic.AtomicBoolean(false);
        java.util.concurrent.ScheduledExecutorService heartbeat = null;
        if (cvdiag != null) {
            cvdiag.llmCallStart("openai", "gpt-6-luna", estimatePromptTokens(userContent));
            heartbeat = java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "cvdiag-llm-heartbeat");
                t.setDaemon(true);
                return t;
            });
            heartbeat.scheduleAtFixedRate(cvdiag::llmHeartbeat, 10, 10,
                    java.util.concurrent.TimeUnit.SECONDS);
        }

        // Build request WITH tool definitions but with internal tool
        // execution disabled — the LLM (or aimock) needs to see the tool
        // schemas to decide whether to emit tool_calls, but we don't want
        // Spring AI's model layer to auto-execute them through the global
        // ToolCallingManager. Execution happens in Phase 2 if needed.
        ChatClient.ChatClientRequestSpec request = buildBaseRequest(
                input, userContent, true);
        if (!toolCallbacks.isEmpty()) {
            request = request.toolCallbacks(toolCallbacks);
        }

        request.stream()
                .chatResponse()
                .subscribe(
                        evt -> {
                            // Spring AI 2 also streams chunks without a generation
                            // (for example the usage-only last chunk); skip them.
                            if (evt.getResult() == null || evt.getResult().getOutput() == null) {
                                return;
                            }
                            if (evt.hasToolCalls()) {
                                var tcs = evt.getResult().getOutput().getToolCalls();
                                for (var tc : tcs) {
                                    detectedToolCalls.add(new DetectedToolCall(
                                            tc.id(), tc.name(), tc.arguments()));
                                }
                            }
                            String content = evt.getResult().getOutput().getText();
                            if (StringUtils.hasText(content)) {
                                // CVDIAG backend.sse.first_byte (once) +
                                // backend.sse.event (each chunk; DEBUG tier).
                                if (cvdiag != null) {
                                    if (firstByteSeen.compareAndSet(false, true)) {
                                        cvdiag.sseFirstByte();
                                    }
                                    cvdiag.sseEvent("TEXT_MESSAGE_CONTENT",
                                            content.getBytes(java.nio.charset.StandardCharsets.UTF_8).length);
                                }
                                this.emitEvent(
                                        textMessageContentEvent(messageId, content),
                                        subscriber);
                                textAccumulator.append(content);
                            }
                        },
                        err -> {
                            streamError.set(err);
                            latch.countDown();
                        },
                        latch::countDown
                );

        boolean completed;
        try {
            completed = latch.await(120, TimeUnit.SECONDS);
        } finally {
            if (heartbeat != null) {
                heartbeat.shutdownNow();
            }
        }

        long latencyMs = System.currentTimeMillis() - llmStart;
        if (!completed) {
            if (cvdiag != null) {
                cvdiag.llmCallResponse("openai", "gpt-6-luna", null, latencyMs, "TimeoutException");
            }
            throw new RuntimeException("Streaming timed out after 120 seconds");
        }

        Throwable err = streamError.get();
        if (err != null) {
            if (cvdiag != null) {
                cvdiag.llmCallResponse("openai", "gpt-6-luna", null, latencyMs,
                        err.getClass().getSimpleName());
            }
            throw new RuntimeException("Streaming failed", err);
        }

        // CVDIAG backend.llm.call.response: the streamed LLM call finished. A
        // response_token_count is not exposed on the reactive stream chunks, so
        // it rides null (the closed-world keeps the optional field absent).
        if (cvdiag != null) {
            cvdiag.llmCallResponse("openai", "gpt-6-luna", null, latencyMs, null);
        }

        assistantMessage.setContent(textAccumulator.toString());
        return new ArrayList<>(detectedToolCalls);
    }

    /**
     * Coarse prompt-token estimate (≈4 chars/token) for
     * {@code backend.llm.call.start.prompt_token_count_estimate}. Instrumentation
     * only — never used to alter the request.
     */
    private static int estimatePromptTokens(String userContent) {
        if (userContent == null || userContent.isEmpty()) {
            return 0;
        }
        return Math.max(1, userContent.length() / 4);
    }

    /** Returns the set of tool names registered as backend tool callbacks. */
    private Set<String> getBackendToolNames() {
        Set<String> names = new HashSet<>();
        for (ToolCallback cb : toolCallbacks) {
            names.add(cb.getToolDefinition().name());
        }
        return names;
    }

    /**
     * Returns the set of tool names injected by the CopilotKit runtime
     * (frontend tools). These are tools registered on the frontend via
     * useHumanInTheLoop, useFrontendTool, etc.
     */
    private Set<String> getFrontendToolNames(RunAgentInput input) {
        Set<String> names = new HashSet<>();
        List<Tool> tools = input.tools();
        if (tools != null) {
            for (Tool tool : tools) {
                names.add(tool.name());
            }
        }
        return names;
    }

    /**
     * Re-invokes the model via .call() WITH tool callbacks. Spring AI's
     * built-in tool execution loop handles all iterations. Tool AG-UI events
     * are emitted via the wrapper callbacks.
     *
     * <p>Internal tool execution is left ENABLED here (unlike Phase 1) so
     * Spring AI's loop can execute backend tools. Frontend tools (injected
     * by the CopilotKit runtime but unknown to this agent) are handled by
     * the {@code LenientToolCallbackResolver} in
     * {@link BoundedToolCallingManagerConfig}, which returns a placeholder
     * callback instead of crashing.
     */
    private void callWithTools(
            RunAgentInput input, String userContent, String messageId,
            AssistantMessageDraft assistantMessage, List<Event> deferredEvents,
            AgentSubscriber subscriber) {

        ChatClient.ChatClientRequestSpec request = buildBaseRequest(
                input, userContent, false);

        // Wrap each tool callback to emit AG-UI events when invoked
        if (!toolCallbacks.isEmpty()) {
            List<ToolCallback> wrapped = new ArrayList<>();
            for (ToolCallback cb : toolCallbacks) {
                wrapped.add(new AgUiToolCallbackWrapper(
                        cb, messageId, deferredEvents));
            }
            request = request.toolCallbacks(wrapped);
        }

        ChatResponse response = request.call().chatResponse();

        String text = response != null
                ? response.getResult().getOutput().getText()
                : null;
        if (StringUtils.hasText(text)) {
            this.emitEvent(textMessageContentEvent(messageId, text), subscriber);
            assistantMessage.setContent(text);
        }
    }

    /**
     * Builds a base ChatClient request with system prompt and the full
     * conversation history converted from AG-UI messages to Spring AI messages.
     *
     * <p>Including the full history (not just the latest user message) is
     * essential for multi-turn conversations, especially HITL flows where
     * the CopilotKit runtime re-invokes the agent with tool result messages.
     * Without the full history, the LLM (or aimock fixture matcher) would
     * not see the tool result and would repeat the tool call instead of
     * producing a follow-up text response.
     *
     * @param disableInternalToolExecution when {@code true}, sets
     *        {@code internalToolExecutionEnabled=false} on the request
     *        options. This prevents Spring AI's model layer from
     *        auto-executing tool calls through the global
     *        {@link org.springframework.ai.model.tool.ToolCallingManager}.
     *        Used by the streaming path (Phase 1) so that tool_calls in
     *        the stream are detected but not executed — execution happens
     *        in Phase 2 via {@code .call()} with explicit tool callbacks.
     */
    private ChatClient.ChatClientRequestSpec buildBaseRequest(
            RunAgentInput input, String userContent,
            boolean disableInternalToolExecution) {

        // Check if the INPUT messages (not the persistent singleton messages)
        // contain tool results. If so, we need to send the full conversation
        // history so aimock (and the LLM) can see the tool result and produce
        // a follow-up text response instead of repeating the tool call. This
        // is essential for HITL re-invocation where the CopilotKit runtime
        // sends back the tool result from the frontend handler.
        List<com.agui.community.core.message.Message> inputMessages = input.messages();
        boolean hasToolResults = inputMessages != null && inputMessages.stream()
                .anyMatch(m -> m != null && m.role() == Role.TOOL);

        ChatClient.ChatClientRequestSpec request;
        if (hasToolResults) {
            List<Message> springMessages = convertMessages(inputMessages);
            request = chatClient.prompt(new Prompt(springMessages))
                    .system(systemMessage);
        } else {
            request = chatClient.prompt(
                    Prompt.builder().content(userContent).build())
                    .system(systemMessage);
        }

        if (disableInternalToolExecution) {
            request = ShowcaseChatClients.withoutToolExecution(request);
        }

        if (chatMemory != null) {
            request.advisors(MessageChatMemoryAdvisor.builder(chatMemory).build());
            request.advisors(a -> a.param(
                    ChatMemory.CONVERSATION_ID, input.threadId()));
        }

        return request;
    }

    /**
     * Converts AG-UI messages to Spring AI messages. This preserves the full
     * conversation history including assistant messages with tool calls and
     * tool result messages, which is essential for aimock fixture matching
     * (hasToolResult) and for LLMs to understand the conversation context.
     */
    private List<Message> convertMessages(List<com.agui.community.core.message.Message> aguiMessages) {
        List<Message> result = new ArrayList<>();
        if (aguiMessages == null) return result;

        for (com.agui.community.core.message.Message msg : aguiMessages) {
            if (msg == null) continue;
            Role role = msg.role();
            if (role == null) continue;

            switch (role) {
                case USER -> {
                    String content = msg.content();
                    if (StringUtils.hasText(content)) {
                        result.add(new org.springframework.ai.chat.messages.UserMessage(content));
                    }
                }
                case ASSISTANT -> {
                    if (msg instanceof AssistantMessage am) {
                        List<org.springframework.ai.chat.messages.AssistantMessage.ToolCall> springToolCalls
                                = new ArrayList<>();
                        if (am.toolCalls() != null) {
                            for (ToolCall tc : am.toolCalls()) {
                                springToolCalls.add(
                                    new org.springframework.ai.chat.messages.AssistantMessage.ToolCall(
                                        tc.id(),
                                        tc.type() != null ? tc.type() : "function",
                                        tc.function() != null ? tc.function().name() : "",
                                        tc.function() != null ? tc.function().arguments() : "{}"));
                            }
                        }
                        String content = am.content() != null ? am.content() : "";
                        result.add(org.springframework.ai.chat.messages.AssistantMessage.builder()
                                .content(content)
                                .toolCalls(springToolCalls)
                                .build());
                    }
                }
                case TOOL -> {
                    if (msg instanceof ToolMessage tm) {
                        String toolCallId = tm.toolCallId();
                        String content = tm.content() != null ? tm.content() : "";
                        // Spring AI uses ToolResponseMessage with ToolResponse entries
                        var response = new ToolResponseMessage.ToolResponse(
                                toolCallId != null ? toolCallId : "",
                                "",  // name not available on ToolMessage
                                content);
                        result.add(ToolResponseMessage.builder().responses(List.of(response)).build());
                    }
                }
                default -> {
                    // system, developer messages — skip (system is set separately)
                }
            }
        }
        return result;
    }

    /**
     * Wraps a Spring AI ToolCallback to emit AG-UI tool call events when
     * the tool is invoked during .call()'s internal tool execution loop.
     */
    static class AgUiToolCallbackWrapper implements ToolCallback {
        private final ToolCallback delegate;
        private final String parentMessageId;
        private final List<Event> deferredEvents;

        AgUiToolCallbackWrapper(ToolCallback delegate, String parentMessageId,
                                List<Event> deferredEvents) {
            this.delegate = delegate;
            this.parentMessageId = parentMessageId;
            this.deferredEvents = deferredEvents;
        }

        @Override
        public org.springframework.ai.tool.definition.ToolDefinition getToolDefinition() {
            return delegate.getToolDefinition();
        }

        @Override
        public String call(String toolInput) {
            return call(toolInput, null);
        }

        @Override
        public String call(String toolInput,
                           org.springframework.ai.chat.model.ToolContext toolContext) {
            String result = delegate.call(toolInput, toolContext);

            String toolCallId = UUID.randomUUID().toString();
            String toolName = delegate.getToolDefinition().name();

            deferredEvents.add(toolCallStartEvent(parentMessageId, toolName, toolCallId));
            deferredEvents.add(toolCallArgsEvent(toolInput, toolCallId));
            deferredEvents.add(toolCallEndEvent(toolCallId));
            // The tool result message MUST have its own unique messageId.
            // Reusing parentMessageId causes the React deduplicateMessages()
            // to overwrite the assistant message with the tool message (they
            // share the same id key in the Map), hiding the assistant text
            // from the DOM.
            String toolResultMessageId = UUID.randomUUID().toString();
            deferredEvents.add(toolCallResultEvent(
                    toolCallId, result, toolResultMessageId, Role.TOOL));

            return result;
        }
    }

    // -- Builder --

    public static Builder builder() {
        return new Builder();
    }

    public static class Builder {
        private String agentId;
        private ChatModel chatModel;
        private ChatMemory chatMemory;
        private String systemMessage;
        private final List<ToolCallback> toolCallbacks = new ArrayList<>();

        public Builder agentId(String agentId) {
            this.agentId = agentId;
            return this;
        }

        public Builder chatModel(ChatModel chatModel) {
            this.chatModel = chatModel;
            return this;
        }

        public Builder chatMemory(ChatMemory chatMemory) {
            this.chatMemory = chatMemory;
            return this;
        }

        public Builder systemMessage(String systemMessage) {
            this.systemMessage = systemMessage;
            return this;
        }

        public Builder toolCallback(ToolCallback toolCallback) {
            this.toolCallbacks.add(toolCallback);
            return this;
        }

        public Builder toolCallbacks(List<ToolCallback> toolCallbacks) {
            this.toolCallbacks.addAll(toolCallbacks);
            return this;
        }

        public StreamingToolAgent build() {
            if (agentId == null) {
                throw new IllegalArgumentException("agentId is required");
            }
            if (chatModel == null) {
                throw new IllegalArgumentException("chatModel is required");
            }
            if (systemMessage == null) {
                throw new IllegalArgumentException("systemMessage is required");
            }
            return new StreamingToolAgent(this);
        }
    }
}
