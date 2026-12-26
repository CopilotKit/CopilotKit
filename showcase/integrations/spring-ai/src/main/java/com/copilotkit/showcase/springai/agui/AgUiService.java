package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.serialization.Serializer;
import com.agui.community.spring.server.core.JacksonSerializer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.Iterator;
import java.util.Set;
import java.util.UUID;

/**
 * Parses AG-UI requests and streams a {@link LocalAgent}'s events as
 * Server-Sent Events.
 *
 * <p>Requests are read with the SDK's {@link JacksonSerializer} settings, after
 * a tolerant clean-up pass: the CopilotKit runtime also forwards messages with
 * roles the AG-UI 1.0 schema does not define for agent input (for example
 * {@code activity}); those are dropped instead of failing the whole request.
 * Events are written with the SDK's {@link JacksonSerializer}, so the wire
 * shape follows the AG-UI 1.0 schema.
 */
@Service
public class AgUiService {

    private static final Logger log = LoggerFactory.getLogger(AgUiService.class);

    private static final Set<String> KNOWN_ROLES =
            Set.of("developer", "system", "assistant", "user", "tool", "reasoning");

    // FAIL_ON_TRAILING_TOKENS: a body such as {...} junk is rejected (HTTP 400)
    // instead of being read as the first JSON value.
    private final ObjectMapper mapper = JacksonSerializer.configure(new ObjectMapper())
            .enable(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private final Serializer serializer = new JacksonSerializer();

    /** Parses a raw AG-UI request body into the SDK's {@link RunAgentInput}. */
    public RunAgentInput parse(final String body) {
        try {
            JsonNode root = mapper.readTree(body);
            if (!(root instanceof ObjectNode obj)) {
                throw new InvalidAgUiRequestException(
                        "Invalid AG-UI request: expected a JSON object", null);
            }
            clean(obj);
            return mapper.treeToValue(obj, RunAgentInput.class);
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new InvalidAgUiRequestException("Invalid AG-UI request: " + e.getOriginalMessage(), e);
        }
    }

    private static void clean(final ObjectNode root) {
        if (!root.hasNonNull("threadId")) {
            root.put("threadId", UUID.randomUUID().toString());
        }
        if (!root.hasNonNull("runId")) {
            root.put("runId", UUID.randomUUID().toString());
        }
        if (root.get("messages") instanceof ArrayNode messages) {
            int dropped = 0;
            for (Iterator<JsonNode> it = messages.elements(); it.hasNext(); ) {
                JsonNode m = it.next();
                if (!(m instanceof ObjectNode msg) || !KNOWN_ROLES.contains(msg.path("role").asText())) {
                    it.remove();
                    dropped++;
                    continue;
                }
                JsonNode content = msg.get("content");
                if (content instanceof ArrayNode parts) {
                    msg.put("content", textOf(parts));
                }
            }
            if (dropped > 0) {
                log.debug("Dropped {} AG-UI message(s) with an unsupported role", dropped);
            }
        }
        if (root.get("tools") instanceof ArrayNode tools) {
            for (JsonNode t : tools) {
                if (t instanceof ObjectNode tool) {
                    if (!tool.hasNonNull("description")) {
                        tool.put("description", "");
                    }
                    if (!tool.hasNonNull("parameters")) {
                        tool.putObject("parameters").put("type", "object");
                    }
                }
            }
        }
    }

    /** Joins the text parts of a multimodal content array. */
    private static String textOf(final ArrayNode parts) {
        StringBuilder sb = new StringBuilder();
        for (JsonNode part : parts) {
            if ("text".equals(part.path("type").asText()) && part.hasNonNull("text")) {
                if (!sb.isEmpty()) {
                    sb.append('\n');
                }
                sb.append(part.get("text").asText());
            }
        }
        return sb.toString();
    }

    /** Serializes one event with the SDK's AG-UI 1.0 wire shape. */
    public String serialize(final Event event) {
        return serializer.serialize(event);
    }

    /** Starts the agent and returns an emitter that streams its events. */
    public SseEmitter runAgent(final LocalAgent agent, final RunAgentInput input) {
        SseEmitter emitter = new SseEmitter(Long.MAX_VALUE);
        agent.runAgent(input, new AgentSubscriber() {
            @Override
            public void onEvent(Event event) {
                try {
                    // Spring 7 writes "data: " (with the space) itself.
                    emitter.send(SseEmitter.event().data(serialize(event)).build());
                } catch (IOException | IllegalStateException e) {
                    emitter.completeWithError(e);
                }
            }

            @Override
            public void onRunFinalized(AgentSubscriberParams params) {
                emitter.complete();
            }

            @Override
            public void onRunFailed(AgentSubscriberParams params, Throwable throwable) {
                emitter.completeWithError(throwable);
            }
        });
        return emitter;
    }
}
