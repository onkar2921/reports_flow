/**
 * Integration test for the DynamoDB adapters against dynalite, a local DynamoDB emulator that
 * speaks the real DynamoDB API. This checks what in-memory adapters cannot: the actual condition
 * expressions, index queries and update expressions sent to DynamoDB.
 */
import type { AddressInfo } from 'node:net';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import dynalite from 'dynalite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoFlowRepository, DynamoFlowRunRepository, DynamoJobRepository, DynamoScheduleRepository, DynamoUserRepository, documentClient } from '../src/adapters/aws.js';
import type { Flow, FlowRun } from '../src/flows/schema.js';
import { ensureTables } from '../src/adapters/tables.js';
import type { Job, Schedule } from '../src/domain/types.js';

const names = { users: 'users', jobs: 'jobs', schedules: 'schedules', flows: 'flows', flowRuns: 'flow_runs' };
let server: ReturnType<typeof dynalite>;
let jobs: DynamoJobRepository;
let schedules: DynamoScheduleRepository;
let users: DynamoUserRepository;
let flows: DynamoFlowRepository;
let runs: DynamoFlowRunRepository;

beforeAll(async () => {
  server = dynalite({ createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const client = new DynamoDBClient({ endpoint: `http://127.0.0.1:${port}`, region: 'ap-south-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
  await ensureTables(client, names);
  await ensureTables(client, names); // safe to run twice
  const db = documentClient(client);
  jobs = new DynamoJobRepository(db, names.jobs);
  schedules = new DynamoScheduleRepository(db, names.schedules);
  users = new DynamoUserRepository(db, names.users);
  flows = new DynamoFlowRepository(db, names.flows);
  runs = new DynamoFlowRunRepository(db, names.flowRuns);
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const job = (id: string, userId = 'usr_1', createdAt = '2026-12-18T10:00:00.000Z'): Job => ({
  jobId: id,
  userId,
  request: { reportType: 'employee_roster', format: 'csv', filters: {} },
  status: 'QUEUED',
  createdAt,
  attempts: 0,
  fileKey: `reports/${userId}/${id}.csv`,
  traceId: 'tr_1',
});

describe('DynamoJobRepository', () => {
  it('claims a queued job once; a second claim fails until the lease expires', async () => {
    await jobs.create(job('job_a'));
    const t0 = new Date('2026-12-18T10:00:00Z');
    const lease = new Date(t0.getTime() + 300_000);
    const first = await jobs.claim('job_a', t0, lease);
    expect(first?.status).toBe('RUNNING');
    expect(first?.attempts).toBe(1);
    expect(await jobs.claim('job_a', new Date(t0.getTime() + 1000), lease)).toBeUndefined();
    const takeover = await jobs.claim('job_a', new Date(t0.getTime() + 301_000), new Date(t0.getTime() + 601_000));
    expect(takeover?.attempts).toBe(2);
  });

  it('does not claim missing or finished jobs', async () => {
    expect(await jobs.claim('job_missing', new Date(), new Date())).toBeUndefined();
    await jobs.create(job('job_b'));
    await jobs.claim('job_b', new Date(), new Date(Date.now() + 1000));
    await jobs.complete('job_b', { finishedAt: new Date().toISOString(), rowCount: 10, durationMs: 5, stats: { rowCount: 10, topGroups: [{ label: 'Sales', value: 10 }], totals: { active: 10 } } });
    const done = await jobs.get('job_b');
    expect(done?.status).toBe('DONE');
    expect(done?.leaseUntil).toBeUndefined();
    expect(done?.stats?.topGroups[0]?.label).toBe('Sales');
    expect(await jobs.claim('job_b', new Date(Date.now() + 10_000_000), new Date())).toBeUndefined();
  });

  it('release, fail, requeue and insights follow their conditions', async () => {
    await jobs.create(job('job_c'));
    await jobs.claim('job_c', new Date(), new Date(Date.now() + 1000));
    await jobs.release('job_c', 'temporary error');
    expect((await jobs.get('job_c'))?.status).toBe('QUEUED');
    expect(await jobs.requeue('job_c')).toBe(false); // only FAILED jobs can be re-queued
    await jobs.fail('job_c', 'permanent error', new Date().toISOString());
    expect(await jobs.requeue('job_c')).toBe(true);
    const requeued = await jobs.get('job_c');
    expect(requeued?.status).toBe('QUEUED');
    expect(requeued?.error).toBeUndefined();
    await jobs.setInsights('job_c', ['one', 'two']);
    expect((await jobs.get('job_c'))?.insights).toEqual(['one', 'two']);
  });

  it('lists a user\'s jobs newest first, with paging', async () => {
    for (let i = 0; i < 5; i++) await jobs.create(job(`job_p${i}`, 'usr_page', `2026-12-1${i}T00:00:00.000Z`));
    const first = await jobs.listByUser('usr_page', 3);
    expect(first.items.map((j) => j.jobId)).toEqual(['job_p4', 'job_p3', 'job_p2']);
    const second = await jobs.listByUser('usr_page', 3, first.cursor);
    expect(second.items.map((j) => j.jobId)).toEqual(['job_p1', 'job_p0']);
  });
});

describe('DynamoScheduleRepository', () => {
  const schedule = (id: string, nextRunAt: string, active = true): Schedule => ({
    scheduleId: id,
    userId: 'usr_1',
    name: id,
    request: { reportType: 'headcount_by_department', format: 'xlsx', filters: {} },
    rule: { kind: 'weekly', everyNWeeks: 1, weekday: 1, timeOfDay: '09:00', timezone: 'UTC' },
    active,
    nextRunAt,
    createdAt: '2026-12-01T00:00:00.000Z',
  });

  it('finds only active, due schedules through the sparse index', async () => {
    await schedules.create(schedule('sch_due', '2026-12-21T09:00:00.000Z'));
    await schedules.create(schedule('sch_later', '2027-01-04T09:00:00.000Z'));
    await schedules.create(schedule('sch_paused', '2026-12-01T09:00:00.000Z', false));
    const due = await schedules.findDue(new Date('2026-12-21T09:05:00Z'), 10);
    expect(due.map((s) => s.scheduleId)).toEqual(['sch_due']);
    expect(due[0]).not.toHaveProperty('activeKey'); // storage detail stays out of the domain
  });

  it('advances nextRunAt only for the caller that read the current value', async () => {
    const won = await schedules.advance('sch_due', '2026-12-21T09:00:00.000Z', '2026-12-28T09:00:00.000Z', '2026-12-21T09:05:00.000Z');
    const lost = await schedules.advance('sch_due', '2026-12-21T09:00:00.000Z', '2026-12-28T09:00:00.000Z', '2026-12-21T09:05:00.000Z');
    expect([won, lost]).toEqual([true, false]);
  });

  it('pausing removes a schedule from the due index; resuming adds it back', async () => {
    await schedules.update('sch_later', { active: false, name: 'Renamed' });
    expect((await schedules.findDue(new Date('2027-02-01T00:00:00Z'), 10)).map((s) => s.scheduleId)).not.toContain('sch_later');
    await schedules.update('sch_later', { active: true, nextRunAt: '2027-01-11T09:00:00.000Z' });
    const back = await schedules.get('sch_later');
    expect(back).toMatchObject({ active: true, name: 'Renamed', nextRunAt: '2027-01-11T09:00:00.000Z' });
    expect((await schedules.findDue(new Date('2027-02-01T00:00:00Z'), 10)).map((s) => s.scheduleId)).toContain('sch_later');
    expect((await schedules.listByUser('usr_1')).length).toBe(3);
    await schedules.delete('sch_later');
    expect(await schedules.get('sch_later')).toBeUndefined();
  });
});

describe('DynamoUserRepository', () => {
  it('refuses a second account with the same email', async () => {
    const user = { userId: 'usr_x', email: 'x@example.com', passwordHash: 'h', createdAt: '2026-12-18T00:00:00.000Z' };
    expect(await users.create(user)).toBe(true);
    expect(await users.create({ ...user, userId: 'usr_y' })).toBe(false);
    expect((await users.getByEmail('x@example.com'))?.userId).toBe('usr_x');
  });
});

describe('DynamoDB flow adapters', () => {
  const definition = {
    name: 'Diamond',
    nodes: [
      { id: 'src', type: 'source' as const, inputs: [], config: { filters: {} } },
      { id: 'a', type: 'sort' as const, inputs: ['src'], config: { by: [{ field: 'name', dir: 'asc' as const }] } },
      { id: 'b', type: 'sort' as const, inputs: ['src'], config: { by: [{ field: 'salary', dir: 'desc' as const }] } },
      { id: 'u', type: 'union' as const, inputs: ['a', 'b'], config: {} },
      { id: 'out', type: 'output' as const, inputs: ['u'], config: { name: 'x', format: 'csv' as const } },
    ],
  };
  const run = (runId: string, createdAt = '2026-12-18T10:00:00.000Z'): FlowRun => ({
    runId,
    flowId: 'flw_1',
    userId: 'usr_1',
    flowName: 'Diamond',
    definition,
    status: 'RUNNING',
    createdAt,
    traceId: 'tr_1',
    nodes: {
      src: { status: 'QUEUED', remaining: 0, got: {}, attempts: 0 },
      a: { status: 'PENDING', remaining: 1, got: {}, attempts: 0 },
      b: { status: 'PENDING', remaining: 1, got: {}, attempts: 0 },
      u: { status: 'PENDING', remaining: 2, got: {}, attempts: 0 },
      out: { status: 'PENDING', remaining: 1, got: {}, attempts: 0 },
    },
  });

  it('stores flows and lists them newest first', async () => {
    const f = (flowId: string, updatedAt: string): Flow => ({ ...definition, flowId, userId: 'usr_f', createdAt: updatedAt, updatedAt });
    await flows.create(f('flw_a', '2026-12-01T00:00:00Z'));
    await flows.create(f('flw_b', '2026-12-02T00:00:00Z'));
    await expect(flows.create(f('flw_a', '2026-12-03T00:00:00Z'))).rejects.toThrow();
    expect((await flows.listByUser('usr_f')).map((x) => x.flowId)).toEqual(['flw_b', 'flw_a']);
    await flows.delete('flw_a');
    expect(await flows.get('flw_a')).toBeUndefined();
  });

  it('claims a node once, and lets a second worker take it over only after the lease', async () => {
    await runs.create(run('run_claim'));
    const t0 = new Date('2026-12-18T10:00:00Z');
    const lease = new Date(t0.getTime() + 300_000);
    expect((await runs.claimNode('run_claim', 'src', t0, lease))?.nodes.src).toMatchObject({ status: 'RUNNING', attempts: 1 });
    expect(await runs.claimNode('run_claim', 'src', t0, lease)).toBeUndefined();
    expect(await runs.claimNode('run_claim', 'a', t0, lease)).toBeUndefined(); // its input is not done
    const later = new Date(t0.getTime() + 301_000);
    expect((await runs.claimNode('run_claim', 'src', later, new Date(later.getTime() + 300_000)))?.nodes.src?.attempts).toBe(2);
  });

  it('counts each input once, so a join waits for both sides', async () => {
    await runs.create(run('run_fanin'));
    expect(await runs.markInputDone('run_fanin', 'u', 'a')).toMatchObject({ remaining: 1, got: { a: true } });
    expect(await runs.markInputDone('run_fanin', 'u', 'a')).toMatchObject({ remaining: 1 }); // duplicate: no change
    expect(await runs.markInputDone('run_fanin', 'u', 'b')).toMatchObject({ remaining: 0, got: { a: true, b: true } });
    const t = new Date('2026-12-18T10:00:00Z');
    expect((await runs.claimNode('run_fanin', 'u', t, new Date(t.getTime() + 1000)))?.nodes.u?.status).toBe('RUNNING');
  });

  it('completes, releases, fails, skips and finishes with the right conditions', async () => {
    await runs.create(run('run_life'));
    const t = new Date('2026-12-18T10:00:00Z');
    await runs.claimNode('run_life', 'src', t, new Date(t.getTime() + 1000));
    await runs.releaseNode('run_life', 'src', 'boom');
    expect((await runs.get('run_life'))?.nodes.src).toMatchObject({ status: 'QUEUED', error: 'boom' });
    await runs.claimNode('run_life', 'src', t, new Date(t.getTime() + 1000));
    await runs.completeNode('run_life', 'src', { finishedAt: t.toISOString(), rowCount: 10, durationMs: 5, columns: ['x'], fileKey: 'k' });
    const done = (await runs.get('run_life'))!.nodes.src!;
    expect(done).toMatchObject({ status: 'DONE', rowCount: 10, columns: ['x'], fileKey: 'k' });
    expect(done.error).toBeUndefined();
    expect(done.leaseUntil).toBeUndefined();

    await runs.failNode('run_life', 'a', 'bad', t.toISOString());
    await runs.skipNode('run_life', 'u', 'input failed');
    await runs.skipNode('run_life', 'src', 'never'); // DONE nodes are never skipped
    const after = (await runs.get('run_life'))!;
    expect([after.nodes.a?.status, after.nodes.u?.status, after.nodes.src?.status]).toEqual(['FAILED', 'SKIPPED', 'DONE']);

    expect(await runs.finish('run_life', 'FAILED', t.toISOString())).toBe(true);
    expect(await runs.finish('run_life', 'DONE', t.toISOString())).toBe(false); // first caller wins
    expect(await runs.replace({ ...after, status: 'RUNNING' }, 'RUNNING')).toBe(false);
    expect(await runs.replace({ ...after, status: 'RUNNING' }, 'FAILED')).toBe(true);
  });

  it('lists runs of a flow newest first', async () => {
    await runs.create({ ...run('run_old', '2026-12-01T00:00:00.000Z'), flowId: 'flw_list' });
    await runs.create({ ...run('run_new', '2026-12-05T00:00:00.000Z'), flowId: 'flw_list' });
    expect((await runs.listByFlow('flw_list', 10)).map((r) => r.runId)).toEqual(['run_new', 'run_old']);
  });
});
