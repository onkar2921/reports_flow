import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { LocalFileStore } from '../src/adapters/localFiles.js';
import { createReportJob, getJobForUser, processJob, retryJob } from '../src/usecases/jobs.js';
import { generateInsights } from '../src/usecases/ai.js';
import type { Llm } from '../src/ports.js';
import { testDeps } from './helpers.js';

const fileText = async (deps: Awaited<ReturnType<typeof testDeps>>, key: string) => readFile(`${deps.files.rootDir}/${key}`, 'utf8');

describe('report jobs', () => {
  it('queues a job, processes it, and writes a CSV roster', async () => {
    const deps = await testDeps({ employees: 1500 });
    const job = await createReportJob(deps, 'usr_1', { reportType: 'employee_roster', format: 'csv', filters: { departments: ['Sales'] } });
    expect(job.status).toBe('QUEUED');
    expect(deps.jobQueue.pending).toHaveLength(1);

    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));

    const done = await deps.jobs.get(job.jobId);
    expect(done?.status).toBe('DONE');
    const csv = await fileText(deps, job.fileKey);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('Employee ID,Name,Email,Department,Location,Title,Band,Join date,Exit date,Status');
    expect(lines.length - 1).toBe(done?.rowCount);
    expect(lines.slice(1).every((l) => l.split(',')[3] === 'Sales')).toBe(true);
    expect(done?.stats?.topGroups[0]?.label).toBe('Sales');
  });

  it('writes a valid Excel file for an aggregate report', async () => {
    const deps = await testDeps({ employees: 3000 });
    const job = await createReportJob(deps, 'usr_1', { reportType: 'headcount_by_department', format: 'xlsx' });
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
    const done = await deps.jobs.get(job.jobId);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(`${deps.files.rootDir}/${job.fileKey}`);
    const sheet = workbook.worksheets[0]!;
    expect(sheet.getRow(1).values).toEqual([undefined, 'Department', 'Location', 'Active headcount']);
    expect(sheet.rowCount - 1).toBe(done?.rowCount);
    // Sum of the cells equals the active headcount total
    let sum = 0;
    sheet.eachRow((row, i) => {
      if (i > 1) sum += Number(row.getCell(3).value);
    });
    expect(sum).toBe(done?.stats?.totals.activeHeadcount);
  });

  it('rejects invalid requests before they reach the queue', async () => {
    const deps = await testDeps();
    await expect(createReportJob(deps, 'usr_1', { reportType: 'payroll_dump', format: 'csv' })).rejects.toMatchObject({ status: 400 });
    await expect(createReportJob(deps, 'usr_1', { reportType: 'employee_roster', filters: { departments: ['Narnia'] } })).rejects.toMatchObject({ status: 400 });
    expect(deps.jobQueue.pending).toHaveLength(0);
  });

  it('ignores a duplicate delivery of the same message', async () => {
    const deps = await testDeps();
    const job = await createReportJob(deps, 'usr_1', { reportType: 'salary_bands', format: 'csv' });
    await deps.jobQueue.send({ jobId: job.jobId, traceId: job.traceId }); // SQS delivered it twice
    const outcomes: string[] = [];
    await deps.jobQueue.processAll(async (m, n) => outcomes.push(await processJob(deps, m, n)));
    expect(outcomes).toEqual(['done', 'skipped']);
    expect((await deps.jobs.get(job.jobId))?.attempts).toBe(1);
  });

  it('lets a second worker take over a job whose worker died, but only after the lease expires', async () => {
    const deps = await testDeps();
    const job = await createReportJob(deps, 'usr_1', { reportType: 'employee_roster', format: 'csv' });
    const t0 = deps.clock.now();
    // Worker A claims the job and then crashes (it never completes or releases).
    expect(await deps.jobs.claim(job.jobId, t0, new Date(t0.getTime() + 300_000))).toBeDefined();
    // Redelivery inside the lease: skipped.
    expect(await processJob(deps, { jobId: job.jobId, traceId: job.traceId }, 2)).toBe('skipped');
    // Redelivery after the lease: taken over and finished.
    deps.setNow(new Date(t0.getTime() + 301_000));
    expect(await processJob(deps, { jobId: job.jobId, traceId: job.traceId }, 3)).toBe('done');
    expect((await deps.jobs.get(job.jobId))?.attempts).toBe(2);
  });

  it('retries a failing job and marks it FAILED after the last attempt, then moves it to the dead-letter queue', async () => {
    const deps = await testDeps();
    const job = await createReportJob(deps, 'usr_1', { reportType: 'employee_roster', format: 'csv' });
    deps.files.readLines = async function* () {
      throw new Error('dataset unavailable');
    };
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
    const failed = await deps.jobs.get(job.jobId);
    expect(failed?.status).toBe('FAILED');
    expect(failed?.attempts).toBe(5);
    expect(failed?.error).toBe('dataset unavailable');
    expect(deps.jobQueue.deadLetters).toHaveLength(1);
  });

  it('only the owner can read a job; a done job gets a signed download link that expires', async () => {
    const deps = await testDeps();
    const job = await createReportJob(deps, 'usr_1', { reportType: 'attrition_summary', format: 'csv', filters: { from: '2025-01-01', to: '2025-12-31' } });
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
    await expect(getJobForUser(deps, 'usr_2', job.jobId)).rejects.toMatchObject({ status: 404 });
    const { downloadUrl } = await getJobForUser(deps, 'usr_1', job.jobId);
    const token = downloadUrl!.split('/local-files/')[1]!;
    expect(deps.files.verify(token)?.name).toMatch(/^Attrition_summary_.*\.csv$/);
    expect(deps.files.verify(`${token}x`)).toBeUndefined(); // tampered
  });

  it('download links stop working after they expire', async () => {
    let now = new Date('2026-12-18T10:00:00Z');
    const files = new LocalFileStore('/tmp/reportflow-links', 'http://x', 'secret', () => now);
    const url = await files.signedDownloadUrl('reports/a.csv', 900, 'a.csv');
    const token = url.split('/local-files/')[1]!;
    expect(files.verify(token)?.name).toBe('a.csv');
    now = new Date(now.getTime() + 16 * 60_000);
    expect(files.verify(token)).toBeUndefined();
  });

  it('a failed job can be retried by its owner', async () => {
    const deps = await testDeps();
    const job = await createReportJob(deps, 'usr_1', { reportType: 'employee_roster', format: 'csv' });
    await deps.jobs.claim(job.jobId, deps.clock.now(), deps.clock.now());
    await deps.jobs.fail(job.jobId, 'boom', deps.clock.now().toISOString());
    deps.jobQueue.pending.length = 0;
    await retryJob(deps, 'usr_1', job.jobId);
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
    expect((await deps.jobs.get(job.jobId))?.status).toBe('DONE');
    await expect(retryJob(deps, 'usr_1', job.jobId)).rejects.toMatchObject({ status: 409 });
  });

  it('sends only aggregated numbers to the AI model for insights', async () => {
    const seen: unknown[] = [];
    const llm: Llm = {
      parseReportRequest: async () => ({}),
      summarize: async (input) => {
        seen.push(input);
        return ['Sales is the largest department.', 'Second insight.'];
      },
    };
    const deps = await testDeps({ llm });
    const job = await createReportJob(deps, 'usr_1', { reportType: 'employee_roster', format: 'csv' });
    await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
    expect(deps.insightsQueue.pending).toHaveLength(1);
    await deps.insightsQueue.processAll((m) => generateInsights(deps, m));
    expect((await deps.jobs.get(job.jobId))?.insights).toEqual(['Sales is the largest department.', 'Second insight.']);
    const payload = JSON.stringify(seen[0]);
    expect(payload).not.toMatch(/@example\.com|E0000/); // no emails or employee ids
  });
});
