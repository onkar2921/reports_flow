import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { generateEmployees } from '../src/domain/dataset.js';
import { reportRequestSchema } from '../src/domain/schemas.js';
import { createReportJob, processJob } from '../src/usecases/jobs.js';
import { testDeps } from './helpers.js';

type Deps = Awaited<ReturnType<typeof testDeps>>;

async function runCsv(deps: Deps, request: unknown) {
  const job = await createReportJob(deps, 'usr_1', request);
  await deps.jobQueue.processAll((m, n) => processJob(deps, m, n));
  const done = await deps.jobs.get(job.jobId);
  const lines = (await readFile(`${deps.files.rootDir}/${job.fileKey}`, 'utf8')).trim().split('\n');
  return { done, header: lines[0], rows: lines.slice(1).map((l) => l.split(',')) };
}

describe('selectable fields', () => {
  it('writes only the chosen roster columns, in the chosen order', async () => {
    const deps = await testDeps({ employees: 800 });
    const { header, rows } = await runCsv(deps, { reportType: 'employee_roster', format: 'csv', fields: ['salary', 'name', 'tenureYears'] });
    expect(header).toBe('Salary,Name,Tenure (years)');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.length === 3 && Number(r[0]) > 0 && Number(r[2]) >= 0)).toBe(true);
  });

  it('groups an aggregate report by the chosen dimensions', async () => {
    const deps = await testDeps({ employees: 3000 });
    const { header, rows, done } = await runCsv(deps, { reportType: 'headcount_by_department', format: 'csv', fields: ['band', 'headcount', 'averageSalary'] });
    expect(header).toBe('Band,Active headcount,Average salary');
    expect(rows.map((r) => r[0])).toEqual(['B1', 'B2', 'B3', 'B4', 'B5', 'B6']);
    expect(rows.reduce((sum, r) => sum + Number(r[1]), 0)).toBe(done?.stats?.totals.activeHeadcount);
  });

  it('gives a single total row when no dimension is chosen', async () => {
    const deps = await testDeps({ employees: 2000 });
    const { header, rows, done } = await runCsv(deps, { reportType: 'salary_bands', format: 'csv', fields: ['employees', 'minSalary', 'maxSalary'] });
    expect(header).toBe('Employees,Minimum salary,Maximum salary');
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]![0])).toBe(done?.stats?.totals.employees);
    expect(Number(rows[0]![1])).toBeLessThanOrEqual(Number(rows[0]![2]));
  });

  it('rejects unknown, repeated, or metric-less field lists', () => {
    const bad = [
      { reportType: 'employee_roster', fields: ['password'] },
      { reportType: 'headcount_by_department', fields: ['exits'] }, // a field of another report
      { reportType: 'employee_roster', fields: ['name', 'name'] },
      { reportType: 'salary_bands', fields: ['department', 'band'] }, // dimensions without a metric
      { reportType: 'employee_roster', fields: [] },
    ];
    for (const request of bad) expect(reportRequestSchema.safeParse(request).success, JSON.stringify(request)).toBe(false);
  });
});

describe('extra filters', () => {
  it('applies band, salary and join-date filters', async () => {
    const deps = await testDeps({ employees: 3000 });
    const filters = { bands: ['B3', 'B4'], minSalary: 1_600_000, maxSalary: 2_000_000, joinedFrom: '2020-01-01', joinedTo: '2023-12-31' };
    const { rows } = await runCsv(deps, { reportType: 'employee_roster', format: 'csv', filters, fields: ['band', 'salary', 'joinDate'] });

    const expected = [...generateEmployees(3000)].filter(
      (e) => ['B3', 'B4'].includes(e.band) && e.salary >= 1_600_000 && e.salary <= 2_000_000 && e.joinDate >= '2020-01-01' && e.joinDate <= '2023-12-31',
    );
    expect(expected.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(expected.length);
    expect(rows.every(([band, salary, join]) => ['B3', 'B4'].includes(band!) && Number(salary) >= 1_600_000 && join! >= '2020-01-01')).toBe(true);
  });

  it('rejects inverted ranges', () => {
    expect(reportRequestSchema.safeParse({ reportType: 'employee_roster', filters: { minSalary: 5, maxSalary: 1 } }).success).toBe(false);
    expect(reportRequestSchema.safeParse({ reportType: 'employee_roster', filters: { joinedFrom: '2024-01-01', joinedTo: '2020-01-01' } }).success).toBe(false);
    expect(reportRequestSchema.safeParse({ reportType: 'employee_roster', filters: { bands: ['B9'] } }).success).toBe(false);
  });
});
