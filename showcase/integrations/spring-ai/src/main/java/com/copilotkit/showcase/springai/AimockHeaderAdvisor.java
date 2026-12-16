package com.copilotkit.showcase.springai;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisor;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;
import org.springframework.ai.chat.client.advisor.api.StreamAdvisor;
import org.springframework.ai.chat.client.advisor.api.StreamAdvisorChain;
import org.springframework.ai.chat.prompt.ChatOptions;
import org.springframework.ai.openai.OpenAiChatOptions;
import org.springframework.core.Ordered;
import reactor.core.publisher.Flux;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Puts the inbound {@code x-*} headers ({@link AimockHeaderContext}) on the
 * request itself, as {@link OpenAiChatOptions#getCustomHeaders() custom headers}.
 *
 * <p>Spring AI 2's OpenAI model uses the async {@code openai-java} client, which
 * prepares requests on {@code ForkJoinPool.commonPool()} threads. Those pooled
 * threads keep whatever {@link AimockHeaderContext} value they inherited when
 * they were created, so reading the thread-local at send time can return an
 * earlier request's {@code x-aimock-context}. This advisor reads the context
 * while it is still on the agent thread (where {@link PropagatingLocalAgent}
 * bound it) and carries it with the request.
 */
final class AimockHeaderAdvisor implements CallAdvisor, StreamAdvisor {

    private static final Logger log = LoggerFactory.getLogger(AimockHeaderAdvisor.class);

    static final AimockHeaderAdvisor INSTANCE = new AimockHeaderAdvisor();

    private AimockHeaderAdvisor() {
    }

    @Override
    public String getName() {
        return "AimockHeaderAdvisor";
    }

    @Override
    public int getOrder() {
        return Ordered.HIGHEST_PRECEDENCE;
    }

    @Override
    public ChatClientResponse adviseCall(ChatClientRequest request, CallAdvisorChain chain) {
        return chain.nextCall(withHeaders(request, AimockHeaderContext.capture()));
    }

    @Override
    public Flux<ChatClientResponse> adviseStream(ChatClientRequest request, StreamAdvisorChain chain) {
        return chain.nextStream(withHeaders(request, AimockHeaderContext.capture()));
    }

    static ChatClientRequest withHeaders(ChatClientRequest request, Map<String, String> headers) {
        ChatOptions options = request.prompt().getOptions();
        if (!(options instanceof OpenAiChatOptions openAi)) {
            if (headers != null && !headers.isEmpty()) {
                log.warn("Cannot forward x-* headers: chat options are {}",
                        options == null ? "null" : options.getClass().getName());
            }
            return request;
        }
        Map<String, String> merged = new LinkedHashMap<>();
        if (openAi.getCustomHeaders() != null) {
            merged.putAll(openAi.getCustomHeaders());
        }
        // Always set the per-request x-* headers, even when empty, so the
        // outbound interceptor knows they came from this request.
        merged.keySet().removeIf(k -> k.toLowerCase(java.util.Locale.ROOT).startsWith("x-"));
        if (headers != null) {
            merged.putAll(headers);
        }
        merged.put(OpenAiHttpClientConfig.FORWARDED_MARKER, "1");
        OpenAiChatOptions updated = openAi.mutate().customHeaders(merged).build();
        return request.mutate()
                .prompt(request.prompt().mutate().chatOptions(updated).build())
                .build();
    }
}
