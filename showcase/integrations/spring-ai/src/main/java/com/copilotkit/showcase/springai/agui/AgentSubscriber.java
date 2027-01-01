package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.event.Event;
import com.agui.community.core.message.ToolCall;

/**
 * Receives the events of one agent run. {@link AgUiService} implements this to
 * write each event to the SSE stream and to close the stream when the run is
 * finalized or fails.
 */
public interface AgentSubscriber {

    void onEvent(Event event);

    void onRunFinalized(AgentSubscriberParams params);

    void onRunFailed(AgentSubscriberParams params, Throwable throwable);

    /** Bookkeeping hook for tool calls the agent produced. No-op by default. */
    default void onNewToolCall(ToolCall toolCall) {
    }

    /** Bookkeeping hook for the assistant message the agent produced. No-op by default. */
    default void onNewMessage(AssistantMessageDraft message) {
    }
}
