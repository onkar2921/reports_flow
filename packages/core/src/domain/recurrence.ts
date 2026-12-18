/**
 * Recurring schedule math. All calculations happen in the schedule's own timezone
 * (so "9:00 every 2nd Monday" stays 9:00 local, even across daylight-saving changes),
 * and results are returned in UTC for storage.
 *
 * Rules:
 *  - weekly: every N weeks on a weekday, counted from the first run.
 *  - monthlyDay: day X of each month; in shorter months it runs on the last day (31 -> 30 or 28/29).
 *  - monthlyNthWeekday: the nth weekday of the month (e.g. 3rd Monday). If n = 5 and the month
 *    has only four, it runs on the last one. This choice is deliberate and documented.
 */
import { DateTime } from 'luxon';
import type { ScheduleRule } from './schemas.js';

function atTime(day: DateTime, timeOfDay: string): DateTime {
  const [h, m] = timeOfDay.split(':').map(Number);
  return day.set({ hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 });
}

/** The run time for a monthly rule inside the month that contains `month`. */
function monthlyCandidate(rule: Extract<ScheduleRule, { kind: 'monthlyDay' | 'monthlyNthWeekday' }>, month: DateTime) {
  const first = month.startOf('month');
  if (rule.kind === 'monthlyDay') {
    const day = Math.min(rule.day, first.daysInMonth ?? 28);
    return atTime(first.set({ day }), rule.timeOfDay);
  }
  // nth weekday: first matching weekday, then add whole weeks.
  const offset = (rule.weekday - first.weekday + 7) % 7;
  let target = first.plus({ days: offset + 7 * (rule.nth - 1) });
  if (target.month !== first.month) target = target.minus({ weeks: 1 }); // a 5th that does not exist -> last one
  return atTime(target, rule.timeOfDay);
}

/** First run strictly after `now`. */
export function firstRunAt(rule: ScheduleRule, now: Date): Date {
  const local = DateTime.fromJSDate(now, { zone: rule.timezone });
  if (rule.kind === 'weekly') {
    const offset = (rule.weekday - local.weekday + 7) % 7;
    let candidate = atTime(local.plus({ days: offset }), rule.timeOfDay);
    if (candidate <= local) candidate = candidate.plus({ weeks: 1 });
    return candidate.toUTC().toJSDate();
  }
  let candidate = monthlyCandidate(rule, local);
  if (candidate <= local) candidate = monthlyCandidate(rule, local.plus({ months: 1 }).startOf('month'));
  return candidate.toUTC().toJSDate();
}

/**
 * The run after `previous`, skipping any runs that are already in the past.
 * If the scheduler was down for a while, this returns the next *future* run,
 * so missed runs are not fired in a burst.
 */
export function nextRunAfter(rule: ScheduleRule, previous: Date, now: Date): Date {
  let current: DateTime<boolean> = DateTime.fromJSDate(previous, { zone: rule.timezone });
  const localNow = DateTime.fromJSDate(now, { zone: rule.timezone });
  for (let guard = 0; guard < 1000; guard++) {
    if (rule.kind === 'weekly') {
      current = atTime(current.plus({ weeks: rule.everyNWeeks }), rule.timeOfDay);
    } else {
      current = monthlyCandidate(rule, current.startOf('month').plus({ months: 1 }));
    }
    if (current > localNow) return current.toUTC().toJSDate();
  }
  throw new Error('Could not compute the next run within 1000 steps');
}

/** Human-readable description, used in the dashboard and in logs. */
export function describeRule(rule: ScheduleRule): string {
  const days = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const ordinal = (n: number) => ['', '1st', '2nd', '3rd', '4th', '5th'][n] ?? `${n}th`;
  const at = `at ${rule.timeOfDay} (${rule.timezone})`;
  if (rule.kind === 'weekly') {
    const every = rule.everyNWeeks === 1 ? 'Every week' : `Every ${rule.everyNWeeks} weeks`;
    return `${every} on ${days[rule.weekday]} ${at}`;
  }
  if (rule.kind === 'monthlyDay') return `Monthly on day ${rule.day} ${at}`;
  return `Monthly on the ${ordinal(rule.nth)} ${days[rule.weekday]} ${at}`;
}
