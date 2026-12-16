package com.copilotkit.showcase.springai;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import okhttp3.Interceptor;
import okhttp3.Request;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.openai.http.okhttp.OpenAiHttpClientBuilderCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import reactor.core.scheduler.Schedulers;

import java.util.Map;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Forwards the inbound {@code x-*} headers (for example {@code x-aimock-context},
 * {@code x-test-id}) onto the outbound OpenAI calls.
 *
 * <p>Since Spring AI 2, {@code spring-ai-openai} talks to the API through the
 * official {@code openai-java} client on OkHttp, not through Spring's
 * {@code RestClient} / {@code WebClient}. So the {@link AimockHeaderRequestInterceptor}
 * and the {@link WebClientConfig} filter no longer see LLM calls. This OkHttp
 * interceptor does the same job for the chat model: it reads
 * {@link AimockHeaderContext} (bound on the agent thread by
 * {@link PropagatingLocalAgent}) and applies the same CVDIAG gating rule.
 *
 * <p>Streaming calls do not run on the agent thread: Spring AI moves them to
 * pooled Reactor scheduler threads, and async OkHttp calls run on pooled
 * dispatcher threads. A pooled thread keeps whatever {@link AimockHeaderContext}
 * value it inherited when it was created, so a later request would send an
 * earlier request's headers. A Reactor schedule hook and
 * {@link ContextPropagatingExecutor} capture the context on the thread that
 * schedules the work and bind exactly that context while the work runs.
 *
 * <p>It also sends {@code Connection: close} and keeps no idle connections,
 * matching the "no pooled sockets" rule the showcase already uses for its other
 * HTTP clients (see {@code entrypoint.sh}).
 */
@Configuration
public class OpenAiHttpClientConfig {

    private static final Logger log = LoggerFactory.getLogger(OpenAiHttpClientConfig.class);

    private static final String SCHEDULE_HOOK_KEY = "copilotkit-aimock-header-context";

    @PostConstruct
    void installReactorScheduleHook() {
        Schedulers.onScheduleHook(SCHEDULE_HOOK_KEY, OpenAiHttpClientConfig::withCallerContext);
    }

    @PreDestroy
    void removeReactorScheduleHook() {
        Schedulers.resetOnScheduleHook(SCHEDULE_HOOK_KEY);
    }

    /** Wraps a task so it runs with the {@link AimockHeaderContext} of the thread that created it. */
    static Runnable withCallerContext(Runnable task) {
        Map<String, String> captured = AimockHeaderContext.capture();
        return () -> {
            Map<String, String> previous = AimockHeaderContext.get();
            bind(captured);
            try {
                task.run();
            } finally {
                bind(previous);
            }
        };
    }

    private static void bind(Map<String, String> headers) {
        if (headers == null || headers.isEmpty()) {
            AimockHeaderContext.clear();
        } else {
            AimockHeaderContext.set(headers);
        }
    }

    @Bean
    public OpenAiHttpClientBuilderCustomizer aimockHeaderOpenAiCustomizer() {
        return builder -> builder
                .maxIdleConnections(0)
                .keepAliveDuration(java.time.Duration.ofSeconds(1))
                .dispatcherExecutorService(new ContextPropagatingExecutor())
                .interceptor(aimockHeaderInterceptor());
    }

    /**
     * Set by {@link AimockHeaderAdvisor} when it has already put this
     * request's x-* headers on the request. Not sent upstream.
     */
    static final String FORWARDED_MARKER = "Copilotkit-Headers-Forwarded";

    static Interceptor aimockHeaderInterceptor() {
        return chain -> {
            Request request = chain.request();
            Request.Builder out = request.newBuilder()
                    .removeHeader(FORWARDED_MARKER)
                    .header("Connection", "close");
            Map<String, String> headers;
            if (request.header(FORWARDED_MARKER) != null) {
                // ChatClient path: the advisor already attached this request's
                // x-* headers; read them back for the CVDIAG gate.
                headers = new java.util.HashMap<>();
                for (String name : request.headers().names()) {
                    String lower = name.toLowerCase(java.util.Locale.ROOT);
                    if (lower.startsWith("x-")) {
                        headers.put(lower, request.header(name));
                    }
                }
            } else {
                // Direct ChatModel calls (no ChatClient advisor): these are
                // synchronous, so the thread-local is the caller's.
                headers = AimockHeaderContext.get();
                headers.forEach(out::header);
            }
            boolean diagnosticPresent = headers.containsKey(CvDiag.HEADER_DIAG_RUN_ID)
                    || headers.containsKey(CvDiag.HEADER_AIMOCK_CONTEXT);
            if (diagnosticPresent) {
                String hops = headers.get(CvDiag.HEADER_DIAG_HOPS);
                out.header(CvDiag.HEADER_DIAG_HOPS, CvDiag.appendHop(hops, "backend-spring-ai"));
                CvDiag.logOutbound(log, "backend-spring-ai", headers, CvDiag.hopCount(hops));
            }
            return chain.proceed(out.build());
        };
    }

    /**
     * OkHttp dispatcher executor (same shape as OkHttp's default) that carries
     * the caller's {@link AimockHeaderContext} onto the dispatcher thread.
     */
    static final class ContextPropagatingExecutor extends ThreadPoolExecutor {

        private static final AtomicInteger COUNTER = new AtomicInteger(1);

        ContextPropagatingExecutor() {
            super(0, Integer.MAX_VALUE, 60, TimeUnit.SECONDS, new SynchronousQueue<>(), r -> {
                Thread t = new Thread(r, "openai-okhttp-" + COUNTER.getAndIncrement());
                t.setDaemon(true);
                return t;
            });
        }

        @Override
        public void execute(Runnable command) {
            super.execute(withCallerContext(command));
        }
    }
}
