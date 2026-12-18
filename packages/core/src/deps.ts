/**
 * Wiring: build the set of adapters for the current environment.
 *
 *  - local: everything in memory, files on disk. `npm run dev` needs no AWS account.
 *  - aws: DynamoDB, SQS and S3, configured from environment variables set by the CDK stack.
 */
import { DynamoJobRepository, DynamoScheduleRepository, DynamoUserRepository, S3FileStore, SqsQueue, clients } from './adapters/aws.js';
import { AnthropicLlm } from './adapters/anthropic.js';
import { LocalFileStore } from './adapters/localFiles.js';
import { MemoryJobRepository, MemoryQueue, MemoryScheduleRepository, MemoryUserRepository } from './adapters/memory.js';
import type { Deps, Llm } from './ports.js';
import type { Logger } from 'pino';

export const DEFAULT_CONFIG: Deps['config'] = { leaseSeconds: 300, maxAttempts: 5, downloadUrlTtlSeconds: 900, insightsEnabled: false };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function llmFromEnv(): Llm | undefined {
  const key = process.env.ANTHROPIC_API_KEY;
  return key ? new AnthropicLlm(key, process.env.ANTHROPIC_MODEL ?? 'claude-haiku-5-5') : undefined;
}

export interface LocalDeps extends Deps {
  jobQueue: MemoryQueue;
  insightsQueue: MemoryQueue;
  files: LocalFileStore;
}

export function localDeps(logger: Logger, opts: { dataDir: string; publicBaseUrl: string; secret: string; llm?: Llm }): LocalDeps {
  return {
    jobs: new MemoryJobRepository(),
    schedules: new MemoryScheduleRepository(),
    users: new MemoryUserRepository(),
    jobQueue: new MemoryQueue(DEFAULT_CONFIG.maxAttempts),
    insightsQueue: new MemoryQueue(3),
    files: new LocalFileStore(opts.dataDir, opts.publicBaseUrl, opts.secret),
    ...(opts.llm ? { llm: opts.llm } : {}),
    clock: { now: () => new Date() },
    logger,
    config: { ...DEFAULT_CONFIG, insightsEnabled: Boolean(opts.llm) },
  };
}

export function awsDeps(logger: Logger): Deps {
  const { s3, sqs, db } = clients();
  const llm = llmFromEnv();
  return {
    jobs: new DynamoJobRepository(db, required('JOBS_TABLE')),
    schedules: new DynamoScheduleRepository(db, required('SCHEDULES_TABLE')),
    users: new DynamoUserRepository(db, required('USERS_TABLE')),
    jobQueue: new SqsQueue(sqs, required('JOB_QUEUE_URL')),
    insightsQueue: new SqsQueue(sqs, required('INSIGHTS_QUEUE_URL')),
    files: new S3FileStore(s3, required('FILES_BUCKET')),
    ...(llm ? { llm } : {}),
    clock: { now: () => new Date() },
    logger,
    config: {
      ...DEFAULT_CONFIG,
      leaseSeconds: Number(process.env.LEASE_SECONDS ?? DEFAULT_CONFIG.leaseSeconds),
      insightsEnabled: Boolean(llm) || process.env.INSIGHTS_ENABLED === 'true',
    },
  };
}
