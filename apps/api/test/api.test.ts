import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pino } from 'pino';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { DATASET_KEY, FLOW_TEMPLATES, generateEmployees, generateInsights, localDeps, processJob, processMessage, type LocalDeps } from '@reportflow/core';
import { createApp } from '../src/app.js';

let deps: LocalDeps;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reportflow-api-'));
  deps = localDeps(pino({ level: 'silent' }), { dataDir: dir, publicBaseUrl: '', secret: 'files-secret' });
  const lines = function* () {
    for (const e of generateEmployees(1000)) yield `${JSON.stringify(e)}\n`;
  };
  await deps.files.putStream(DATASET_KEY, Readable.from(lines()), 'application/x-ndjson');
  app = createApp(deps, { jwtSecret: 'jwt-secret', localFiles: deps.files, aiPerMinute: 2 });
});

const signup = async (email: string) => {
  const res = await request(app).post('/api/auth/signup').send({ email, password: 'correct-horse' });
  expect(res.status).toBe(201);
  return res.body.token as string;
};

describe('API', () => {
  it('signs up, signs in, and rejects bad credentials', async () => {
    await signup('asha@example.com');
    expect((await request(app).post('/api/auth/signup').send({ email: 'asha@example.com', password: 'correct-horse' })).status).toBe(409);
    expect((await request(app).post('/api/auth/login').send({ email: 'ASHA@example.com', password: 'correct-horse' })).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email: 'asha@example.com', password: 'wrong-password' })).status).toBe(401);
    expect((await request(app).get('/api/reports')).status).toBe(401);
  });

  it('runs the full flow: request -> 202 -> worker -> done -> download', async () => {
    const token = await signup('ravi@example.com');
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app).post('/api/reports').set(auth).send({ reportType: 'salary_bands', format: 'csv' });
    expect(created.status).toBe(202);
    const { jobId } = created.body;

    expect((await request(app).get(`/api/reports/${jobId}`).set(auth)).body.job.status).toBe('QUEUED');
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));

    const done = await request(app).get(`/api/reports/${jobId}`).set(auth);
    expect(done.body.job.status).toBe('DONE');
    expect(done.body.job.traceId).toBe(created.headers['x-request-id']); // the request id follows the job

    const file = await request(app).get(done.body.downloadUrl);
    expect(file.status).toBe(200);
    expect(file.text.split('\n')[0]).toBe('Department,Band,Employees,Average salary');

    const list = await request(app).get('/api/reports').set(auth);
    expect(list.body.items.map((j: { jobId: string }) => j.jobId)).toContain(jobId);
  });

  it("does not show one user's job to another", async () => {
    const a = await signup('a@example.com');
    const b = await signup('b@example.com');
    const created = await request(app).post('/api/reports').set({ Authorization: `Bearer ${a}` }).send({ reportType: 'employee_roster', format: 'csv' });
    const res = await request(app).get(`/api/reports/${created.body.jobId}`).set({ Authorization: `Bearer ${b}` });
    expect(res.status).toBe(404);
  });

  it('validates input with clear errors', async () => {
    const token = await signup('v@example.com');
    const res = await request(app).post('/api/reports').set({ Authorization: `Bearer ${token}` }).send({ reportType: 'employee_roster', format: 'pdf' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
    const bad = await request(app).post('/api/reports').set({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }).send('{not json');
    expect(bad.status).toBe(400);
  });

  it('creates, lists, pauses and deletes schedules', async () => {
    const token = await signup('s@example.com');
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app)
      .post('/api/schedules')
      .set(auth)
      .send({ name: 'Monthly attrition', request: { reportType: 'attrition_summary', format: 'xlsx' }, rule: { kind: 'monthlyNthWeekday', nth: 1, weekday: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' } });
    expect(created.status).toBe(201);
    expect(created.body.ruleText).toBe('Monthly on the 1st Monday at 09:00 (Asia/Kolkata)');
    const id = created.body.scheduleId;
    expect((await request(app).patch(`/api/schedules/${id}`).set(auth).send({ active: false })).body.active).toBe(false);
    expect((await request(app).get('/api/schedules').set(auth)).body.items).toHaveLength(1);
    expect((await request(app).delete(`/api/schedules/${id}`).set(auth)).status).toBe(204);
  });

  it('returns 503 for AI when it is not configured, and rate-limits it', async () => {
    const token = await signup('ai@example.com');
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request(app).post('/api/ai/parse').set(auth).send({ text: 'sales headcount' })).status).toBe(503);
    expect((await request(app).post('/api/ai/parse').set(auth).send({ text: 'sales headcount' })).status).toBe(503);
    expect((await request(app).post('/api/ai/parse').set(auth).send({ text: 'sales headcount' })).status).toBe(429);
  });

  it('rejects forged download links', async () => {
    expect((await request(app).get('/local-files/abc.def')).status).toBe(403);
  });

  it('reports health', async () => {
    await deps.insightsQueue.processAll((m) => generateInsights(deps, m));
    expect((await request(app).get('/api/health')).body).toEqual({ ok: true, ai: false });
  });

  it('saves, validates, runs and downloads a flow, and keeps it private', async () => {
    const token = await signup('flows@example.com');
    const auth = { Authorization: `Bearer ${token}` };
    const other = { Authorization: `Bearer ${await signup('nosy@example.com')}` };

    const templates = await request(app).get('/api/flow-templates').set(auth);
    expect(templates.body.items.length).toBeGreaterThanOrEqual(3);
    const definition = FLOW_TEMPLATES.find((t) => t.id === 'top_earners_and_summary')!.definition;

    const check = await request(app).post('/api/flows/validate').set(auth).send(definition);
    expect(check.body).toMatchObject({ valid: true, errors: [] });
    expect(check.body.columns.by_location.map((c: { name: string }) => c.name)).toEqual(['location', 'engineers', 'avgSalary', 'minSalary', 'maxSalary', 'avgTenure']);

    const broken = { ...definition, nodes: definition.nodes.filter((n) => n.id !== 'top') };
    const rejected = await request(app).post('/api/flows').set(auth).send(broken);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.details).toContainEqual({ nodeId: 'top_cols', message: 'Input "top" does not exist' });

    const created = await request(app).post('/api/flows').set(auth).send(definition);
    expect(created.status).toBe(201);
    const { flowId } = created.body;
    expect((await request(app).get('/api/flows').set(auth)).body.items.map((f: { flowId: string }) => f.flowId)).toEqual([flowId]);
    expect((await request(app).get(`/api/flows/${flowId}`).set(other)).status).toBe(404);
    expect((await request(app).post(`/api/flows/${flowId}/runs`).set(other)).status).toBe(404);

    const started = await request(app).post(`/api/flows/${flowId}/runs`).set(auth);
    expect(started.status).toBe(202);
    await deps.jobQueue.processAll((m, n) => processMessage(deps, m, n));

    const run = await request(app).get(`/api/flow-runs/${started.body.runId}`).set(auth);
    expect(run.body.run.status).toBe('DONE');
    const file = await request(app).get(run.body.downloads.top_file);
    expect(file.status).toBe(200);
    expect(file.text.split('\n')[0]).toBe('employeeId,name,title,location,band,salary,tenureYears');

    const preview = await request(app).get(`/api/flow-runs/${started.body.runId}/nodes/by_location/preview?limit=2`).set(auth);
    expect(preview.body.rows).toHaveLength(2);
    expect((await request(app).get(`/api/flow-runs/${started.body.runId}`).set(other)).status).toBe(404);
    expect((await request(app).get(`/api/flows/${flowId}/runs`).set(auth)).body.items).toHaveLength(1);

    expect((await request(app).delete(`/api/flows/${flowId}`).set(auth)).status).toBe(204);
    expect((await request(app).get(`/api/flows/${flowId}`).set(auth)).status).toBe(404);
  });
});
