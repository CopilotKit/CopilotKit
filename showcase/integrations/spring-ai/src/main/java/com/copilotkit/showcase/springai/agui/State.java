package com.copilotkit.showcase.springai.agui;

import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Mutable shared-state map for one run. The AG-UI input carries state as a
 * plain JSON object; {@link #from(Object)} copies it into a mutable map so the
 * agent's tools can update it and emit a {@code STATE_SNAPSHOT}.
 */
public class State {

    private final Map<String, Object> stateMap;

    public State() {
        this(new HashMap<>());
    }

    public State(final Map<String, Object> stateMap) {
        this.stateMap = stateMap;
    }

    /** Copies an AG-UI input state (a JSON object, or null) into a new mutable State. */
    public static State from(final Object state) {
        Map<String, Object> copy = new LinkedHashMap<>();
        if (state instanceof Map<?, ?> map) {
            map.forEach((k, v) -> copy.put(String.valueOf(k), v));
        } else if (state instanceof State s) {
            copy.putAll(s.getState());
        }
        return new State(copy);
    }

    public void set(final String key, final Object value) {
        this.stateMap.put(key, value);
    }

    public Map<String, Object> getState() {
        return this.stateMap;
    }

    public Object get(final String key) {
        return this.stateMap.get(key);
    }

    @Override
    public String toString() {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, Object> entry : stateMap.entrySet()) {
            if (!sb.isEmpty()) {
                sb.append("\n");
            }
            sb.append(entry.getKey()).append(": ").append(entry.getValue());
        }
        return sb.toString();
    }
}
