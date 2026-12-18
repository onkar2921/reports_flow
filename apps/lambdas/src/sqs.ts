/**
 * Shared SQS -> Lambda handling with partial batch responses (ReportBatchItemFailures):
 * only the messages that failed go back to the queue, not the whole batch.
 */
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { Logger, QueueMessage } from '@reportflow/core';

export function sqsHandler(logger: Logger, handle: (message: QueueMessage, receiveCount: number) => Promise<unknown>) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    for (const record of event.Records) {
      try {
        const message = JSON.parse(record.body) as QueueMessage;
        await handle(message, Number(record.attributes.ApproximateReceiveCount ?? '1'));
      } catch (error) {
        logger.warn({ err: error, messageId: record.messageId, event: 'sqs.record_failed' }, 'record failed; returning it to the queue');
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}
