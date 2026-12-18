/**
 * Recurring schedules: CRUD for the API, and the scheduler tick that queues due runs.
 */
import { ulid } from 'ulid';
import { badRequest, notFound } from '../errors.js';
import { firstRunAt, nextRunAfter } from '../domain/recurrence.js';
import { createScheduleSchema, updateScheduleSchema } from '../domain/schemas.js';
import type { Schedule } from '../domain/types.js';
import type { Deps } from '../ports.js';
import { createReportJob, newTraceId } from './jobs.js';
import { getFlowForUser, startFlowRun } from '../flows/usecases.js';

export async function createSchedule(deps: Deps, userId: string, input: unknown): Promise<Schedule> {
  const parsed = createScheduleSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid schedule', parsed.error.issues);
  if (parsed.data.flowId) await getFlowForUser(deps, userId, parsed.data.flowId); // 404 unless it is theirs
  const now = deps.clock.now();
  const schedule: Schedule = {
    scheduleId: `sch_${ulid()}`,
    userId,
    name: parsed.data.name,
    ...(parsed.data.request ? { request: parsed.data.request } : {}),
    ...(parsed.data.flowId ? { flowId: parsed.data.flowId } : {}),
    rule: parsed.data.rule,
    active: true,
    nextRunAt: firstRunAt(parsed.data.rule, now).toISOString(),
    createdAt: now.toISOString(),
  };
  await deps.schedules.create(schedule);
  deps.logger.info({ scheduleId: schedule.scheduleId, userId, nextRunAt: schedule.nextRunAt, event: 'schedule.created' }, 'schedule created');
  return schedule;
}

async function ownSchedule(deps: Deps, userId: string, scheduleId: string) {
  const schedule = await deps.schedules.get(scheduleId);
  if (!schedule || schedule.userId !== userId) throw notFound('Schedule');
  return schedule;
}

export async function updateSchedule(deps: Deps, userId: string, scheduleId: string, input: unknown): Promise<Schedule> {
  const parsed = updateScheduleSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid schedule change', parsed.error.issues);
  const schedule = await ownSchedule(deps, userId, scheduleId);
  const changes: Partial<Schedule> = { ...parsed.data };
  const rule = parsed.data.rule ?? schedule.rule;
  // A new rule, or resuming a paused schedule, restarts the clock from now.
  if (parsed.data.rule || (parsed.data.active === true && !schedule.active)) {
    changes.nextRunAt = firstRunAt(rule, deps.clock.now()).toISOString();
  }
  await deps.schedules.update(scheduleId, changes);
  return { ...schedule, ...changes };
}

export async function deleteSchedule(deps: Deps, userId: string, scheduleId: string) {
  await ownSchedule(deps, userId, scheduleId);
  await deps.schedules.delete(scheduleId);
}

/**
 * One scheduler tick. Runs every 15 minutes in production.
 *
 * For each due schedule: first move nextRunAt forward with a conditional write, and only
 * the caller that wins that write queues the job. Two overlapping ticks can never queue
 * the same run twice, and a scheduler that was down for hours queues each schedule once.
 */
export async function runSchedulerTick(deps: Deps): Promise<{ queued: number; skipped: number }> {
  const now = deps.clock.now();
  const traceId = newTraceId();
  const log = deps.logger.child({ traceId, event: 'scheduler.tick' });
  const due = await deps.schedules.findDue(now, 100);
  let queued = 0;
  let skipped = 0;
  for (const schedule of due) {
    const next = nextRunAfter(schedule.rule, new Date(schedule.nextRunAt), now).toISOString();
    const won = await deps.schedules.advance(schedule.scheduleId, schedule.nextRunAt, next, now.toISOString());
    if (!won) {
      skipped++;
      continue;
    }
    try {
      if (schedule.flowId) await startFlowRun(deps, schedule.userId, schedule.flowId, { scheduleId: schedule.scheduleId });
      else await createReportJob(deps, schedule.userId, schedule.request, { scheduleId: schedule.scheduleId, traceId: newTraceId() });
      queued++;
      log.info({ scheduleId: schedule.scheduleId, nextRunAt: next }, 'scheduled run queued');
    } catch (error) {
      log.error({ err: error, scheduleId: schedule.scheduleId }, 'could not queue scheduled run');
    }
  }
  log.info({ due: due.length, queued, skipped }, 'scheduler tick finished');
  return { queued, skipped };
}
