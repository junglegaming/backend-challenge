#!/bin/sh
# Creates the queues used by the service when LocalStack becomes ready.
#   wager-transactions.fifo      inbound wager commands (redrives to the DLQ)
#   wager-transactions-dlq.fifo  dead letters (14 days retention)
#   wagering-events.fifo         integration events published by the outbox relay
#
# The application moves permanent failures to the DLQ itself after
# SQS_MAX_ATTEMPTS; the redrive policy (maxReceiveCount=10) is only a safety
# net for poison messages that crash the consumer before it can decide.
set -eu

REGION="${AWS_DEFAULT_REGION:-us-east-1}"

create_fifo() {
  awslocal --region "$REGION" sqs create-queue --queue-name "$1" --attributes "$2" >/dev/null
  echo "queue ready: $1"
}

create_fifo wager-transactions-dlq.fifo '{
  "FifoQueue": "true",
  "ContentBasedDeduplication": "false",
  "MessageRetentionPeriod": "1209600"
}'

DLQ_ARN=$(awslocal --region "$REGION" sqs get-queue-attributes \
  --queue-url "$(awslocal --region "$REGION" sqs get-queue-url --queue-name wager-transactions-dlq.fifo --query QueueUrl --output text)" \
  --attribute-names QueueArn --query Attributes.QueueArn --output text)

create_fifo wager-transactions.fifo "{
  \"FifoQueue\": \"true\",
  \"ContentBasedDeduplication\": \"false\",
  \"DeduplicationScope\": \"messageGroup\",
  \"FifoThroughputLimit\": \"perMessageGroupId\",
  \"VisibilityTimeout\": \"30\",
  \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"${DLQ_ARN}\\\",\\\"maxReceiveCount\\\":\\\"10\\\"}\"
}"

create_fifo wagering-events.fifo '{
  "FifoQueue": "true",
  "ContentBasedDeduplication": "false",
  "DeduplicationScope": "messageGroup",
  "FifoThroughputLimit": "perMessageGroupId"
}'
