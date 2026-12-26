package com.copilotkit.showcase.springai;

import io.micrometer.observation.ObservationRegistry;
import org.springframework.ai.chat.client.AdvisorParams;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.ToolCallingAdvisor;
import org.springframework.ai.chat.client.advisor.api.Advisor;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.model.tool.ToolCallingManager;
import org.springframework.stereotype.Component;

/**
 * Builds the {@link ChatClient}s the showcase agents use.
 *
 * <p>Since Spring AI 2, tools run in a {@link ToolCallingAdvisor} on the
 * {@link ChatClient}, not inside the chat model. {@code ChatClient.builder(chatModel)}
 * gives that advisor a fresh default {@link ToolCallingManager}, which would skip
 * the showcase's bounded, lenient manager (see
 * {@link BoundedToolCallingManagerConfig}). {@link #builder(ChatModel)} wires that
 * manager in instead.
 *
 * <p>Every client also gets {@link AimockHeaderAdvisor}, which forwards the
 * inbound {@code x-*} headers to the model call.
 *
 * <p>The agents are plain objects created per request, so the manager is kept
 * in a static field set when this bean is created. Beans that build agents at
 * start-up must depend on this bean (see {@link AgentConfig}).
 */
@Component
public class ShowcaseChatClients {

    private static volatile ToolCallingManager toolCallingManager;

    /**
     * Advertises tools to the model but never runs them. Used for a first
     * streaming pass that only detects tool calls.
     */
    private static final Advisor NO_EXECUTE_TOOL_ADVISOR = ToolCallingAdvisor.builder()
            .toolCallingManager(ToolCallingManager.builder().build())
            .toolExecutionEligibilityChecker(response -> false)
            .build();

    public ShowcaseChatClients(ToolCallingManager manager) {
        toolCallingManager = manager;
    }

    /** A ChatClient builder whose tool loop uses the showcase's ToolCallingManager. */
    public static ChatClient.Builder builder(ChatModel chatModel) {
        ToolCallingManager manager = toolCallingManager;
        ChatClient.Builder builder = manager == null
                ? ChatClient.builder(chatModel)
                : ChatClient.builder(chatModel, ObservationRegistry.NOOP, null, null,
                        ToolCallingAdvisor.builder().toolCallingManager(manager));
        // Carry the inbound x-* headers on each request (see AimockHeaderAdvisor).
        return builder.defaultAdvisors(AimockHeaderAdvisor.INSTANCE);
    }

    /**
     * Sends the request's tool definitions to the model but does not run any
     * tool call the model returns. Replaces Spring AI 1's
     * {@code internalToolExecutionEnabled(false)}.
     */
    public static ChatClient.ChatClientRequestSpec withoutToolExecution(
            ChatClient.ChatClientRequestSpec spec) {
        return spec
                .advisors(AdvisorParams.toolCallingAdvisorAutoRegister(false))
                .advisors(NO_EXECUTE_TOOL_ADVISOR);
    }
}
