package com.copilotkit.showcase.springai;

import org.springframework.boot.EnvironmentPostProcessor;
import org.springframework.boot.SpringApplication;
import org.springframework.core.Ordered;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Makes sure the OpenAI base URL ends in {@code /v1} exactly once.
 *
 * <p>Spring AI 2 uses the official {@code openai-java} client, which appends
 * only {@code /chat/completions} to the base URL. Spring AI 1 appended
 * {@code /v1/chat/completions}, so the showcase convention is a host-only
 * {@code SPRING_AI_OPENAI_BASE_URL} (CI, docker-compose and entrypoint.sh all
 * pass e.g. {@code http://aimock:4010}). Spring Boot binds that environment
 * variable straight to {@code spring.ai.openai.base-url}, so a {@code /v1}
 * suffix in application.properties would be skipped. This post-processor runs
 * after all property sources are loaded and rewrites the resolved value:
 * host-only gets {@code /v1}; a URL that already ends in {@code /v1} is left
 * alone. {@link ReasoningController} reads the same property, so it gets the
 * same URL.
 */
public class OpenAiBaseUrlNormalizer implements EnvironmentPostProcessor, Ordered {

    static final String[] KEYS = {"spring.ai.openai.base-url", "spring.ai.openai.chat.base-url"};

    private static final String SOURCE_NAME = "copilotkitOpenAiBaseUrl";

    @Override
    public void postProcessEnvironment(ConfigurableEnvironment environment, SpringApplication application) {
        Map<String, Object> normalized = new LinkedHashMap<>();
        for (String key : KEYS) {
            String value = environment.getProperty(key);
            if (value != null && !value.isBlank()) {
                String fixed = normalize(value);
                if (!fixed.equals(value)) {
                    normalized.put(key, fixed);
                }
            }
        }
        if (!normalized.isEmpty()) {
            environment.getPropertySources().addFirst(new MapPropertySource(SOURCE_NAME, normalized));
        }
    }

    /** Returns {@code url} without trailing slashes and ending in {@code /v1} exactly once. */
    static String normalize(String url) {
        String trimmed = url.trim();
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed.endsWith("/v1") ? trimmed : trimmed + "/v1";
    }

    @Override
    public int getOrder() {
        // After config data (application.properties) and env vars are loaded.
        return Ordered.LOWEST_PRECEDENCE;
    }
}
