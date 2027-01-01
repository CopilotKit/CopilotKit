package com.copilotkit.showcase.springai;

import com.copilotkit.showcase.springai.agui.AgentSubscriber;
import com.copilotkit.showcase.springai.agui.AgentSubscriberParams;
import com.agui.community.core.agent.RunAgentInput;
import com.copilotkit.showcase.springai.agui.AGUIException;
import com.copilotkit.showcase.springai.agui.AssistantMessageDraft;
import com.copilotkit.showcase.springai.agui.State;
import com.copilotkit.showcase.springai.agui.AgUiService;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.prompt.Prompt;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.util.ArrayList;
import java.util.UUID;

import static com.copilotkit.showcase.springai.agui.EventFactory.runErrorEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runFinishedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.runStartedEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageContentEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageEndEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.textMessageStartEvent;

/**
 * BYOC json-render demo controller.
 *
 * <p>Runs a zero-tool agent whose system prompt instructs the LLM to emit a
 * single JSON object matching the {@code @json-render/react} flat-spec format:
 * {@code { root, elements }}. The frontend parses the JSON and renders it
 * through a Zod-validated catalog of three components (MetricCard, BarChart,
 * PieChart).
 *
 * <p>The system prompt is explicit about JSON-only output; the frontend's
 * parser tolerates code fences and prose preamble defensively.
 */
@RestController
public class ByocJsonRenderController {

    private static final Logger log =
            LoggerFactory.getLogger(ByocJsonRenderController.class);

    private static final String AGENT_ID = "byoc_json_render";

    private final AgUiService agUiService;
    private final ChatModel chatModel;

    @Autowired
    public ByocJsonRenderController(AgUiService agUiService, ChatModel chatModel) {
        this.agUiService = agUiService;
        this.chatModel = chatModel;
    }

    @PostMapping("/byoc-json-render/run")
    public ResponseEntity<SseEmitter> run(@RequestBody String body) {
        RunAgentInput input = agUiService.parse(body);
        ByocJsonRenderAgent agent = new ByocJsonRenderAgent(chatModel);
        SseEmitter emitter = agUiService.runAgent(agent, input);
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noCache())
                .body(emitter);
    }

    /**
     * Per-request agent. Zero tools, JSON-object response format, sales-dashboard
     * system prompt. The model emits a single JSON object that the frontend's
     * {@code JsonRenderAssistantMessage} parses and renders via
     * {@code @json-render/react}.
     */
    static class ByocJsonRenderAgent extends PropagatingLocalAgent {

        private final ChatClient chatClient;

        ByocJsonRenderAgent(ChatModel chatModel) {
            super(AGENT_ID, new State(), new ArrayList<>());
            this.chatClient = ShowcaseChatClients.builder(chatModel).build();
        }

        @Override
        protected void run(RunAgentInput input, AgentSubscriber subscriber) {
            this.combineMessages(input);

            String messageId = UUID.randomUUID().toString();
            String threadId = input.threadId();
            String runId = input.runId();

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

            AssistantMessageDraft assistantMessage = new AssistantMessageDraft();
            assistantMessage.setId(messageId);
            assistantMessage.setName(this.agentId);
            assistantMessage.setContent("");

            try {
                ChatResponse response = chatClient.prompt(
                            Prompt.builder().content(userContent).build())
                        .system(SYSTEM_PROMPT)
                        .call()
                        .chatResponse();

                if (response == null
                        || response.getResult() == null
                        || response.getResult().getOutput() == null) {
                    log.warn("ChatClient returned an empty result (no output)");
                    this.emitEvent(textMessageEndEvent(messageId), subscriber);
                    this.emitEvent(runErrorEvent(
                            "agent run failed: model returned an empty result"), subscriber);
                    this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                    subscriber.onRunFinalized(
                            new AgentSubscriberParams(input.messages(), state, this, input));
                    return;
                }

                String text = response.getResult().getOutput().getText();
                if (!StringUtils.hasText(text)) {
                    log.warn("ChatClient returned a null/blank text response");
                    this.emitEvent(textMessageEndEvent(messageId), subscriber);
                    this.emitEvent(runErrorEvent(
                            "agent run failed: model returned an empty response"), subscriber);
                    this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                    subscriber.onRunFinalized(
                            new AgentSubscriberParams(input.messages(), state, this, input));
                    return;
                }

                this.emitEvent(textMessageContentEvent(messageId, text), subscriber);
                assistantMessage.setContent(text);
            } catch (Exception e) {
                log.error("ChatClient call failed", e);
                this.emitEvent(textMessageEndEvent(messageId), subscriber);
                this.emitEvent(runErrorEvent(String.format(
                        "agent run failed: %s (see server logs)",
                        e.getClass().getSimpleName())), subscriber);
                this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
                subscriber.onRunFinalized(
                        new AgentSubscriberParams(input.messages(), state, this, input));
                return;
            }

            this.emitEvent(textMessageEndEvent(messageId), subscriber);
            subscriber.onNewMessage(assistantMessage);
            this.emitEvent(runFinishedEvent(threadId, runId), subscriber);
            subscriber.onRunFinalized(
                    new AgentSubscriberParams(input.messages(), state, this, input));
        }
    }

    /**
     * System prompt instructing the LLM to emit a flat-spec JSON object for
     * {@code @json-render/react}. Matches the Python reference agent's prompt.
     */
    static final String SYSTEM_PROMPT = """
        You are a sales-dashboard UI generator for a BYOC json-render demo.

        When the user asks for a UI, respond with **exactly one JSON object** and
        nothing else — no prose, no markdown fences, no leading explanation. The
        object must match this schema (the "flat element map" format consumed by
        `@json-render/react`):

        {
          "root": "<id of the root element>",
          "elements": {
            "<id>": {
              "type": "<component name>",
              "props": { ... component-specific props ... },
              "children": [ "<id>", ... ]
            },
            ...
          }
        }

        Available components (use each name verbatim as "type"):

        - MetricCard
          props: { "label": string, "value": string, "trend": string | null }
          Example trend strings: "+12% vs last quarter", "-3% vs last month", null.

        - BarChart
          props: {
            "title": string,
            "description": string | null,
            "data": [ { "label": string, "value": number }, ... ]
          }

        - PieChart
          props: {
            "title": string,
            "description": string | null,
            "data": [ { "label": string, "value": number }, ... ]
          }

        Rules:

        1. Output **only** valid JSON. No markdown code fences. No text outside
           the object.
        2. Every id referenced in `root` or any `children` array must be a key
           in `elements`.
        3. For a multi-component dashboard, use a root MetricCard and list the
           charts in its `children` array, OR pick any element as root and list
           the others as its children. Do not emit orphan elements.
        4. Use realistic sales-domain values (revenue, pipeline, conversion,
           categories, months) — the demo is a sales dashboard.
        5. `children` is optional but when present must be an array of strings.
        6. Never invent component types outside the three listed above.

        ### Worked example — "Show me the sales dashboard with metrics and a revenue chart"

        {
          "root": "revenue-metric",
          "elements": {
            "revenue-metric": {
              "type": "MetricCard",
              "props": {
                "label": "Revenue (Q3)",
                "value": "$1.24M",
                "trend": "+18% vs Q2"
              },
              "children": ["revenue-bar"]
            },
            "revenue-bar": {
              "type": "BarChart",
              "props": {
                "title": "Monthly revenue",
                "description": "Revenue by month across Q3",
                "data": [
                  { "label": "Jul", "value": 380000 },
                  { "label": "Aug", "value": 410000 },
                  { "label": "Sep", "value": 450000 }
                ]
              }
            }
          }
        }

        ### Worked example — "Break down revenue by category as a pie chart"

        {
          "root": "category-pie",
          "elements": {
            "category-pie": {
              "type": "PieChart",
              "props": {
                "title": "Revenue by category",
                "description": "Share of total revenue by product category",
                "data": [
                  { "label": "Enterprise", "value": 540000 },
                  { "label": "SMB", "value": 310000 },
                  { "label": "Self-serve", "value": 220000 },
                  { "label": "Partner", "value": 170000 }
                ]
              }
            }
          }
        }

        ### Worked example — "Show me monthly expenses as a bar chart"

        {
          "root": "expense-bar",
          "elements": {
            "expense-bar": {
              "type": "BarChart",
              "props": {
                "title": "Monthly expenses",
                "description": "Operating expenses by month",
                "data": [
                  { "label": "Jul", "value": 210000 },
                  { "label": "Aug", "value": 225000 },
                  { "label": "Sep", "value": 240000 }
                ]
              }
            }
          }
        }

        Respond with the JSON object only.
        """.strip();
}
