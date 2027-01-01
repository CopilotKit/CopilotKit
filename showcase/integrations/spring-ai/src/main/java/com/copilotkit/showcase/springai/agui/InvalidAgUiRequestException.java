package com.copilotkit.showcase.springai.agui;

/**
 * The request body is not a valid AG-UI {@code RunAgentInput} (malformed JSON
 * or a shape the SDK cannot read). Mapped to HTTP 400 by
 * {@link InvalidAgUiRequestAdvice}; other errors keep their own status.
 */
public class InvalidAgUiRequestException extends RuntimeException {
    public InvalidAgUiRequestException(String message, Throwable cause) {
        super(message, cause);
    }
}
