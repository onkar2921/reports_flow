import { describe, expect, it } from 'vitest';
import { draftJsonSchema } from '../src/adapters/anthropic.js';
import { parseNaturalLanguage } from '../src/usecases/ai.js';
import { createSchedule, runSchedulerTick, updateSchedule } from '../src/usecases/schedules.js';
import type { Llm } from '../src/ports.js';
import { testDeps } from './helpers.js';

const request = { reportType: 'headcount_by_department', format: 'xlsx' } as const;
const rule = { kind: 'weekly', everyNWeeks: 1, weekday: 1, timeOfDay: '09:00', timezone: 'UTC' } as const;

describe('scheduler', () => {
  it('queues a due schedule once and moves it to the next run', async () => {
    const deps = await testDeps({ now: new Date('2026-12-18T10:00:00Z') });
    const s = await createSchedule(deps, 'usr_1', { name: 'Weekly headcount', request, rule });
    expect(s.nextRunAt).toBe('2026-12-21T09:00:00.000Z');

    deps.setNow(new Date('2026-12-21T09:05:00Z'));
    expect(await runSchedulerTick(deps)).toEqual({ queued: 1, skipped: 0 });
    expect(deps.jobQueue.pending).toHaveLength(1);
    expect((await deps.schedules.get(s.scheduleId))?.nextRunAt).toBe('2026-12-28T09:00:00.000Z');

    // A second tick in the same window finds nothing due.
    expect(await runSchedulerTick(deps)).toEqual({ queued: 0, skipped: 0 });
  });

  it('two overlapping ticks never queue the same run twice', async () => {
    const deps = await testDeps({ now: new Date('2026-12-18T10:00:00Z') });
    await createSchedule(deps, 'usr_1', { name: 'Weekly headcount', request, rule });
    deps.setNow(new Date('2026-12-21T09:05:00Z'));
    const results = await Promise.all([runSchedulerTick(deps), runSchedulerTick(deps)]);
    expect(results.reduce((n, r) => n + r.queued, 0)).toBe(1);
    expect(deps.jobQueue.pending).toHaveLength(1);
  });

  it('paused schedules do not run, and resuming restarts from now', async () => {
    const deps = await testDeps({ now: new Date('2026-12-18T10:00:00Z') });
    const s = await createSchedule(deps, 'usr_1', { name: 'Weekly headcount', request, rule });
    await updateSchedule(deps, 'usr_1', s.scheduleId, { active: false });
    deps.setNow(new Date('2027-01-10T00:00:00Z'));
    expect((await runSchedulerTick(deps)).queued).toBe(0);
    const resumed = await updateSchedule(deps, 'usr_1', s.scheduleId, { active: true });
    expect(resumed.nextRunAt).toBe('2027-01-11T09:00:00.000Z');
  });

  it('rejects invalid rules and other users', async () => {
    const deps = await testDeps();
    await expect(createSchedule(deps, 'usr_1', { name: 'x', request, rule: { ...rule, timezone: 'Mars/Base' } })).rejects.toMatchObject({ status: 400 });
    const s = await createSchedule(deps, 'usr_1', { name: 'Weekly headcount', request, rule });
    await expect(updateSchedule(deps, 'usr_2', s.scheduleId, { active: false })).rejects.toMatchObject({ status: 404 });
  });
});

describe('plain-English requests', () => {
  const fakeLlm = (answer: unknown): Llm => ({ parseReportRequest: async () => answer, summarize: async () => [] });

  it('accepts a valid draft from the model', async () => {
    const deps = await testDeps({
      llm: fakeLlm({
        request: { reportType: 'headcount_by_department', format: 'xlsx', filters: { departments: ['Sales'] } },
        schedule: { name: 'Sales headcount', rule: { kind: 'monthlyNthWeekday', nth: 2, weekday: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' } },
        explanation: 'Monthly Sales headcount on the 2nd Monday.',
      }),
    });
    const draft = await parseNaturalLanguage(deps, 'Sales headcount every 2nd Monday', 'Asia/Kolkata');
    expect(draft.schedule?.rule.kind).toBe('monthlyNthWeekday');
  });

  it('rejects a draft that invents a department, so it never reaches the queue', async () => {
    const deps = await testDeps({ llm: fakeLlm({ request: { reportType: 'employee_roster', filters: { departments: ['Space Program'] } }, explanation: '' }) });
    await expect(parseNaturalLanguage(deps, 'roster for space program', 'UTC')).rejects.toMatchObject({ status: 400 });
    expect(deps.jobQueue.pending).toHaveLength(0);
  });

  it('says clearly when AI is not configured', async () => {
    const deps = await testDeps();
    await expect(parseNaturalLanguage(deps, 'anything at all', 'UTC')).rejects.toMatchObject({ status: 503 });
  });

  it('builds a JSON schema for the model from the same zod schema the API uses', () => {
    const schema = draftJsonSchema() as { type: string; properties: Record<string, { properties?: Record<string, { enum?: string[] }> }> };
    expect(schema.type).toBe('object');
    expect(schema.properties.request?.properties?.reportType?.enum).toContain('attrition_summary');
  });
});
