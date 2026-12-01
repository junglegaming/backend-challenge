import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { AppConfig } from '../config/app-config';

export function createSqsClient(aws: AppConfig['aws']): SQSClient {
  return new SQSClient({
    region: aws.region,
    ...(aws.endpoint === undefined ? {} : { endpoint: aws.endpoint }),
    credentials: { accessKeyId: aws.accessKeyId, secretAccessKey: aws.secretAccessKey },
    // Route every call through the configured endpoint, whatever host the
    // queue URL carries (LocalStack inside Docker vs. localhost).
    useQueueUrlAsEndpoint: false,
    maxAttempts: 3,
    requestHandler: new NodeHttpHandler({ connectionTimeout: 2_000, requestTimeout: 30_000 }),
  });
}

/**
 * Resolves queue URLs by name on first use and caches them. Startup does not
 * depend on SQS being reachable; readiness reports it instead.
 */
export class QueueUrlResolver {
  private readonly cache = new Map<string, Promise<string>>();

  constructor(private readonly client: SQSClient) {}

  get(name: string): Promise<string> {
    const cached = this.cache.get(name);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.client.send(new GetQueueUrlCommand({ QueueName: name })).then((output) => {
      if (output.QueueUrl === undefined) {
        throw new Error(`Queue ${name} has no URL`);
      }
      return output.QueueUrl;
    });
    // Do not cache failures: the next call tries again.
    pending.catch(() => this.cache.delete(name));
    this.cache.set(name, pending);
    return pending;
  }
}
