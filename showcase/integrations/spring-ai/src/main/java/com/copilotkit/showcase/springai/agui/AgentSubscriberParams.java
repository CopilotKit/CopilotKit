package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.message.Message;

import java.util.List;

/** Context passed to {@link AgentSubscriber} when a run ends. */
public record AgentSubscriberParams(List<Message> messages, State state, LocalAgent agent,
                                    RunAgentInput input) {
}
