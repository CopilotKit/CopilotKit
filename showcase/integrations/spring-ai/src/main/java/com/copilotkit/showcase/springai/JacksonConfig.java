package com.copilotkit.showcase.springai;

import com.agui.community.spring.server.core.JacksonSerializer;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Jackson 2 {@link ObjectMapper} for the controllers that read raw JSON
 * (for example {@code forwardedProps}) or build raw chat-completions bodies.
 *
 * <p>Spring Boot 4 auto-configures Jackson 3 for Spring MVC and no longer
 * provides a Jackson 2 {@code ObjectMapper} bean, so the showcase declares
 * its own. It uses the AG-UI SDK's settings
 * ({@link JacksonSerializer#configure(ObjectMapper)}: AG-UI type mix-ins,
 * no nulls on output, unknown properties ignored), and also tolerates
 * unknown polymorphic type ids.
 *
 * <p>AG-UI request parsing and event serialization do not use this bean; see
 * {@link com.copilotkit.showcase.springai.agui.AgUiService}.
 */
@Configuration
public class JacksonConfig {

    @Bean
    public ObjectMapper objectMapper() {
        ObjectMapper mapper = JacksonSerializer.configure(new ObjectMapper());
        mapper.disable(DeserializationFeature.FAIL_ON_INVALID_SUBTYPE);
        return mapper;
    }
}
