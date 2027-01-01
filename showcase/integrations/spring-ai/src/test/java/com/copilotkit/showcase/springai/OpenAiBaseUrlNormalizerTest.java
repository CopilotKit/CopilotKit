package com.copilotkit.showcase.springai;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Regression: Spring Boot binds SPRING_AI_OPENAI_BASE_URL straight to
 * spring.ai.openai.base-url, and the showcase passes a host-only value. Spring
 * AI 2's openai-java client appends only /chat/completions, so without
 * {@link OpenAiBaseUrlNormalizer} the call went to /chat/completions (404 on
 * the real API). Both host-only and /v1 inputs must call /v1/chat/completions.
 */
class OpenAiBaseUrlNormalizerTest {

    private static final String COMPLETION = """
            {"id":"c1","object":"chat.completion","created":1,"model":"stub",
             "choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],
             "usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}
            """;

    private HttpServer server;
    private final List<String> paths = new CopyOnWriteArrayList<>();

    @BeforeEach
    void startStub() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            paths.add(exchange.getRequestURI().getPath());
            exchange.getRequestBody().readAllBytes();
            boolean ok = exchange.getRequestURI().getPath().equals("/v1/chat/completions");
            byte[] body = (ok ? COMPLETION : "{\"error\":{\"message\":\"not found\"}}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(ok ? 200 : 404, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void stopStub() {
        server.stop(0);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "/", "/v1", "/v1/"})
    void modelCallGoesToV1ChatCompletions(String suffix) {
        String baseUrl = "http://127.0.0.1:" + server.getAddress().getPort() + suffix;
        try (ConfigurableApplicationContext context = new SpringApplicationBuilder(Application.class)
                .web(WebApplicationType.NONE)
                .run("--spring.ai.openai.base-url=" + baseUrl,
                        "--spring.ai.openai.api-key=test-key-not-used",
                        "--spring.ai.openai.chat.max-retries=0")) {
            String answer = context.getBean(ChatModel.class).call("hi");

            assertThat(answer).isEqualTo("ok");
            assertThat(paths).containsExactly("/v1/chat/completions");
            // ReasoningController reads the same property for its own WebClient.
            assertThat(context.getEnvironment().getProperty("spring.ai.openai.base-url"))
                    .isEqualTo("http://127.0.0.1:" + server.getAddress().getPort() + "/v1");
        }
    }

    @Test
    void normalizeAddsV1ExactlyOnce() {
        assertThat(OpenAiBaseUrlNormalizer.normalize("https://api.openai.com"))
                .isEqualTo("https://api.openai.com/v1");
        assertThat(OpenAiBaseUrlNormalizer.normalize("https://api.openai.com/v1"))
                .isEqualTo("https://api.openai.com/v1");
        assertThat(OpenAiBaseUrlNormalizer.normalize(" http://aimock:4010/ "))
                .isEqualTo("http://aimock:4010/v1");
    }
}
