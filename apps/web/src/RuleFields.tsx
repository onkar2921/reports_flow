/** The "when" part of a schedule (repeat rule, day, time), shared by report and flow schedules. */
import { useState } from 'react';
import { WEEKDAYS, type Rule, type Weekday } from './api';
import { Segmented } from './ReportBuilder';

export const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function useRuleForm() {
  const [kind, setKind] = useState<Rule['kind']>('weekly');
  const [everyNWeeks, setEveryNWeeks] = useState(1);
  const [weekday, setWeekday] = useState<Weekday>(1);
  const [day, setDay] = useState(1);
  const [nth, setNth] = useState(1);
  const [timeOfDay, setTimeOfDay] = useState('09:00');

  const rule = (): Rule => {
    if (kind === 'weekly') return { kind, everyNWeeks, weekday, timeOfDay, timezone };
    if (kind === 'monthlyDay') return { kind, day, timeOfDay, timezone };
    return { kind, nth, weekday, timeOfDay, timezone };
  };

  const weekdaySelect = (
    <select value={weekday} onChange={(e) => setWeekday(Number(e.target.value) as Weekday)}>
      {WEEKDAYS.map((d, i) => (
        <option key={d} value={i + 1}>
          {d}
        </option>
      ))}
    </select>
  );

  const fields = (
    <>
      <div className="field wide">
        <span>Repeat</span>
        <Segmented<Rule['kind']>
          value={kind}
          options={[
            ['weekly', 'Every N weeks'],
            ['monthlyDay', 'Monthly on a day'],
            ['monthlyNthWeekday', 'Monthly on a weekday'],
          ]}
          onChange={setKind}
        />
      </div>
      {kind === 'weekly' && (
        <>
          <label className="field">
            <span>Every (weeks)</span>
            <input type="number" min={1} max={12} value={everyNWeeks} onChange={(e) => setEveryNWeeks(Number(e.target.value))} />
          </label>
          <label className="field">
            <span>On</span>
            {weekdaySelect}
          </label>
        </>
      )}
      {kind === 'monthlyDay' && (
        <label className="field">
          <span>Day of month</span>
          <input type="number" min={1} max={31} value={day} onChange={(e) => setDay(Number(e.target.value))} />
        </label>
      )}
      {kind === 'monthlyNthWeekday' && (
        <>
          <label className="field">
            <span>Which</span>
            <select value={nth} onChange={(e) => setNth(Number(e.target.value))}>
              {['1st', '2nd', '3rd', '4th', '5th (or last)'].map((label, i) => (
                <option key={label} value={i + 1}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Weekday</span>
            {weekdaySelect}
          </label>
        </>
      )}
      <label className="field">
        <span>Time · {timezone}</span>
        <input type="time" value={timeOfDay} onChange={(e) => setTimeOfDay(e.target.value)} required />
      </label>
    </>
  );

  return { rule, fields };
}
