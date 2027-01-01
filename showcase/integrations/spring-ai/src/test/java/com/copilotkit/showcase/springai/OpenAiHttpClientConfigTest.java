package com.copilotkit.showcase.springai;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The OpenAI client (openai-java on OkHttp) runs streaming calls on pooled
 * dispatcher threads. Each call must see the x-* headers of the request that
 * started it, not the headers a pooled thread inherited earlier.
 */
class OpenAiHttpClientConfigTest {

    private final OpenAiHttpClientConfig.ContextPropagatingExecutor executor =
            new OpenAiHttpClientConfig.ContextPropagatingExecutor();

    @AfterEach
    void tearDown() {
        executor.shutdownNow();
        AimockHeaderContext.clear();
    }

    private Map<String, String> seenOnDispatcher() throws Exception {
        CompletableFuture<Map<String, String>> seen = new CompletableFuture<>();
        executor.execute(() -> seen.complete(AimockHeaderContext.get()));
        return seen.get(5, TimeUnit.SECONDS);
    }

    @Test
    void eachCallSeesTheContextOfTheThreadThatStartedIt() throws Exception {
        AimockHeaderContext.set(Map.of("x-aimock-context", "first"));
        assertThat(seenOnDispatcher()).containsEntry("x-aimock-context", "first");

        // Same (now idle, pooled) dispatcher thread, different request.
        AimockHeaderContext.set(Map.of("x-aimock-context", "second"));
        assertThat(seenOnDispatcher()).containsEntry("x-aimock-context", "second");

        // A request without x-* headers must not see a stale value.
        AimockHeaderContext.clear();
        assertThat(seenOnDispatcher()).isEmpty();
    }
}
