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
import type { Flow, FlowNodeMessage, FlowRun, FlowRunStatus, NodeRun } from './flows/schema.js';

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

/** Messages on the jobs queue: a report job, or one node of a flow run. */
export type QueueMessage = JobMessage | FlowNodeMessage;

export interface Queue {
  send(message: QueueMessage): Promise<void>;
}

export interface FlowRepository {
  create(flow: Flow): Promise<void>;
  get(flowId: string): Promise<Flow | undefined>;
  /** Newest first (by updatedAt). */
  listByUser(userId: string): Promise<Flow[]>;
  put(flow: Flow): Promise<void>;
  delete(flowId: string): Promise<void>;
}

export interface NodeResult {
  finishedAt: string;
  rowCount: number;
  durationMs: number;
  columns: string[];
  fileKey: string;
}

/**
 * Flow runs keep every node's state in one record. Each method is one atomic conditional
 * update, which is what makes duplicate queue deliveries and parallel workers safe.
 */
export interface FlowRunRepository {
  create(run: FlowRun): Promise<void>;
  get(runId: string): Promise<FlowRun | undefined>;
  /** Newest first. */
  listByFlow(flowId: string, limit: number): Promise<FlowRun[]>;
  /**
   * Move a node to RUNNING. Succeeds only if it is QUEUED, PENDING with all inputs done,
   * or RUNNING with an expired lease (its worker died). Returns the run, or undefined.
   */
  claimNode(runId: string, nodeId: string, now: Date, leaseUntil: Date): Promise<FlowRun | undefined>;
  completeNode(runId: string, nodeId: string, result: NodeResult): Promise<void>;
  /** Back to QUEUED so the queue's retry can pick it up again. */
  releaseNode(runId: string, nodeId: string, error: string): Promise<void>;
  failNode(runId: string, nodeId: string, error: string, finishedAt: string): Promise<void>;
  /**
   * Record that `parentId` finished, once: a repeated call for the same parent changes nothing.
   * Returns the child's state afterwards either way.
   */
  markInputDone(runId: string, childId: string, parentId: string): Promise<NodeRun | undefined>;
  /** Mark a node that can no longer run (an input failed). Only touches PENDING or QUEUED nodes. */
  skipNode(runId: string, nodeId: string, reason: string): Promise<void>;
  /** Set the final status. Only the first caller wins (the run must still be RUNNING). */
  finish(runId: string, status: Exclude<FlowRunStatus, 'RUNNING'>, finishedAt: string): Promise<boolean>;
  /** Replace the whole run if its status is still `expected` (used by retry). */
  replace(run: FlowRun, expected: FlowRunStatus): Promise<boolean>;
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
  flows: FlowRepository;
  flowRuns: FlowRunRepository;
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
