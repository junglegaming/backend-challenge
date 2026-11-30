package com.junglegaming.wagering.infrastructure.config;

import io.swagger.v3.oas.models.OpenAPI;
import io.swagger.v3.oas.models.info.Info;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class OpenApiConfig {

    @Bean
    public OpenAPI wageringOpenAPI() {
        return new OpenAPI()
                .info(new Info()
                        .title("Distributed Wagering Processor API")
                        .description("Financial service for processing distributed iGaming wagering transactions with strict idempotency, ledger immutability, and concurrency control.")
                        .version("v1"));
    }
}
