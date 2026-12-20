package com.copilotkit.showcase.springai.agui;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import java.util.Map;

/**
 * Returns HTTP 400 when an AG-UI request body cannot be parsed. Only
 * {@link InvalidAgUiRequestException} is handled here, so internal errors
 * (including other {@code IllegalArgumentException}s) still return 500.
 * Ordered first so the catch-all CVDIAG advice does not turn this into a 500.
 */
@RestControllerAdvice
@Order(Ordered.HIGHEST_PRECEDENCE)
public class InvalidAgUiRequestAdvice {

    @ExceptionHandler(InvalidAgUiRequestException.class)
    public ResponseEntity<Map<String, String>> onInvalidRequest(InvalidAgUiRequestException ex) {
        return ResponseEntity.status(HttpStatus.BAD_REQUEST)
                .body(Map.of("error", ex.getMessage()));
    }
}
