import { describe, expect, it } from 'vitest';
import { describeRule, firstRunAt, nextRunAfter } from '../src/domain/recurrence.js';
import type { ScheduleRule } from '../src/domain/schemas.js';

const IST = 'Asia/Kolkata';
const at = (iso: string) => new Date(iso);

describe('weekly rules', () => {
  const rule: ScheduleRule = { kind: 'weekly', everyNWeeks: 2, weekday: 1, timeOfDay: '09:00', timezone: IST };

  it('first run is the next matching weekday at the local time', () => {
    // Friday 18 Dec 2026, 15:30 IST -> Monday 21 Dec 2026, 09:00 IST = 03:30 UTC
    expect(firstRunAt(rule, at('2026-12-18T10:00:00Z')).toISOString()).toBe('2026-12-21T03:30:00.000Z');
  });

  it('first run moves a week ahead if today is the weekday but the time has passed', () => {
    // Monday 21 Dec 2026, 10:00 IST
    expect(firstRunAt(rule, at('2026-12-21T04:30:00Z')).toISOString()).toBe('2026-12-28T03:30:00.000Z');
  });

  it('next run is N weeks after the previous one', () => {
    expect(nextRunAfter(rule, at('2026-12-21T03:30:00Z'), at('2026-12-21T03:31:00Z')).toISOString()).toBe('2027-01-04T03:30:00.000Z');
  });

  it('skips runs missed while the scheduler was down, instead of firing them in a burst', () => {
    // Previous run 21 Dec; scheduler comes back on 1 Feb -> next future run, not 4 Jan, 18 Jan...
    expect(nextRunAfter(rule, at('2026-12-21T03:30:00Z'), at('2027-02-01T00:00:00Z')).toISOString()).toBe('2027-02-01T03:30:00.000Z');
  });

  it('keeps the local time across daylight-saving changes', () => {
    const ny: ScheduleRule = { kind: 'weekly', everyNWeeks: 1, weekday: 1, timeOfDay: '09:00', timezone: 'America/New_York' };
    // Monday 2 Mar 2026 09:00 EST (14:00 UTC); DST starts 8 Mar -> Monday 9 Mar 09:00 EDT (13:00 UTC)
    expect(nextRunAfter(ny, at('2026-03-02T14:00:00Z'), at('2026-03-02T15:00:00Z')).toISOString()).toBe('2026-03-09T13:00:00.000Z');
  });
});

describe('monthly on a day', () => {
  const rule: ScheduleRule = { kind: 'monthlyDay', day: 31, timeOfDay: '08:00', timezone: 'UTC' };

  it('uses the last day of shorter months', () => {
    expect(nextRunAfter(rule, at('2027-01-31T08:00:00Z'), at('2027-01-31T09:00:00Z')).toISOString()).toBe('2027-02-28T08:00:00.000Z');
    expect(nextRunAfter(rule, at('2027-02-28T08:00:00Z'), at('2027-02-28T09:00:00Z')).toISOString()).toBe('2027-03-31T08:00:00.000Z');
  });

  it('handles leap years', () => {
    expect(nextRunAfter(rule, at('2028-01-31T08:00:00Z'), at('2028-01-31T09:00:00Z')).toISOString()).toBe('2028-02-29T08:00:00.000Z');
  });
});

describe('monthly on the nth weekday', () => {
  it('finds the 3rd Monday', () => {
    const rule: ScheduleRule = { kind: 'monthlyNthWeekday', nth: 3, weekday: 1, timeOfDay: '09:00', timezone: 'UTC' };
    // 3rd Monday of January 2027 is the 18th
    expect(firstRunAt(rule, at('2026-12-31T00:00:00Z')).toISOString()).toBe('2027-01-18T09:00:00.000Z');
    expect(nextRunAfter(rule, at('2027-01-18T09:00:00Z'), at('2027-01-18T10:00:00Z')).toISOString()).toBe('2027-02-15T09:00:00.000Z');
  });

  it('uses the last one when a 5th does not exist', () => {
    const rule: ScheduleRule = { kind: 'monthlyNthWeekday', nth: 5, weekday: 1, timeOfDay: '09:00', timezone: 'UTC' };
    // March 2027 has five Mondays (29th); February 2027 has four (last is the 22nd)
    expect(nextRunAfter(rule, at('2027-01-25T09:00:00Z'), at('2027-01-26T00:00:00Z')).toISOString()).toBe('2027-02-22T09:00:00.000Z');
    expect(nextRunAfter(rule, at('2027-02-22T09:00:00Z'), at('2027-02-23T00:00:00Z')).toISOString()).toBe('2027-03-29T09:00:00.000Z');
  });
});

describe('describeRule', () => {
  it('reads like a sentence', () => {
    expect(describeRule({ kind: 'monthlyNthWeekday', nth: 2, weekday: 1, timeOfDay: '09:00', timezone: IST })).toBe('Monthly on the 2nd Monday at 09:00 (Asia/Kolkata)');
    expect(describeRule({ kind: 'weekly', everyNWeeks: 2, weekday: 5, timeOfDay: '18:30', timezone: IST })).toBe('Every 2 weeks on Friday at 18:30 (Asia/Kolkata)');
  });
});
