package com.copilotkit.showcase.springai.agui;

import com.agui.community.core.message.AssistantMessage;
import com.agui.community.core.message.ToolCall;

import java.util.List;

/**
 * Mutable builder for the assistant message an agent assembles while it
 * streams. {@link #toMessage()} turns it into the SDK's immutable
 * {@link AssistantMessage}.
 */
public class AssistantMessageDraft {

    private String id;
    private String name;
    private String content;
    private List<ToolCall> toolCalls;

    public String getId() {
        return id;
    }

    public void setId(String id) {
        this.id = id;
    }

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
    }

    public String getContent() {
        return content;
    }

    public void setContent(String content) {
        this.content = content;
    }

    public List<ToolCall> getToolCalls() {
        return toolCalls;
    }

    public void setToolCalls(List<ToolCall> toolCalls) {
        this.toolCalls = toolCalls;
    }

    public AssistantMessage toMessage() {
        return new AssistantMessage(id, content, name, toolCalls == null ? null : List.copyOf(toolCalls));
    }
}
