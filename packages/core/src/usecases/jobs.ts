/**
 * Report jobs: create, read, process.
 *
 * The API only creates the job and queues a tiny message. The worker does the heavy work.
 * Every step is safe to run twice, because SQS may deliver a message more than once.
 */
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ulid } from 'ulid';
import { notFound, badRequest, conflict } from '../errors.js';
import { reportRequestSchema } from '../domain/schemas.js';
import type { Job, JobMessage } from '../domain/types.js';
import type { Deps } from '../ports.js';
import { REPORTS, parseEmployees, reportTitle } from '../reports/builder.js';
import { createRowWriter } from '../reports/writers.js';
import { DATASET_KEY } from '../domain/dataset.js';

export const newTraceId = () => `tr_${ulid()}`;

export async function createReportJob(
  deps: Deps,
  userId: string,
  input: unknown,
  opts: { scheduleId?: string; traceId?: string } = {},
): Promise<Job> {
  const parsed = reportRequestSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid report request', parsed.error.issues);
  const request = parsed.data;
  const jobId = `job_${ulid()}`;
  const job: Job = {
    jobId,
    userId,
    request,
    status: 'QUEUED',
    createdAt: deps.clock.now().toISOString(),
    attempts: 0,
    fileKey: `reports/${userId}/${jobId}.${request.format}`,
    traceId: opts.traceId ?? newTraceId(),
    ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
  };
  await deps.jobs.create(job);
  await deps.jobQueue.send({ jobId, traceId: job.traceId });
  deps.logger.info({ jobId, traceId: job.traceId, userId, reportType: request.reportType, scheduleId: opts.scheduleId, event: 'job.queued' }, 'job queued');
  return job;
}

/** A job plus a fresh download link when it is done. Checks ownership. */
export async function getJobForUser(deps: Deps, userId: string, jobId: string) {
  const job = await deps.jobs.get(jobId);
  if (!job || job.userId !== userId) throw notFound('Job'); // same answer for "missing" and "not yours"
  if (job.status !== 'DONE') return { job };
  const name = `${reportTitle(job.request.reportType).replace(/\s+/g, '_')}_${job.jobId.slice(-8)}.${job.request.format}`;
  const downloadUrl = await deps.files.signedDownloadUrl(job.fileKey, deps.config.downloadUrlTtlSeconds, name);
  return { job, downloadUrl };
}

export async function retryJob(deps: Deps, userId: string, jobId: string) {
  const job = await deps.jobs.get(jobId);
  if (!job || job.userId !== userId) throw notFound('Job');
  if (!(await deps.jobs.requeue(jobId))) throw conflict('Only failed jobs can be retried');
  await deps.jobQueue.send({ jobId, traceId: job.traceId });
  deps.logger.info({ jobId, traceId: job.traceId, event: 'job.retried' }, 'job re-queued by user');
}

export type ProcessOutcome = 'done' | 'skipped' | 'failed';

/**
 * Process one queued job. Called by the worker Lambda (or the local worker loop).
 *
 * @param receiveCount how many times the queue has delivered this message (1 on the first try).
 * Throws to signal "retry me" to the queue. Returns normally when the message can be deleted.
 */
export async function processJob(deps: Deps, message: JobMessage, receiveCount: number): Promise<ProcessOutcome> {
  const log = deps.logger.child({ jobId: message.jobId, traceId: message.traceId, receiveCount });
  const now = deps.clock.now();
  const leaseUntil = new Date(now.getTime() + deps.config.leaseSeconds * 1000);

  // 1. Claim. A duplicate delivery, or a job that is already DONE, finds nothing to claim.
  const job = await deps.jobs.claim(message.jobId, now, leaseUntil);
  if (!job) {
    log.info({ event: 'job.skipped' }, 'job already claimed or finished; skipping duplicate message');
    return 'skipped';
  }
  log.info({ event: 'job.started', reportType: job.request.reportType, format: job.request.format }, 'job started');

  const started = Date.now();
  try {
    // 2. Build and upload at the same time: rows stream from the dataset, through the writer, into storage.
    const definition = REPORTS[job.request.reportType];
    const writer = createRowWriter(job.request.format, definition.columns, reportTitle(job.request.reportType));
    const body = new PassThrough();
    const upload = deps.files.putStream(job.fileKey, body, writer.contentType);
    const piping = pipeline(writer.stream, body);
    const build = (async () => {
      try {
        const employees = parseEmployees(deps.files.readLines(DATASET_KEY));
        const stats = await definition.run(employees, writer, job.request, { today: now.toISOString().slice(0, 10) });
        await writer.end();
        return stats;
      } catch (error) {
        writer.abort(error as Error);
        throw error;
      }
    })();
    const [stats] = await Promise.all([build, piping, upload]);

    // 3. Mark done. The file key is fixed per job, so a retry would overwrite the same file.
    const durationMs = Date.now() - started;
    await deps.jobs.complete(job.jobId, { finishedAt: deps.clock.now().toISOString(), rowCount: stats.rowCount, durationMs, stats });
    log.info({ event: 'job.done', durationMs, rowCount: stats.rowCount }, 'job done');

    // 4. Hand off to the insights worker. Optional: a failure here must not fail the report.
    if (deps.config.insightsEnabled) {
      await deps.insightsQueue.send(message).catch((error) => log.warn({ err: error, event: 'insights.enqueue_failed' }, 'could not queue insights'));
    }
    return 'done';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (receiveCount >= deps.config.maxAttempts) {
      await deps.jobs.fail(job.jobId, reason, deps.clock.now().toISOString());
      log.error({ err: error, event: 'job.failed', durationMs: Date.now() - started }, 'job failed for good');
      throw error; // the queue moves the message to the dead-letter queue
    }
    await deps.jobs.release(job.jobId, reason);
    log.warn({ err: error, event: 'job.retry', durationMs: Date.now() - started }, 'job failed; the queue will retry it');
    throw error;
  }
}
