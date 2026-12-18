import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { generateEmployees } from '../src/domain/dataset.js';
import { compare, transformRows, type Row } from '../src/flows/engine.js';
import { analyzeFlow, checkFlow } from '../src/flows/graph.js';
import type { FlowDefinition, FlowNode } from '../src/flows/schema.js';
import { FLOW_TEMPLATES } from '../src/flows/templates.js';
import { createFlow, getFlowRunForUser, previewFlowNode, retryFlowRun, startFlowRun, updateFlow, validateFlow } from '../src/flows/usecases.js';
import { processMessage } from '../src/usecases/messages.js';
import { createSchedule, runSchedulerTick } from '../src/usecases/schedules.js';
import { testDeps } from './helpers.js';

type Deps = Awaited<ReturnType<typeof testDeps>>;

const drain = (deps: Deps) => deps.jobQueue.processAll((m, n) => processMessage(deps, m, n));
const template = (id: string) => structuredClone(FLOW_TEMPLATES.find((t) => t.id === id)!.definition);

async function csvRows(deps: Deps, key: string) {
  const [header, ...lines] = (await readFile(`${deps.files.rootDir}/${key}`, 'utf8')).trim().split('\n');
  return { header: header!.split(','), rows: lines.map((l) => l.split(',')) };
}

async function* rows(list: Row[]) {
  yield* list;
}
const collect = async (it: AsyncIterable<Row>) => {
  const out: Row[] = [];
  for await (const r of it) out.push(r);
  return out;
};

const small: FlowDefinition = {
  name: 'Small',
  nodes: [
    { id: 'src', type: 'source', inputs: [], config: { filters: { departments: ['Sales'] } } },
    { id: 'agg', type: 'aggregate', inputs: ['src'], config: { groupBy: ['location'], metrics: [{ op: 'count', as: 'people' }] } },
    { id: 'out', type: 'output', inputs: ['agg'], config: { name: 'Sales by location', format: 'csv' } },
  ],
};

describe('flow validation', () => {
  it('accepts every template and infers the columns of each step', () => {
    for (const t of FLOW_TEMPLATES) {
      const { definition, analysis } = checkFlow(t.definition);
      expect(analysis.errors, t.id).toEqual([]);
      expect(definition).toBeDefined();
    }
    const a = analyzeFlow(template('attrition_vs_headcount'));
    expect(a.columns.combined!.map((c) => c.name)).toEqual(['department', 'headcount', 'avgSalary', 'exits']);
    expect(a.columns.report!.map((c) => c.name)).toEqual(['department', 'headcount', 'exits', 'attrition_pct', 'avg_salary']);
    // Inputs always come before the steps that use them.
    expect(a.order.indexOf('combined')).toBeGreaterThan(a.order.indexOf('headcount'));
    expect(a.order.indexOf('combined')).toBeGreaterThan(a.order.indexOf('exits'));
  });

  it('rejects cycles, missing inputs, wrong arity, unknown columns and outputs used as inputs', () => {
    const problems = (nodes: unknown[]) => validateFlow({ name: 'x', nodes }).errors.map((e) => `${e.nodeId ?? '-'}: ${e.message}`);

    const cycle = problems([
      { id: 'src', type: 'source', inputs: [], config: { filters: {} } },
      { id: 'a', type: 'union', inputs: ['src', 'b'], config: {} },
      { id: 'b', type: 'filter', inputs: ['a'], config: { conditions: [{ field: 'name', op: 'notEmpty' }] } },
      { id: 'out', type: 'output', inputs: ['b'], config: { name: 'o' } },
    ]);
    expect(cycle.some((p) => p.includes('cycle'))).toBe(true);

    expect(problems([{ id: 'out', type: 'output', inputs: ['ghost'], config: { name: 'o' } }]).join()).toContain('Input "ghost" does not exist');
    expect(
      problems([
        { id: 'src', type: 'source', inputs: [], config: { filters: {} } },
        { id: 'j', type: 'join', inputs: ['src'], config: { on: [{ left: 'department', right: 'department' }] } },
        { id: 'out', type: 'output', inputs: ['j'], config: { name: 'o' } },
      ]).join(),
    ).toContain('takes 2 inputs');
    expect(
      problems([
        { id: 'src', type: 'source', inputs: [], config: { filters: {} } },
        { id: 'agg', type: 'aggregate', inputs: ['src'], config: { groupBy: ['shoeSize'], metrics: [{ op: 'sum', field: 'name', as: 'x' }] } },
        { id: 'out', type: 'output', inputs: ['agg'], config: { name: 'o' } },
      ]),
    ).toEqual(['agg: Column "shoeSize" is not in the input', 'agg: Column "name" must be a number']);
    expect(
      problems([
        { id: 'src', type: 'source', inputs: [], config: { filters: {} } },
        { id: 'out', type: 'output', inputs: ['src'], config: { name: 'o' } },
        { id: 'more', type: 'output', inputs: ['out'], config: { name: 'p' } },
      ]).join(),
    ).toContain('outputs cannot feed other steps');
    expect(problems([{ id: 'src', type: 'source', inputs: [], config: { filters: {} } }]).join()).toContain('Add at least one output');
    // Shape errors point at the step they belong to.
    expect(problems([{ id: 'bad', type: 'filter', inputs: [], config: { conditions: [] } }])[0]).toMatch(/^bad: /);
  });

  it('warns about steps that lead nowhere', () => {
    const def = structuredClone(small);
    def.nodes.push({ id: 'unused', type: 'sort', inputs: ['src'], config: { by: [{ field: 'salary', dir: 'desc' }] } } as FlowNode);
    expect(validateFlow(def).warnings).toEqual([{ nodeId: 'unused', message: 'This step does not lead to any output' }]);
  });
});

describe('flow engine steps', () => {
  const people: Row[] = [
    { dept: 'A', name: 'x', pay: 10 },
    { dept: 'A', name: 'y', pay: 30 },
    { dept: 'B', name: 'z', pay: null },
  ];

  it('aggregates count, sum, avg, min, max and distinct, ignoring empty cells', async () => {
    const node = { id: 'g', type: 'aggregate', inputs: ['p'], config: { groupBy: ['dept'], metrics: [
      { op: 'count', as: 'n' }, { op: 'count', field: 'pay', as: 'withPay' }, { op: 'sum', field: 'pay', as: 'total' },
      { op: 'avg', field: 'pay', as: 'avg' }, { op: 'max', field: 'pay', as: 'top' }, { op: 'countDistinct', field: 'name', as: 'names' },
    ] } } as FlowNode;
    expect(await collect(transformRows(node, [rows(people)], [[]], []))).toEqual([
      { dept: 'A', n: 2, withPay: 2, total: 40, avg: 20, top: 30, names: 2 },
      { dept: 'B', n: 1, withPay: 0, total: 0, avg: null, top: null, names: 1 },
    ]);
  });

  it('left-joins, renaming clashing columns and filling misses with null', async () => {
    const node = { id: 'j', type: 'join', inputs: ['l', 'r'], config: { how: 'left', on: [{ left: 'dept', right: 'code' }] } } as FlowNode;
    const right: Row[] = [{ code: 'A', name: 'Alpha' }];
    const out = await collect(transformRows(node, [rows(people), rows(right)], [[{ name: 'dept', type: 'string' }, { name: 'name', type: 'string' }, { name: 'pay', type: 'number' }], [{ name: 'code', type: 'string' }, { name: 'name', type: 'string' }]], []));
    expect(out).toEqual([
      { dept: 'A', name: 'x', pay: 10, r_name: 'Alpha' },
      { dept: 'A', name: 'y', pay: 30, r_name: 'Alpha' },
      { dept: 'B', name: 'z', pay: null, r_name: null },
    ]);
  });

  it('sorts with empty cells last in both directions, and keeps only the top N', async () => {
    const desc = { id: 's', type: 'sort', inputs: ['p'], config: { by: [{ field: 'pay', dir: 'desc' }], limit: 2 } } as FlowNode;
    expect((await collect(transformRows(desc, [rows(people)], [[]], []))).map((r) => r.pay)).toEqual([30, 10]);
    const asc = { id: 's', type: 'sort', inputs: ['p'], config: { by: [{ field: 'pay', dir: 'asc' }] } } as FlowNode;
    expect((await collect(transformRows(asc, [rows(people)], [[]], []))).map((r) => r.pay)).toEqual([10, 30, null]);
    expect([3, 1, 2].sort(compare)).toEqual([1, 2, 3]);
  });

  it('derives columns; division by zero and empty inputs give empty cells', async () => {
    const node = { id: 'd', type: 'derive', inputs: ['p'], config: { columns: [
      { kind: 'math', name: 'half', op: 'div', left: { field: 'pay' }, right: { value: 2 }, round: 1 },
      { kind: 'math', name: 'bad', op: 'div', left: { field: 'pay' }, right: { value: 0 }, round: 2 },
      { kind: 'concat', name: 'label', fields: ['dept', 'name'], separator: '-' },
    ] } } as FlowNode;
    const out = await collect(transformRows(node, [rows(people)], [[]], []));
    expect(out.map((r) => [r.half, r.bad, r.label])).toEqual([[5, null, 'A-x'], [15, null, 'A-y'], [null, null, 'B-z']]);
  });
});

describe('flow runs', () => {
  it('runs the diamond template: two branches, a join, the right numbers in the Excel file', async () => {
    const deps = await testDeps({ employees: 4000 });
    const flow = await createFlow(deps, 'usr_1', template('attrition_vs_headcount'));
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    expect(deps.jobQueue.pending.map((p) => ('nodeId' in p.body ? p.body.nodeId : ''))).toEqual(['employees']); // only the source starts
    await drain(deps);

    const { run: done, downloads } = await getFlowRunForUser(deps, 'usr_1', run.runId);
    expect(done.status).toBe('DONE');
    expect(Object.values(done.nodes).every((n) => n.status === 'DONE' && n.attempts === 1)).toBe(true);
    expect(Object.keys(downloads)).toEqual(['report']);

    // Check the numbers against a direct calculation over the same data.
    const all = [...generateEmployees(4000)];
    const sales = all.filter((e) => e.department === 'Sales');
    const headcount = sales.filter((e) => e.status === 'ACTIVE').length;
    const exits = sales.filter((e) => e.status === 'EXITED' && e.exitDate! >= '2026-01-01').length;

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(`${deps.files.rootDir}/${done.nodes.report!.fileKey}`);
    const sheet = wb.worksheets[0]!;
    expect(sheet.getRow(1).values).toEqual([undefined, 'department', 'headcount', 'exits', 'attrition_pct', 'avg_salary']);
    const row = [...Array(sheet.rowCount - 1)].map((_, i) => sheet.getRow(i + 2).values as unknown[]).find((v) => v[1] === 'Sales')!;
    expect(row[2]).toBe(headcount);
    expect(row[3]).toBe(exits);
    expect(row[4]).toBeCloseTo((exits / headcount) * 100, 1);
    // Sorted by attrition, highest first.
    const rates = [...Array(sheet.rowCount - 1)].map((_, i) => Number(sheet.getRow(i + 2).getCell(4).value));
    expect(rates).toEqual([...rates].sort((a, b) => b - a));
  });

  it('writes one file per output when a source fans out', async () => {
    const deps = await testDeps({ employees: 3000 });
    const flow = await createFlow(deps, 'usr_1', template('top_earners_and_summary'));
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    await drain(deps);
    const { run: done, downloads } = await getFlowRunForUser(deps, 'usr_1', run.runId);
    expect(done.status).toBe('DONE');
    expect(Object.keys(downloads).sort()).toEqual(['location_file', 'top_file']);

    const top = await csvRows(deps, done.nodes.top_file!.fileKey!);
    expect(top.header).toEqual(['employeeId', 'name', 'title', 'location', 'band', 'salary', 'tenureYears']);
    expect(top.rows).toHaveLength(100);
    const salaries = top.rows.map((r) => Number(r[5]));
    expect(salaries).toEqual([...salaries].sort((a, b) => b - a));
    const maxEngineer = Math.max(...[...generateEmployees(3000)].filter((e) => e.department === 'Engineering' && e.status === 'ACTIVE').map((e) => e.salary));
    expect(salaries[0]).toBe(maxEngineer);
  });

  it('runs the derived-columns template', async () => {
    const deps = await testDeps({ employees: 2000 });
    const flow = await createFlow(deps, 'usr_1', template('salary_distribution'));
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    await drain(deps);
    const { run: done } = await getFlowRunForUser(deps, 'usr_1', run.runId);
    const { header, rows: cells } = await csvRows(deps, done.nodes.file!.fileKey!);
    expect(header).toEqual(['joinYear', 'salaryBucket', 'employees']);
    const active = [...generateEmployees(2000)].filter((e) => e.status === 'ACTIVE').length;
    expect(cells.reduce((n, r) => n + Number(r[2]), 0)).toBe(active);
    expect(cells.every((r) => Number(r[1]) % 500_000 === 0)).toBe(true);
  });

  it('ignores duplicate deliveries: every step runs exactly once', async () => {
    const deps = await testDeps({ employees: 500 });
    const flow = await createFlow(deps, 'usr_1', small);
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    await deps.jobQueue.send({ kind: 'flowNode', runId: run.runId, nodeId: 'src', traceId: run.traceId }); // SQS delivered it twice
    const outcomes: string[] = [];
    await deps.jobQueue.processAll(async (m, n) => outcomes.push(String(await processMessage(deps, m, n))));
    const done = (await deps.flowRuns.get(run.runId))!;
    expect(done.status).toBe('DONE');
    expect(Object.values(done.nodes).map((n) => n.attempts)).toEqual([1, 1, 1]);
    expect(outcomes.filter((o) => o === 'skipped').length).toBeGreaterThanOrEqual(1);
  });

  it('recovers when a worker finished a step but crashed before queueing the next one', async () => {
    const deps = await testDeps({ employees: 500 });
    const flow = await createFlow(deps, 'usr_1', small);
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    // The source "finishes" but its children are never told (simulated crash): no message for agg.
    await deps.jobQueue.processAll(async (m, n) => {
      await processMessage(deps, m, n);
      deps.jobQueue.pending.length = 0;
    });
    expect((await deps.flowRuns.get(run.runId))!.nodes.src!.status).toBe('DONE');
    expect((await deps.flowRuns.get(run.runId))!.nodes.agg!.status).toBe('PENDING');
    // SQS redelivers the source's message (the crash meant it was never deleted).
    await deps.jobQueue.send({ kind: 'flowNode', runId: run.runId, nodeId: 'src', traceId: run.traceId });
    await drain(deps);
    expect((await deps.flowRuns.get(run.runId))!.status).toBe('DONE');
  });

  it('fails a step after the last retry, skips what depends on it, finishes the other branch, then retries only what is left', async () => {
    const deps = await testDeps({ employees: 1500 });
    const flow = await createFlow(deps, 'usr_1', template('top_earners_and_summary'));
    // While "broken", the by_location step cannot read its input: every attempt fails.
    const readLines = deps.files.readLines.bind(deps.files);
    let broken = true;
    let currentNode = '';
    deps.files.readLines = (key: string) => {
      if (broken && currentNode === 'by_location') throw new Error('disk on fire');
      return readLines(key);
    };
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    await deps.jobQueue.processAll(async (m, n) => {
      currentNode = 'nodeId' in m ? m.nodeId : '';
      return processMessage(deps, m, n);
    });

    const failed = (await deps.flowRuns.get(run.runId))!;
    expect(failed.status).toBe('FAILED');
    expect(failed.nodes.by_location).toMatchObject({ status: 'FAILED', attempts: 5, error: 'disk on fire' });
    expect(failed.nodes.location_file).toMatchObject({ status: 'SKIPPED' });
    expect(failed.nodes.top_file!.status).toBe('DONE'); // the independent branch still delivered its file
    expect(deps.jobQueue.deadLetters).toHaveLength(1);

    broken = false;
    await retryFlowRun(deps, 'usr_1', run.runId);
    await drain(deps);
    const retried = (await deps.flowRuns.get(run.runId))!;
    expect(retried.status).toBe('DONE');
    expect(retried.nodes.engineering!.attempts).toBe(1); // not rebuilt
    expect(retried.nodes.by_location!.attempts).toBe(1); // counter reset by the retry
    await expect(retryFlowRun(deps, 'usr_1', run.runId)).rejects.toMatchObject({ status: 409 });
  });

  it('previews the first rows of a step, and keeps runs private', async () => {
    const deps = await testDeps({ employees: 800 });
    const flow = await createFlow(deps, 'usr_1', small);
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    await expect(previewFlowNode(deps, 'usr_1', run.runId, 'agg')).rejects.toMatchObject({ status: 409 }); // not built yet
    await drain(deps);
    const preview = await previewFlowNode(deps, 'usr_1', run.runId, 'out', 3);
    expect(preview.columns).toEqual(['location', 'people']);
    expect(preview.rows).toHaveLength(3);
    expect(preview.truncated).toBe(true);
    await expect(previewFlowNode(deps, 'usr_2', run.runId, 'agg')).rejects.toMatchObject({ status: 404 });
    await expect(getFlowRunForUser(deps, 'usr_2', run.runId)).rejects.toMatchObject({ status: 404 });
    await expect(startFlowRun(deps, 'usr_2', flow.flowId)).rejects.toMatchObject({ status: 404 });
  });

  it('snapshots the flow: editing it does not change a run in progress', async () => {
    const deps = await testDeps({ employees: 300 });
    const flow = await createFlow(deps, 'usr_1', small);
    const run = await startFlowRun(deps, 'usr_1', flow.flowId);
    const edited = structuredClone(small);
    (edited.nodes[1] as Extract<FlowNode, { type: 'aggregate' }>).config.groupBy = ['band'];
    await updateFlow(deps, 'usr_1', flow.flowId, edited);
    await drain(deps);
    const { run: done } = await getFlowRunForUser(deps, 'usr_1', run.runId);
    expect(done.nodes.out!.columns).toEqual(['location', 'people']);
  });

  it('can be scheduled: the scheduler tick starts a run', async () => {
    const deps = await testDeps({ employees: 300, now: new Date('2026-12-21T03:00:00Z') });
    const flow = await createFlow(deps, 'usr_1', small);
    await createSchedule(deps, 'usr_1', { name: 'Weekly flow', flowId: flow.flowId, rule: { kind: 'weekly', everyNWeeks: 1, weekday: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' } });
    await expect(createSchedule(deps, 'usr_2', { name: 'Not mine', flowId: flow.flowId, rule: { kind: 'monthlyDay', day: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' } })).rejects.toMatchObject({ status: 404 });
    await expect(createSchedule(deps, 'usr_1', { name: 'Both', flowId: flow.flowId, request: { reportType: 'salary_bands' }, rule: { kind: 'monthlyDay', day: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' } })).rejects.toMatchObject({ status: 400 });

    deps.setNow(new Date('2026-12-21T04:00:00Z')); // after Monday 09:00 IST
    expect(await runSchedulerTick(deps)).toEqual({ queued: 1, skipped: 0 });
    await drain(deps);
    const [run] = await deps.flowRuns.listByFlow(flow.flowId, 5);
    expect(run).toMatchObject({ status: 'DONE', scheduleId: expect.stringMatching(/^sch_/) });
  });
});
