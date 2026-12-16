/**
 * Small adapter layer between the showcase agents and the AG-UI Java SDK
 * ({@code com.agui.community.*}, published as {@code com.ag-ui.community:java-core}
 * and {@code ag-ui-spring-server-core}).
 *
 * <p>The showcase agents were first written against the older AG-UI Java SDK
 * (package {@code com.agui.*}): a {@code LocalAgent} base class that pushes
 * events into an {@code AgentSubscriber}, an {@code EventFactory} with static
 * helpers, a mutable {@code State} map and an {@code AgUiService} that bridges
 * the subscriber to a Spring MVC {@link org.springframework.web.servlet.mvc.method.annotation.SseEmitter}.
 * The current SDK replaced these with immutable records and a
 * {@code Flow.Publisher}-based {@code Agent}. This package keeps the same small
 * surface so the agents keep their control flow, while every type on the wire
 * (input, messages, events, serializer) now comes from the current SDK.
 */
package com.copilotkit.showcase.springai.agui;
