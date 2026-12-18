/**
 * In-memory adapters. They follow the same rules as the DynamoDB and SQS adapters
 * (conditional claims, at-least-once delivery, retries, a dead-letter list), so the tests
 * exercise the real behaviour without an AWS account.
 */
import type { Job, JobMessage, Schedule, User } from '../domain/types.js';
import type { JobRepository, Page, Queue, ScheduleRepository, UserRepository } from '../ports.js';

const clone = <T>(value: T): T => structuredClone(value);

export class MemoryJobRepository implements JobRepository {
  readonly items = new Map<string, Job>();

  async create(job: Job) {
    if (this.items.has(job.jobId)) throw new Error(`Job ${job.jobId} already exists`);
    this.items.set(job.jobId, clone(job));
  }
  async get(jobId: string) {
    const job = this.items.get(jobId);
    return job && clone(job);
  }
  async listByUser(userId: string, limit: number, cursor?: string): Promise<Page<Job>> {
    const all = [...this.items.values()].filter((j) => j.userId === userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
    const start = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : 0;
    const items = all.slice(start, start + limit).map(clone);
    const next = start + limit < all.length ? Buffer.from(String(start + limit)).toString('base64url') : undefined;
    return next ? { items, cursor: next } : { items };
  }
  async claim(jobId: string, now: Date, leaseUntil: Date) {
    const job = this.items.get(jobId);
    if (!job) return undefined;
    const leaseExpired = job.status === 'RUNNING' && (job.leaseUntil ?? '') < now.toISOString();
    if (job.status !== 'QUEUED' && !leaseExpired) return undefined;
    Object.assign(job, { status: 'RUNNING', startedAt: now.toISOString(), leaseUntil: leaseUntil.toISOString(), attempts: job.attempts + 1 });
    return clone(job);
  }
  async complete(jobId: string, result: Parameters<JobRepository['complete']>[1]) {
    const job = this.items.get(jobId);
    if (!job) return;
    Object.assign(job, { status: 'DONE', ...result });
    delete job.leaseUntil;
    delete job.error;
  }
  async release(jobId: string, error: string) {
    const job = this.items.get(jobId);
    if (!job || job.status !== 'RUNNING') return;
    Object.assign(job, { status: 'QUEUED', error });
    delete job.leaseUntil;
  }
  async fail(jobId: string, error: string, finishedAt: string) {
    const job = this.items.get(jobId);
    if (!job) return;
    Object.assign(job, { status: 'FAILED', error, finishedAt });
    delete job.leaseUntil;
  }
  async requeue(jobId: string) {
    const job = this.items.get(jobId);
    if (!job || job.status !== 'FAILED') return false;
    job.status = 'QUEUED';
    delete job.error;
    delete job.finishedAt;
    return true;
  }
  async setInsights(jobId: string, insights: string[]) {
    const job = this.items.get(jobId);
    if (job) job.insights = [...insights];
  }
}

export class MemoryScheduleRepository implements ScheduleRepository {
  readonly items = new Map<string, Schedule>();

  async create(schedule: Schedule) {
    this.items.set(schedule.scheduleId, clone(schedule));
  }
  async get(scheduleId: string) {
    const s = this.items.get(scheduleId);
    return s && clone(s);
  }
  async listByUser(userId: string) {
    return [...this.items.values()].filter((s) => s.userId === userId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone);
  }
  async findDue(now: Date, limit: number) {
    const iso = now.toISOString();
    return [...this.items.values()].filter((s) => s.active && s.nextRunAt <= iso).sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt)).slice(0, limit).map(clone);
  }
  async advance(scheduleId: string, expected: string, next: string, lastRunAt: string) {
    const s = this.items.get(scheduleId);
    if (!s || !s.active || s.nextRunAt !== expected) return false;
    s.nextRunAt = next;
    s.lastRunAt = lastRunAt;
    return true;
  }
  async update(scheduleId: string, changes: Partial<Schedule>) {
    const s = this.items.get(scheduleId);
    if (s) Object.assign(s, clone(changes));
  }
  async delete(scheduleId: string) {
    this.items.delete(scheduleId);
  }
}

export class MemoryUserRepository implements UserRepository {
  readonly items = new Map<string, User>();
  async create(user: User) {
    if (this.items.has(user.email)) return false;
    this.items.set(user.email, clone(user));
    return true;
  }
  async getByEmail(email: string) {
    const u = this.items.get(email);
    return u && clone(u);
  }
}

export type QueueHandler = (message: JobMessage, receiveCount: number) => Promise<unknown>;

/**
 * Behaves like SQS with a redrive policy: each delivery bumps the receive count,
 * a thrown error puts the message back, and after `maxReceiveCount` deliveries it
 * moves to `deadLetters`.
 */
export class MemoryQueue implements Queue {
  readonly pending: { body: JobMessage; receiveCount: number }[] = [];
  readonly deadLetters: JobMessage[] = [];
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(private readonly maxReceiveCount = 5) {}

  async send(message: JobMessage) {
    this.pending.push({ body: clone(message), receiveCount: 0 });
  }

  /** Deliver until the queue is empty. Used by tests. */
  async processAll(handler: QueueHandler) {
    while (this.pending.length > 0) {
      const entry = this.pending.shift()!;
      entry.receiveCount++;
      try {
        await handler(entry.body, entry.receiveCount);
      } catch {
        if (entry.receiveCount >= this.maxReceiveCount) this.deadLetters.push(entry.body);
        else this.pending.push(entry);
      }
    }
  }

  /** Poll in the background, like the Lambda event source mapping does. Used by `npm run dev`. */
  start(handler: QueueHandler, intervalMs = 500) {
    this.timer = setInterval(async () => {
      if (this.busy || this.pending.length === 0) return;
      this.busy = true;
      try {
        await this.processAll(handler);
      } finally {
        this.busy = false;
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
