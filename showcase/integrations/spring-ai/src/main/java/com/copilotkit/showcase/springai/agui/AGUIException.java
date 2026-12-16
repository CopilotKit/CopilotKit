package com.copilotkit.showcase.springai.agui;

/** Checked error raised by an agent before it has produced any output. */
public class AGUIException extends Exception {
    public AGUIException(String message) {
        super(message);
    }
}
