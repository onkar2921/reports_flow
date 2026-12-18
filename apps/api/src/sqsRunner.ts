/**
 * Long-polling SQS consumer for running workers as containers (Docker Compose, ECS, EC2).
 * It does the same job as Lambda's SQS event source mapping:
 *
 *   receive (wait up to 20 s) -> handle -> delete on success
 *                                       -> leave it on failure: it reappears after the
 *                                          visibility timeout, and after maxReceiveCount
 *                                          deliveries SQS moves it to the dead-letter queue.
 *
 * On SIGTERM it stops receiving, finishes the message in hand, and exits: a graceful shutdown,
 * so `docker compose down` or a deploy never cuts a report in half.
 */
import { DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { Logger, QueueMessage } from '@reportflow/core';

export interface RunnerOptions {
  sqs: SQSClient;
  queueUrl: string;
  logger: Logger;
  handle: (message: QueueMessage, receiveCount: number) => Promise<unknown>;
  batchSize?: number;
  waitSeconds?: number;
}

export class SqsRunner {
  private stopping = false;
  private loop: Promise<void> | undefined;
  /** Cancels an idle long-poll on stop, so shutdown is immediate when no message is in hand. */
  private polling: AbortController | undefined;

  constructor(private readonly options: RunnerOptions) {}

  start() {
    this.loop = this.run();
    return this.loop;
  }

  /** Stop after the message in hand (if any). An idle long-poll is cancelled at once. Resolves when the loop has exited. */
  async stop() {
    this.stopping = true;
    this.polling?.abort();
    await this.loop;
  }

  /** One receive-and-handle round. Returns how many messages it handled. Exposed for tests. */
  async pollOnce(): Promise<number> {
    const { sqs, queueUrl, logger, handle } = this.options;
    this.polling = new AbortController();
    const out = await sqs
      .send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: this.options.batchSize ?? 1,
          WaitTimeSeconds: this.options.waitSeconds ?? 20,
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
        { abortSignal: this.polling.signal },
      )
      .finally(() => (this.polling = undefined));
    for (const msg of out.Messages ?? []) {
      const receiveCount = Number(msg.Attributes?.ApproximateReceiveCount ?? '1');
      try {
        await handle(JSON.parse(msg.Body ?? '{}') as QueueMessage, receiveCount);
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: msg.ReceiptHandle }));
      } catch (error) {
        logger.warn({ err: error, messageId: msg.MessageId, receiveCount, event: 'sqs.message_failed' }, 'message failed; it will be retried after the visibility timeout');
      }
    }
    return out.Messages?.length ?? 0;
  }

  private async run() {
    const { logger } = this.options;
    logger.info({ event: 'runner.started' }, 'polling queue');
    while (!this.stopping) {
      try {
        await this.pollOnce();
      } catch (error) {
        if (this.stopping) break; // the idle long-poll was cancelled by stop()
        logger.error({ err: error, event: 'runner.poll_failed' }, 'could not poll the queue; retrying in 5 s');
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    logger.info({ event: 'runner.stopped' }, 'stopped cleanly');
  }
}
