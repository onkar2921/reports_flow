/**
 * Ports: the interfaces the use cases depend on.
 *
 * Each port has two adapters:
 *  - memory/local: used by tests and by `npm run dev`, so the whole system runs without AWS.
 *  - aws: DynamoDB, SQS and S3, used in production.
 *
 * This is the same hexagonal (ports and adapters) idea used in the Darwinbox add-ins:
 * the business logic never imports an AWS SDK.
 */
import type { Readable } from 'node:stream';
import type { Logger } from 'pino';
import type { ReportRequest, ScheduleRule } from './domain/schemas.js';
import type { Job, JobMessage, ReportStats, Schedule, User } from './domain/types.js';

export interface Page<T> {
  items: T[];
  cursor?: string;
}

export interface JobRepository {
  create(job: Job): Promise<void>;
  get(jobId: string): Promise<Job | undefined>;
  listByUser(userId: string, limit: number, cursor?: string): Promise<Page<Job>>;
  /**
   * Atomically move a job to RUNNING. Succeeds only if the job is QUEUED,
   * or RUNNING with an expired lease (its worker died). Returns the claimed job, or undefined.
   */
  claim(jobId: string, now: Date, leaseUntil: Date): Promise<Job | undefined>;
  complete(jobId: string, result: { finishedAt: string; rowCount: number; durationMs: number; stats: ReportStats }): Promise<void>;
  /** Put the job back to QUEUED so the queue's retry can pick it up again. */
  release(jobId: string, error: string): Promise<void>;
  fail(jobId: string, error: string, finishedAt: string): Promise<void>;
  /** Re-queue a FAILED job (user pressed Retry). Succeeds only if it is FAILED. */
  requeue(jobId: string): Promise<boolean>;
  setInsights(jobId: string, insights: string[]): Promise<void>;
}

export interface ScheduleRepository {
  create(schedule: Schedule): Promise<void>;
  get(scheduleId: string): Promise<Schedule | undefined>;
  listByUser(userId: string): Promise<Schedule[]>;
  /** Active schedules with nextRunAt <= now. */
  findDue(now: Date, limit: number): Promise<Schedule[]>;
  /**
   * Move nextRunAt from `expected` to `next` only if it still equals `expected`.
   * Two scheduler runs racing for the same schedule: exactly one wins.
   */
  advance(scheduleId: string, expected: string, next: string, lastRunAt: string): Promise<boolean>;
  update(scheduleId: string, changes: Partial<Pick<Schedule, 'name' | 'rule' | 'active' | 'nextRunAt'>>): Promise<void>;
  delete(scheduleId: string): Promise<void>;
}

export interface UserRepository {
  /** Returns false if the email is already taken. */
  create(user: User): Promise<boolean>;
  getByEmail(email: string): Promise<User | undefined>;
}

export interface Queue {
  send(message: JobMessage): Promise<void>;
}

export interface FileStore {
  /** Stream a file in, without holding it all in memory. */
  putStream(key: string, body: Readable, contentType: string): Promise<void>;
  /** Stream a text file out, one line at a time. */
  readLines(key: string): AsyncIterable<string>;
  exists(key: string): Promise<boolean>;
  /** A link that lets the browser download the file directly for `ttlSeconds`. */
  signedDownloadUrl(key: string, ttlSeconds: number, downloadName: string): Promise<string>;
}

/** What the AI model may return for a plain-English request: always validated by zod afterwards. */
export interface NaturalLanguageDraft {
  request: ReportRequest;
  schedule?: { name: string; rule: ScheduleRule };
  explanation: string;
}

export interface Llm {
  parseReportRequest(text: string, context: { today: string; timezone: string }): Promise<unknown>;
  summarize(input: { reportTitle: string; request: ReportRequest; stats: ReportStats }): Promise<string[]>;
}

export interface Clock {
  now(): Date;
}

export interface Deps {
  jobs: JobRepository;
  schedules: ScheduleRepository;
  users: UserRepository;
  jobQueue: Queue;
  insightsQueue: Queue;
  files: FileStore;
  llm?: Llm;
  clock: Clock;
  logger: Logger;
  config: {
    /** How long a worker may hold a job before another worker may take it over. */
    leaseSeconds: number;
    /** Attempts before a job is marked FAILED (matches the queue's maxReceiveCount). */
    maxAttempts: number;
    downloadUrlTtlSeconds: number;
    /** Queue an AI summary after each report. The report worker only needs this flag, never the API key. */
    insightsEnabled: boolean;
  };
}
