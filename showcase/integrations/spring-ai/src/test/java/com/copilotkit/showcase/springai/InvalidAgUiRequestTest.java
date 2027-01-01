package com.copilotkit.showcase.springai;

import com.copilotkit.showcase.springai.agui.AgUiService;
import com.copilotkit.showcase.springai.agui.InvalidAgUiRequestAdvice;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * A malformed AG-UI body is a client error (400), also when the CVDIAG
 * catch-all advice is active. Other exceptions, including other
 * IllegalArgumentExceptions, keep returning 500.
 */
class InvalidAgUiRequestTest {

    @RestController
    static class FailingController {
        @PostMapping("/internal-error")
        String fail() {
            throw new IllegalArgumentException("internal bug, not a bad request");
        }
    }

    private final MockMvc mvc = MockMvcBuilders
            .standaloneSetup(new ByocHashbrownController(new AgUiService(), mock(ChatModel.class)),
                    new AgentConfigController(new AgUiService(), mock(ChatModel.class),
                            new com.fasterxml.jackson.databind.ObjectMapper()),
                    new FailingController())
            // Same order as in the app: the 400 advice runs before the
            // CVDIAG catch-all, which would otherwise answer 500.
            .setControllerAdvice(new CvdiagExceptionAdvice(), new InvalidAgUiRequestAdvice())
            .build();

    @Test
    void malformedJsonIs400() throws Exception {
        mvc.perform(post("/byoc-hashbrown/run").contentType(MediaType.APPLICATION_JSON).content("{"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void malformedJsonOnAgentConfigIs400() throws Exception {
        // AgentConfigController also reads forwardedProps from the raw body;
        // the AG-UI parse must run first so this is a 400, not a 500.
        mvc.perform(post("/agent-config/run").contentType(MediaType.APPLICATION_JSON).content("{"))
                .andExpect(status().isBadRequest());
    }

    private static final String VALID_BODY =
            "{\"threadId\":\"t1\",\"runId\":\"r1\",\"messages\":[],\"tools\":[],\"context\":[]}";

    @Test
    void trailingTokensAfterAValidBodyAre400() throws Exception {
        for (String path : new String[] {"/byoc-hashbrown/run", "/agent-config/run"}) {
            mvc.perform(post(path).contentType(MediaType.APPLICATION_JSON).content(VALID_BODY + " junk"))
                    .andExpect(status().isBadRequest());
            mvc.perform(post(path).contentType(MediaType.APPLICATION_JSON).content(VALID_BODY + "{}"))
                    .andExpect(status().isBadRequest());
        }
    }

    @Test
    void nonObjectBodyIs400() throws Exception {
        mvc.perform(post("/byoc-hashbrown/run").contentType(MediaType.APPLICATION_JSON).content("[1]"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void otherIllegalArgumentExceptionStays500() throws Exception {
        mvc.perform(post("/internal-error")).andExpect(status().isInternalServerError());
    }
}
