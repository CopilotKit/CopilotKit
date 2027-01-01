package com.copilotkit.showcase.springai;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.message.Role;
import com.copilotkit.showcase.springai.agui.AgUiService;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.TestPropertySource;

import static com.copilotkit.showcase.springai.agui.EventFactory.runErrorEvent;
import static com.copilotkit.showcase.springai.agui.EventFactory.toolCallResultEvent;
import static org.assertj.core.api.Assertions.assertThat;

/**
 * Wire-shape contract for the events the showcase streams, checked against the
 * application context (the same {@link AgUiService} bean the SSE controllers use).
 *
 * <p>The AG-UI protocol's {@code RunErrorEventSchema} (see {@code @ag-ui/core})
 * requires the human-readable text in a <b>required {@code message} field</b>.
 * The older AG-UI Java SDK wrote it as {@code error}, and the CopilotKit
 * frontend's zod decode then failed. The current SDK's serializer writes
 * {@code message}; this test keeps it that way.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.NONE,
        // Satisfy OpenAiApiKeyValidator's @PostConstruct check; no network is
        // performed (no web server, no chat calls).
        properties = "spring.ai.openai.api-key=test-key-not-used")
@TestPropertySource(properties = "OPENAI_API_KEY=test-key-not-used")
class RunErrorEventWireShapeTest {

    @Autowired
    private AgUiService agUiService;

    @Autowired
    private ObjectMapper objectMapper;

    @Test
    void runErrorEventSerializesProtocolRequiredMessageField() throws Exception {
        String json = agUiService.serialize(
                runErrorEvent("agent run failed: boom (see server logs)"));
        JsonNode node = objectMapper.readTree(json);

        assertThat(node.path("type").asText())
                .as("type discriminator")
                .isEqualTo("RUN_ERROR");
        assertThat(node.path("message").asText())
                .as("protocol-required `message` field present (RunErrorEventSchema)")
                .isEqualTo("agent run failed: boom (see server logs)");
        assertThat(node.has("error"))
                .as("no stray `error` field on the wire")
                .isFalse();
    }

    @Test
    void toolCallResultEventCarriesRoleAndOwnMessageId() throws Exception {
        String json = agUiService.serialize(
                toolCallResultEvent("tc-1", "ok", "msg-tool-1", Role.TOOL));
        JsonNode node = objectMapper.readTree(json);

        assertThat(node.path("type").asText()).isEqualTo("TOOL_CALL_RESULT");
        assertThat(node.path("toolCallId").asText()).isEqualTo("tc-1");
        assertThat(node.path("messageId").asText()).isEqualTo("msg-tool-1");
        assertThat(node.path("role").asText()).isEqualTo("tool");
        assertThat(node.path("content").asText()).isEqualTo("ok");
    }

    @Test
    void parseDropsUnsupportedRolesAndFlattensArrayContent() {
        String body = """
                {"threadId":"t1","runId":"r1","state":{"notes":[]},
                 "messages":[
                   {"id":"a1","role":"activity","content":"ignored"},
                   {"id":"u1","role":"user","content":[{"type":"text","text":"hello"}]}
                 ],
                 "tools":[{"name":"frontend_tool"}],
                 "context":[],"forwardedProps":{}}
                """;
        RunAgentInput input = agUiService.parse(body);

        assertThat(input.messages()).hasSize(1);
        assertThat(input.messages().get(0).role()).isEqualTo(Role.USER);
        assertThat(input.messages().get(0).content()).isEqualTo("hello");
        assertThat(input.tools()).hasSize(1);
        assertThat(input.tools().get(0).name()).isEqualTo("frontend_tool");
    }

    @Test
    void tolerantDeserializationIsApplied() {
        assertThat(objectMapper.isEnabled(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES))
                .as("FAIL_ON_UNKNOWN_PROPERTIES must be disabled on the application ObjectMapper")
                .isFalse();
        assertThat(objectMapper.isEnabled(DeserializationFeature.FAIL_ON_INVALID_SUBTYPE))
                .as("FAIL_ON_INVALID_SUBTYPE must be disabled on the application ObjectMapper")
                .isFalse();
    }
}
