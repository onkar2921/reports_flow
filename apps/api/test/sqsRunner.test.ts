import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { pino } from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';
import { SqsRunner } from '../src/sqsRunner.js';

const sqsMock = mockClient(SQSClient);
const logger = pino({ level: 'silent' });

beforeEach(() => sqsMock.reset());

const message = (id: string, receiveCount: string) => ({
  MessageId: id,
  ReceiptHandle: `rh-${id}`,
  Body: JSON.stringify({ jobId: `job_${id}`, traceId: 'tr_1' }),
  Attributes: { ApproximateReceiveCount: receiveCount },
});

describe('SqsRunner', () => {
  it('deletes a message only after it was handled successfully', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message('ok', '1'), message('bad', '3')] });
    sqsMock.on(DeleteMessageCommand).resolves({});
    const seen: [string, number][] = [];
    const runner = new SqsRunner({
      sqs: new SQSClient({ region: 'ap-south-1' }),
      queueUrl: 'http://sqs/q',
      logger,
      handle: async (m, n) => {
        seen.push([m.jobId, n]);
        if (m.jobId === 'job_bad') throw new Error('boom');
      },
    });
    expect(await runner.pollOnce()).toBe(2);
    expect(seen).toEqual([
      ['job_ok', 1],
      ['job_bad', 3],
    ]);
    const deletes = sqsMock.commandCalls(DeleteMessageCommand).map((c) => c.args[0].input.ReceiptHandle);
    expect(deletes).toEqual(['rh-ok']); // the failed one stays, so SQS retries it and later dead-letters it
  });

  it('asks SQS for the receive count and long-polls', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({});
    const runner = new SqsRunner({ sqs: new SQSClient({ region: 'ap-south-1' }), queueUrl: 'http://sqs/q', logger, handle: async () => undefined });
    await runner.pollOnce();
    const input = sqsMock.commandCalls(ReceiveMessageCommand)[0]!.args[0].input;
    expect(input).toMatchObject({ WaitTimeSeconds: 20, MaxNumberOfMessages: 1, MessageSystemAttributeNames: ['ApproximateReceiveCount'] });
  });

  it('stops cleanly when asked', async () => {
    sqsMock.on(ReceiveMessageCommand).callsFake(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return {};
    });
    const runner = new SqsRunner({ sqs: new SQSClient({ region: 'ap-south-1' }), queueUrl: 'http://sqs/q', logger, handle: async () => undefined });
    runner.start();
    await new Promise((r) => setTimeout(r, 50));
    await runner.stop();
    const calls = sqsMock.commandCalls(ReceiveMessageCommand).length;
    await new Promise((r) => setTimeout(r, 60));
    expect(sqsMock.commandCalls(ReceiveMessageCommand).length).toBe(calls);
  });
});
