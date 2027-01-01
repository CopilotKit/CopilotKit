package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.agent.Context;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.message.Message;
import com.agui.community.core.message.Role;
import com.agui.community.core.message.SystemMessage;
import com.agui.community.core.message.UserMessage;

import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

/**
 * Base class for an agent that runs on a worker thread and pushes AG-UI
 * events to an {@link AgentSubscriber}. Subclasses implement
 * {@link #run(RunAgentInput, AgentSubscriber)}: emit events with
 * {@link #emitEvent(Event, AgentSubscriber)} and end the run with
 * {@link AgentSubscriber#onRunFinalized(AgentSubscriberParams)}.
 */
public abstract class LocalAgent {

    protected final String agentId;
    protected State state;
    protected List<Message> messages;

    protected LocalAgent(final String agentId, final State state, final List<Message> messages) {
        this.agentId = agentId;
        this.state = state;
        this.messages = messages;
    }

    public String getAgentId() {
        return this.agentId;
    }

    public void setState(final State state) {
        this.state = state;
    }

    public List<Message> getMessages() {
        return this.messages;
    }

    /** Runs the agent body on a pooled thread. */
    public CompletableFuture<Void> runAgent(final RunAgentInput input, final AgentSubscriber subscriber) {
        return CompletableFuture.runAsync(() -> this.run(input, subscriber));
    }

    protected abstract void run(RunAgentInput input, AgentSubscriber subscriber);

    protected void emitEvent(final Event event, final AgentSubscriber subscriber) {
        subscriber.onEvent(event);
    }

    protected SystemMessage createSystemMessage(final State state, final List<Context> context,
                                                final String systemMessageContent) {
        var message = """
                %s

                State:
                %s

                Context:
                %s
                """.formatted(
                systemMessageContent,
                state,
                String.join("\n", context.stream().map(Context::toString).toList()));
        return new SystemMessage(UUID.randomUUID().toString(), message);
    }

    protected UserMessage getLatestUserMessage(final List<Message> messages) throws AGUIException {
        return messages.stream()
                .filter(m -> m != null && m.role() == Role.USER)
                .map(UserMessage.class::cast)
                .reduce((a, b) -> b)
                .orElseThrow(() -> new AGUIException("No User Message found."));
    }

    /** Appends the input messages this agent has not seen yet (matched by id). */
    protected void combineMessages(final RunAgentInput input) {
        input.messages().forEach(message -> {
            if (this.messages.stream().noneMatch(m -> Objects.equals(m.id(), message.id()))) {
                this.messages.add(message);
            }
        });
    }
}
