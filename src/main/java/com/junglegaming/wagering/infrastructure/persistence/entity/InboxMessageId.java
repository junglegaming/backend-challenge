package com.junglegaming.wagering.infrastructure.persistence.entity;

import java.io.Serializable;
import java.util.Objects;

public class InboxMessageId implements Serializable {

    private String consumerName;
    private String messageId;

    public InboxMessageId() {
    }

    public InboxMessageId(String consumerName, String messageId) {
        this.consumerName = consumerName;
        this.messageId = messageId;
    }

    public String getConsumerName() { return consumerName; }
    public void setConsumerName(String consumerName) { this.consumerName = consumerName; }

    public String getMessageId() { return messageId; }
    public void setMessageId(String messageId) { this.messageId = messageId; }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof InboxMessageId that)) return false;
        return Objects.equals(consumerName, that.consumerName) && Objects.equals(messageId, that.messageId);
    }

    @Override
    public int hashCode() {
        return Objects.hash(consumerName, messageId);
    }
}
