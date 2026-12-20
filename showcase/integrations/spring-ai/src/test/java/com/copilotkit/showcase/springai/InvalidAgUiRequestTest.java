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
    void nonObjectBodyIs400() throws Exception {
        mvc.perform(post("/byoc-hashbrown/run").contentType(MediaType.APPLICATION_JSON).content("[1]"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void otherIllegalArgumentExceptionStays500() throws Exception {
        mvc.perform(post("/internal-error")).andExpect(status().isInternalServerError());
    }
}
