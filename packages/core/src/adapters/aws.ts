/**
 * AWS adapters: DynamoDB for state, SQS for queues, S3 for files.
 *
 * The important part is the conditional writes. DynamoDB applies the condition and the update
 * as one atomic step, which is what makes duplicate SQS deliveries and overlapping scheduler
 * runs safe.
 */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { Job, JobMessage, Schedule, User } from '../domain/types.js';
import type { FileStore, JobRepository, Page, Queue, ScheduleRepository, UserRepository } from '../ports.js';

export const documentClient = (client = new DynamoDBClient({})) =>
  DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });

/** Run a conditional write; return false instead of throwing when the condition does not hold. */
async function conditional(send: () => Promise<unknown>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException || (error as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

const encodeCursor = (key?: Record<string, unknown>) => (key ? Buffer.from(JSON.stringify(key)).toString('base64url') : undefined);
const decodeCursor = (cursor?: string) => (cursor ? (JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Record<string, unknown>) : undefined);

export class DynamoJobRepository implements JobRepository {
  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

  async create(job: Job) {
    await this.db.send(new PutCommand({ TableName: this.table, Item: job, ConditionExpression: 'attribute_not_exists(jobId)' }));
  }

  async get(jobId: string) {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { jobId } }));
    return out.Item as Job | undefined;
  }

  async listByUser(userId: string, limit: number, cursor?: string): Promise<Page<Job>> {
    const out = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'byUser',
        KeyConditionExpression: 'userId = :u',
        ExpressionAttributeValues: { ':u': userId },
        ScanIndexForward: false, // newest first
        Limit: limit,
        ExclusiveStartKey: decodeCursor(cursor),
      }),
    );
    const next = encodeCursor(out.LastEvaluatedKey);
    return next ? { items: (out.Items ?? []) as Job[], cursor: next } : { items: (out.Items ?? []) as Job[] };
  }

  async claim(jobId: string, now: Date, leaseUntil: Date) {
    try {
      const out = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { jobId },
          UpdateExpression: 'SET #s = :running, startedAt = :now, leaseUntil = :lease ADD attempts :one',
          ConditionExpression: 'attribute_exists(jobId) AND (#s = :queued OR (#s = :running AND leaseUntil < :now))',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':running': 'RUNNING', ':queued': 'QUEUED', ':now': now.toISOString(), ':lease': leaseUntil.toISOString(), ':one': 1 },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return out.Attributes as Job;
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
      throw error;
    }
  }

  async complete(jobId: string, result: Parameters<JobRepository['complete']>[1]) {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { jobId },
        UpdateExpression: 'SET #s = :done, finishedAt = :f, rowCount = :r, durationMs = :d, stats = :st REMOVE leaseUntil, #e',
        ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
        ExpressionAttributeValues: { ':done': 'DONE', ':f': result.finishedAt, ':r': result.rowCount, ':d': result.durationMs, ':st': result.stats },
      }),
    );
  }

  async release(jobId: string, error: string) {
    await conditional(() =>
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { jobId },
          UpdateExpression: 'SET #s = :queued, #e = :err REMOVE leaseUntil',
          ConditionExpression: '#s = :running',
          ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
          ExpressionAttributeValues: { ':queued': 'QUEUED', ':running': 'RUNNING', ':err': error.slice(0, 500) },
        }),
      ),
    );
  }

  async fail(jobId: string, error: string, finishedAt: string) {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { jobId },
        UpdateExpression: 'SET #s = :failed, #e = :err, finishedAt = :f REMOVE leaseUntil',
        ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
        ExpressionAttributeValues: { ':failed': 'FAILED', ':err': error.slice(0, 500), ':f': finishedAt },
      }),
    );
  }

  async requeue(jobId: string) {
    return conditional(() =>
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { jobId },
          UpdateExpression: 'SET #s = :queued REMOVE #e, finishedAt',
          ConditionExpression: '#s = :failed',
          ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
          ExpressionAttributeValues: { ':queued': 'QUEUED', ':failed': 'FAILED' },
        }),
      ),
    );
  }

  async setInsights(jobId: string, insights: string[]) {
    await this.db.send(
      new UpdateCommand({ TableName: this.table, Key: { jobId }, UpdateExpression: 'SET insights = :i', ExpressionAttributeValues: { ':i': insights } }),
    );
  }
}

/**
 * Schedules use a sparse index: only active schedules carry `activeKey = "Y"`, so the
 * "what is due?" query (activeKey = Y AND nextRunAt <= now) never reads paused ones.
 */
type ScheduleItem = Omit<Schedule, 'active'> & { active: boolean; activeKey?: 'Y' };

const toItem = (s: Schedule): ScheduleItem => (s.active ? { ...s, activeKey: 'Y' } : { ...s });
const fromItem = (item: Record<string, unknown>): Schedule => {
  const { activeKey: _ignored, ...rest } = item as ScheduleItem;
  return rest as Schedule;
};

export class DynamoScheduleRepository implements ScheduleRepository {
  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

  async create(schedule: Schedule) {
    await this.db.send(new PutCommand({ TableName: this.table, Item: toItem(schedule), ConditionExpression: 'attribute_not_exists(scheduleId)' }));
  }

  async get(scheduleId: string) {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { scheduleId } }));
    return out.Item ? fromItem(out.Item) : undefined;
  }

  async listByUser(userId: string) {
    const out = await this.db.send(
      new QueryCommand({ TableName: this.table, IndexName: 'byUser', KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': userId } }),
    );
    return (out.Items ?? []).map(fromItem);
  }

  async findDue(now: Date, limit: number) {
    const out = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'due',
        KeyConditionExpression: 'activeKey = :y AND nextRunAt <= :now',
        ExpressionAttributeValues: { ':y': 'Y', ':now': now.toISOString() },
        Limit: limit,
      }),
    );
    return (out.Items ?? []).map(fromItem);
  }

  async advance(scheduleId: string, expected: string, next: string, lastRunAt: string) {
    return conditional(() =>
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { scheduleId },
          UpdateExpression: 'SET nextRunAt = :next, lastRunAt = :last',
          ConditionExpression: 'nextRunAt = :expected AND activeKey = :y',
          ExpressionAttributeValues: { ':next': next, ':last': lastRunAt, ':expected': expected, ':y': 'Y' },
        }),
      ),
    );
  }

  async update(scheduleId: string, changes: Partial<Pick<Schedule, 'name' | 'rule' | 'active' | 'nextRunAt'>>) {
    // Build "SET a = :a, ... REMOVE b" from only the fields being changed.
    // Every attribute name goes through a #placeholder, so reserved words (name, rule) are safe.
    const sets: string[] = [];
    const removes: string[] = [];
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const set = (attr: string, value: unknown) => {
      names[`#${attr}`] = attr;
      values[`:${attr}`] = value;
      sets.push(`#${attr} = :${attr}`);
    };
    if (changes.name !== undefined) set('name', changes.name);
    if (changes.rule !== undefined) set('rule', changes.rule);
    if (changes.nextRunAt !== undefined) set('nextRunAt', changes.nextRunAt);
    if (changes.active !== undefined) set('active', changes.active);
    if (changes.active === true) set('activeKey', 'Y');
    if (changes.active === false) {
      names['#activeKey'] = 'activeKey';
      removes.push('#activeKey');
    }
    if (sets.length === 0 && removes.length === 0) return;
    const expression = [sets.length ? `SET ${sets.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : ''].join(' ').trim();
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { scheduleId },
        UpdateExpression: expression,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
      }),
    );
  }

  async delete(scheduleId: string) {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: { scheduleId } }));
  }
}

export class DynamoUserRepository implements UserRepository {
  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

  async create(user: User) {
    return conditional(() => this.db.send(new PutCommand({ TableName: this.table, Item: user, ConditionExpression: 'attribute_not_exists(email)' })));
  }

  async getByEmail(email: string) {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { email } }));
    return out.Item as User | undefined;
  }
}

export class SqsQueue implements Queue {
  constructor(private readonly sqs: SQSClient, private readonly queueUrl: string) {}

  async send(message: JobMessage) {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(message) }));
  }
}

export class S3FileStore implements FileStore {
  constructor(private readonly s3: S3Client, private readonly bucket: string) {}

  async putStream(key: string, body: Readable, contentType: string) {
    // lib-storage splits the stream into parts and uploads them as they fill (multipart upload).
    await new Upload({ client: this.s3, params: { Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }, queueSize: 4, partSize: 8 * 1024 * 1024 }).done();
  }

  async *readLines(key: string): AsyncIterable<string> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const lines = createInterface({ input: out.Body as Readable, crlfDelay: Infinity });
    for await (const line of lines) yield line;
  }

  async exists(key: string) {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if ((error as { name?: string }).name === 'NotFound') return false;
      throw error;
    }
  }

  async signedDownloadUrl(key: string, ttlSeconds: number, downloadName: string) {
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: `attachment; filename="${downloadName.replace(/"/g, '')}"` });
    return getSignedUrl(this.s3, command, { expiresIn: ttlSeconds });
  }
}

export const clients = () => ({ s3: new S3Client({}), sqs: new SQSClient({}), db: documentClient() });
