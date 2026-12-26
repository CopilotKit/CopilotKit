package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.event.RunErrorEvent;
import com.agui.community.core.event.RunFinishedEvent;
import com.agui.community.core.event.RunStartedEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.agui.community.core.event.TextMessageContentEvent;
import com.agui.community.core.event.TextMessageEndEvent;
import com.agui.community.core.event.TextMessageStartEvent;
import com.agui.community.core.event.ToolCallArgsEvent;
import com.agui.community.core.event.ToolCallEndEvent;
import com.agui.community.core.event.ToolCallResultEvent;
import com.agui.community.core.event.ToolCallStartEvent;
import com.agui.community.core.message.Role;

import java.util.LinkedHashMap;

/**
 * Static helpers that build AG-UI events. The argument order matches the
 * helpers the showcase agents were written against.
 */
public final class EventFactory {

    private EventFactory() {
    }

    public static RunStartedEvent runStartedEvent(final String threadId, final String runId) {
        return new RunStartedEvent(threadId, runId);
    }

    public static RunFinishedEvent runFinishedEvent(final String threadId, final String runId) {
        return new RunFinishedEvent(threadId, runId);
    }

    public static RunErrorEvent runErrorEvent(final String message) {
        return new RunErrorEvent(message);
    }

    public static TextMessageStartEvent textMessageStartEvent(final String messageId, final String role) {
        return new TextMessageStartEvent(messageId, Role.fromValue(role));
    }

    public static TextMessageContentEvent textMessageContentEvent(final String messageId, final String delta) {
        return new TextMessageContentEvent(messageId, delta);
    }

    public static TextMessageEndEvent textMessageEndEvent(final String messageId) {
        return new TextMessageEndEvent(messageId);
    }

    public static ToolCallStartEvent toolCallStartEvent(final String parentMessageId, final String name,
                                                        final String toolCallId) {
        return new ToolCallStartEvent(toolCallId, name, parentMessageId, null, null);
    }

    public static ToolCallArgsEvent toolCallArgsEvent(final String arguments, final String toolCallId) {
        return new ToolCallArgsEvent(toolCallId, arguments);
    }

    public static ToolCallEndEvent toolCallEndEvent(final String toolCallId) {
        return new ToolCallEndEvent(toolCallId);
    }

    public static ToolCallResultEvent toolCallResultEvent(final String toolCallId, final String content,
                                                          final String messageId, final Role role) {
        return new ToolCallResultEvent(messageId, toolCallId, content, role, null, null);
    }

    public static StateSnapshotEvent stateSnapshotEvent(final State state) {
        // Snapshot a copy so later tool calls in the same run cannot change an
        // event that is already queued.
        return new StateSnapshotEvent(new LinkedHashMap<>(state.getState()));
    }
}
