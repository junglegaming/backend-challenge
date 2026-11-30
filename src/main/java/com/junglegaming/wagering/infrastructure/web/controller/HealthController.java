package com.junglegaming.wagering.infrastructure.web.controller;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import software.amazon.awssdk.services.sqs.SqsClient;

import java.util.LinkedHashMap;
import java.util.Map;

@RestController
@RequestMapping("/health")
@Tag(name = "Health", description = "Liveness and readiness probes")
public class HealthController {

    private final JdbcTemplate jdbcTemplate;
    private final SqsClient sqsClient;

    public HealthController(JdbcTemplate jdbcTemplate, SqsClient sqsClient) {
        this.jdbcTemplate = jdbcTemplate;
        this.sqsClient = sqsClient;
    }

    @GetMapping("/live")
    @Operation(summary = "Liveness probe")
    public ResponseEntity<Map<String, Object>> live() {
        return ResponseEntity.ok(Map.of("status", "UP"));
    }

    @GetMapping("/ready")
    @Operation(summary = "Readiness probe (verifies PostgreSQL and SQS connectivity)")
    public ResponseEntity<Map<String, Object>> ready() {
        boolean dbUp = checkDatabase();
        boolean sqsUp = checkSqs();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("status", (dbUp && sqsUp) ? "UP" : "DOWN");
        body.put("postgres", dbUp ? "UP" : "DOWN");
        body.put("sqs", sqsUp ? "UP" : "DOWN");

        HttpStatus status = (dbUp && sqsUp) ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
        return ResponseEntity.status(status).body(body);
    }

    private boolean checkDatabase() {
        try {
            Integer result = jdbcTemplate.queryForObject("SELECT 1", Integer.class);
            return result != null && result == 1;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean checkSqs() {
        try {
            sqsClient.listQueues(req -> req.maxResults(1));
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
