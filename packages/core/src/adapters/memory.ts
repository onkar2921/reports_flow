/**
 * In-memory adapters. They follow the same rules as the DynamoDB and SQS adapters
 * (conditional claims, at-least-once delivery, retries, a dead-letter list), so the tests
 * exercise the real behaviour without an AWS account.
 */
import type { Job, Schedule, User } from '../domain/types.js';
import type { Flow, FlowRun, FlowRunStatus, NodeRun } from '../flows/schema.js';
import type { FlowRepository, FlowRunRepository, JobRepository, NodeResult, Page, Queue, QueueMessage, ScheduleRepository, UserRepository } from '../ports.js';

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

export class MemoryFlowRepository implements FlowRepository {
  readonly items = new Map<string, Flow>();
  async create(flow: Flow) {
    if (this.items.has(flow.flowId)) throw new Error(`Flow ${flow.flowId} already exists`);
    this.items.set(flow.flowId, clone(flow));
  }
  async get(flowId: string) {
    const f = this.items.get(flowId);
    return f && clone(f);
  }
  async listByUser(userId: string) {
    return [...this.items.values()].filter((f) => f.userId === userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(clone);
  }
  async put(flow: Flow) {
    this.items.set(flow.flowId, clone(flow));
  }
  async delete(flowId: string) {
    this.items.delete(flowId);
  }
}

export class MemoryFlowRunRepository implements FlowRunRepository {
  readonly items = new Map<string, FlowRun>();
  private node(runId: string, nodeId: string): NodeRun | undefined {
    return this.items.get(runId)?.nodes[nodeId];
  }
  async create(run: FlowRun) {
    if (this.items.has(run.runId)) throw new Error(`Run ${run.runId} already exists`);
    this.items.set(run.runId, clone(run));
  }
  async get(runId: string) {
    const r = this.items.get(runId);
    return r && clone(r);
  }
  async listByFlow(flowId: string, limit: number) {
    return [...this.items.values()]
      .filter((r) => r.flowId === flowId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId))
      .slice(0, limit)
      .map(clone);
  }
  async claimNode(runId: string, nodeId: string, now: Date, leaseUntil: Date) {
    const n = this.node(runId, nodeId);
    if (!n) return undefined;
    const ready = n.status === 'QUEUED' || (n.status === 'PENDING' && n.remaining === 0) || (n.status === 'RUNNING' && (n.leaseUntil ?? '') < now.toISOString());
    if (!ready) return undefined;
    Object.assign(n, { status: 'RUNNING', startedAt: now.toISOString(), leaseUntil: leaseUntil.toISOString(), attempts: n.attempts + 1 });
    return this.get(runId);
  }
  async completeNode(runId: string, nodeId: string, result: NodeResult) {
    const n = this.node(runId, nodeId);
    if (!n) return;
    Object.assign(n, { status: 'DONE', ...clone(result) });
    delete n.leaseUntil;
    delete n.error;
  }
  async releaseNode(runId: string, nodeId: string, error: string) {
    const n = this.node(runId, nodeId);
    if (!n || n.status !== 'RUNNING') return;
    Object.assign(n, { status: 'QUEUED', error });
    delete n.leaseUntil;
  }
  async failNode(runId: string, nodeId: string, error: string, finishedAt: string) {
    const n = this.node(runId, nodeId);
    if (!n) return;
    Object.assign(n, { status: 'FAILED', error, finishedAt });
    delete n.leaseUntil;
  }
  async markInputDone(runId: string, childId: string, parentId: string) {
    const n = this.node(runId, childId);
    if (!n) return undefined;
    if (!n.got[parentId]) {
      n.got[parentId] = true;
      n.remaining--;
    }
    return clone(n);
  }
  async skipNode(runId: string, nodeId: string, reason: string) {
    const n = this.node(runId, nodeId);
    if (n && (n.status === 'PENDING' || n.status === 'QUEUED')) Object.assign(n, { status: 'SKIPPED', error: reason });
  }
  async finish(runId: string, status: Exclude<FlowRunStatus, 'RUNNING'>, finishedAt: string) {
    const r = this.items.get(runId);
    if (!r || r.status !== 'RUNNING') return false;
    Object.assign(r, { status, finishedAt });
    return true;
  }
  async replace(run: FlowRun, expected: FlowRunStatus) {
    const r = this.items.get(run.runId);
    if (!r || r.status !== expected) return false;
    this.items.set(run.runId, clone(run));
    return true;
  }
}

export type QueueHandler = (message: QueueMessage, receiveCount: number) => Promise<unknown>;

/**
 * Behaves like SQS with a redrive policy: each delivery bumps the receive count,
 * a thrown error puts the message back, and after `maxReceiveCount` deliveries it
 * moves to `deadLetters`.
 */
export class MemoryQueue implements Queue {
  readonly pending: { body: QueueMessage; receiveCount: number }[] = [];
  readonly deadLetters: QueueMessage[] = [];
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(private readonly maxReceiveCount = 5) {}

  async send(message: QueueMessage) {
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
