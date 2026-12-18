import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, REPORT_TITLES, api, type Flow, type ReportRequest, type Schedule } from './api';
import { describeFilters, fieldsOf, useCatalog } from './catalog';
import { IconCalendar, IconClock, IconFlow, IconPause, IconPlay, IconTrash, REPORT_ICONS } from './icons';
import { ReportBuilder, builderProblem } from './ReportBuilder';
import { useRuleForm } from './RuleFields';

export function Schedules({ version, onChanged, onAuthLost }: { version: number; onChanged: () => void; onAuthLost: () => void }) {
  const catalog = useCatalog();
  const [items, setItems] = useState<Schedule[] | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [name, setName] = useState('Weekly headcount');
  const [request, setRequest] = useState<ReportRequest>({ reportType: 'headcount_by_department', format: 'xlsx', filters: {} });
  const [flows, setFlows] = useState<Flow[]>([]);
  const { rule, fields: ruleFields } = useRuleForm();

  const def = catalog?.types.find((t) => t.reportType === request.reportType);
  const problem = builderProblem(def, request);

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

  const load = useCallback(
    () =>
      guard(async () => {
        const [schedules, flowList] = await Promise.all([api.listSchedules(), api.listFlows()]);
        setItems(schedules.items);
        setFlows(flowList.items);
      }),
    [guard],
  );
  useEffect(() => {
    load();
  }, [load, version]);

  const create = (e: FormEvent) => {
    e.preventDefault();
    setMessage('');
    return guard(async () => {
      const s = await api.createSchedule(name, request, rule());
      setMessage(`“${s.name}” saved. ${s.ruleText}.`);
      onChanged();
    });
  };

  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>New schedule</h2>
            <p className="sub">The same report, built automatically on a rhythm you choose.</p>
          </div>
        </div>

        {!catalog ? (
          <div className="skeleton" />
        ) : (
          <form onSubmit={create}>
            <ReportBuilder types={catalog.types} value={request} onChange={setRequest} />

            <section className="panel when">
              <header className="panel-head">
                <span className="panel-title">
                  <IconCalendar /> When
                </span>
              </header>
              <div className="when-grid">
                <label className="field">
                  <span>Name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
                </label>
                {ruleFields}
              </div>
            </section>

            <div className="submit-bar">
              <div className="submit-summary">
                <strong>{def?.title}</strong>
                <span>
                  {fieldsOf(def, request).length} columns
                  {describeFilters(request.filters).length > 0 ? ` · ${describeFilters(request.filters).join(' · ')}` : ' · no filters'}
                </span>
              </div>
              {problem && <span className="hint-bad">{problem}</span>}
              <button type="submit" className="primary big" disabled={Boolean(problem)}>
                <IconCalendar size={15} /> Create schedule
              </button>
            </div>
          </form>
        )}
        {message && <div className="toast ok">{message}</div>}
        {error && <div className="toast bad">{error}</div>}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>Your schedules</h2>
            <p className="sub">Checked every few minutes; each due run queues a report like any other.</p>
          </div>
        </div>
        {items === null ? (
          <div className="skeleton" />
        ) : items.length === 0 ? (
          <div className="empty">
            <IconClock size={28} />
            <strong>No schedules yet</strong>
            <span>Create one above and it will show up here with its next run time.</span>
          </div>
        ) : (
          <ul className="jobs">
            {items.map((s) => {
              const Icon = s.request ? REPORT_ICONS[s.request.reportType] : IconFlow;
              const sdef = s.request && catalog?.types.find((t) => t.reportType === s.request!.reportType);
              const flowName = s.flowId ? (flows.find((f) => f.flowId === s.flowId)?.name ?? 'Deleted flow') : '';
              return (
                <li key={s.scheduleId} className={`job${s.active ? '' : ' paused'}`}>
                  <span className="job-icon">
                    <Icon size={20} />
                  </span>
                  <div className="job-main">
                    <div className="job-title">
                      <strong>{s.name}</strong>
                      <span className="fmt">{s.request ? (s.request.format === 'xlsx' ? 'XLSX' : 'CSV') : 'FLOW'}</span>
                    </div>
                    <div className="summary-chips">
                      <span className="pill strong">{s.request ? REPORT_TITLES[s.request.reportType] : `Flow · ${flowName}`}</span>
                      <span className="pill accent">{s.ruleText}</span>
                      {s.request?.fields && <span className="pill">{fieldsOf(sdef || undefined, s.request).length} custom columns</span>}
                      {describeFilters(s.request?.filters ?? {}).map((t) => (
                        <span className="pill" key={t}>
                          {t}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="job-meta">
                    <span className={`status ${s.active ? 'done' : 'paused'}`}>{s.active ? 'Active' : 'Paused'}</span>
                    <span className="meta-line">{s.active ? `Next: ${new Date(s.nextRunAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : 'Not running'}</span>
                  </div>
                  <div className="job-actions">
                    <button className="secondary" onClick={() => guard(async () => (await api.updateSchedule(s.scheduleId, { active: !s.active }), load()))}>
                      {s.active ? <IconPause size={15} /> : <IconPlay size={15} />} {s.active ? 'Pause' : 'Resume'}
                    </button>
                    <button className="icon-btn danger" aria-label={`Delete ${s.name}`} onClick={() => guard(async () => (await api.deleteSchedule(s.scheduleId), load()))}>
                      <IconTrash size={16} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
