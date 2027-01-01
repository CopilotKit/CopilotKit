package com.copilotkit.showcase.springai;

import com.agui.community.core.agent.RunAgentInput;
import com.copilotkit.showcase.springai.agui.AgUiService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.util.Map;

@RestController
public class AgentController {

    private final AgUiService agUiService;
    private final StreamingToolAgent agent;

    @Autowired
    public AgentController(AgUiService agUiService, StreamingToolAgent agent) {
        this.agUiService = agUiService;
        this.agent = agent;
    }

    @PostMapping("/")
    public ResponseEntity<SseEmitter> run(@RequestBody String body) {
        RunAgentInput input = agUiService.parse(body);
        SseEmitter emitter = agUiService.runAgent(agent, input);
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noCache())
                .body(emitter);
    }

    @GetMapping("/health")
    public ResponseEntity<Map<String, String>> health() {
        return ResponseEntity.ok(Map.of("status", "ok"));
    }

    @GetMapping("/ok")
    public ResponseEntity<String> ok() {
        return ResponseEntity.ok("ok");
    }
}
