import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, REPORT_TITLES, WEEKDAYS, api, type Format, type ReportType, type Rule, type Schedule, type Weekday } from './api';

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function Schedules({ version, onChanged, onAuthLost }: { version: number; onChanged: () => void; onAuthLost: () => void }) {
  const [items, setItems] = useState<Schedule[]>([]);
  const [error, setError] = useState('');
  const [name, setName] = useState('Weekly headcount');
  const [reportType, setReportType] = useState<ReportType>('headcount_by_department');
  const [format, setFormat] = useState<Format>('xlsx');
  const [kind, setKind] = useState<Rule['kind']>('weekly');
  const [everyNWeeks, setEveryNWeeks] = useState(1);
  const [weekday, setWeekday] = useState<Weekday>(1);
  const [day, setDay] = useState(1);
  const [nth, setNth] = useState(1);
  const [timeOfDay, setTimeOfDay] = useState('09:00');

  const guard = useCallback(
    async (work: () => Promise<void>) => {
      try {
        setError('');
        await work();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return onAuthLost();
        setError((err as Error).message);
      }
    },
    [onAuthLost],
  );

  const load = useCallback(() => guard(async () => setItems((await api.listSchedules()).items)), [guard]);
  useEffect(() => {
    load();
  }, [load, version]);

  const rule = (): Rule => {
    if (kind === 'weekly') return { kind, everyNWeeks, weekday, timeOfDay, timezone };
    if (kind === 'monthlyDay') return { kind, day, timeOfDay, timezone };
    return { kind, nth, weekday, timeOfDay, timezone };
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    return guard(async () => {
      await api.createSchedule(name, { reportType, format, filters: {} }, rule());
      onChanged();
    });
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

  return (
    <>
      <section className="card">
        <h2>New schedule</h2>
        <form className="grid" onSubmit={create}>
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
          </label>
          <label>
            Report
            <select value={reportType} onChange={(e) => setReportType(e.target.value as ReportType)}>
              {Object.entries(REPORT_TITLES).map(([value, title]) => (
                <option key={value} value={value}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          <label>
            Format
            <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
              <option value="xlsx">Excel</option>
              <option value="csv">CSV</option>
            </select>
          </label>
          <label>
            Repeat
            <select value={kind} onChange={(e) => setKind(e.target.value as Rule['kind'])}>
              <option value="weekly">Every N weeks</option>
              <option value="monthlyDay">Monthly on a day</option>
              <option value="monthlyNthWeekday">Monthly on the nth weekday</option>
            </select>
          </label>
          {kind === 'weekly' && (
            <>
              <label>
                Every
                <input type="number" min={1} max={12} value={everyNWeeks} onChange={(e) => setEveryNWeeks(Number(e.target.value))} /> weeks
              </label>
              <label>On {weekdaySelect}</label>
            </>
          )}
          {kind === 'monthlyDay' && (
            <label>
              Day of month
              <input type="number" min={1} max={31} value={day} onChange={(e) => setDay(Number(e.target.value))} />
            </label>
          )}
          {kind === 'monthlyNthWeekday' && (
            <>
              <label>
                Which
                <select value={nth} onChange={(e) => setNth(Number(e.target.value))}>
                  {['1st', '2nd', '3rd', '4th', '5th (or last)'].map((label, i) => (
                    <option key={label} value={i + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>Weekday {weekdaySelect}</label>
            </>
          )}
          <label>
            Time ({timezone})
            <input type="time" value={timeOfDay} onChange={(e) => setTimeOfDay(e.target.value)} required />
          </label>
          <div className="actions">
            <button type="submit">Create schedule</button>
          </div>
        </form>
        {error && <p className="error">{error}</p>}
      </section>

      <section className="card">
        <h2>Your schedules</h2>
        {items.length === 0 ? (
          <p className="muted">No schedules yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Report</th>
                <th>When</th>
                <th>Next run</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.scheduleId} className={s.active ? '' : 'paused'}>
                  <td>{s.name}</td>
                  <td>
                    {REPORT_TITLES[s.request.reportType]} <span className="muted">{s.request.format.toUpperCase()}</span>
                  </td>
                  <td>{s.ruleText}</td>
                  <td>{s.active ? new Date(s.nextRunAt).toLocaleString() : 'Paused'}</td>
                  <td className="row">
                    <button className="secondary" onClick={() => guard(async () => (await api.updateSchedule(s.scheduleId, { active: !s.active }), load()))}>
                      {s.active ? 'Pause' : 'Resume'}
                    </button>
                    <button className="secondary danger" onClick={() => guard(async () => (await api.deleteSchedule(s.scheduleId), load()))}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
