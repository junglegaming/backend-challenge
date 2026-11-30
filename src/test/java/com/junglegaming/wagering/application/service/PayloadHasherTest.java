package com.junglegaming.wagering.application.service;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

class PayloadHasherTest {

    private final PayloadHasher hasher = new PayloadHasher();

    @Test
    @DisplayName("Should produce identical SHA-256 hash regardless of map key insertion order")
    void shouldProduceCanonicalHash() {
        Map<String, Object> m1 = new LinkedHashMap<>();
        m1.put("providerId", "provider-a");
        m1.put("amount", "25.00");
        m1.put("currency", "BRL");

        Map<String, Object> m2 = new LinkedHashMap<>();
        m2.put("currency", "BRL");
        m2.put("amount", "25.00");
        m2.put("providerId", "provider-a");

        assertThat(hasher.hash(m1)).isEqualTo(hasher.hash(m2));
    }

    @Test
    @DisplayName("Should produce different hash when payload value changes")
    void shouldProduceDifferentHashOnPayloadChange() {
        Map<String, Object> m1 = Map.of("providerId", "provider-a", "amount", "25.00");
        Map<String, Object> m2 = Map.of("providerId", "provider-a", "amount", "30.00");

        assertThat(hasher.hash(m1)).isNotEqualTo(hasher.hash(m2));
    }
}
