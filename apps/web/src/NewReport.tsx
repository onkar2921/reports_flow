import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, DEPARTMENTS, LOCATIONS, REPORT_TITLES, api, type Draft, type Format, type ReportRequest, type ReportType } from './api';

interface Props {
  onCreated: () => void;
  onScheduled: () => void;
  onAuthLost: () => void;
}

/** Request a report with the form, or describe it in plain English and let the AI fill in the form. */
export function NewReport({ onCreated, onScheduled, onAuthLost }: Props) {
  const [aiEnabled, setAiEnabled] = useState(false);
  const [reportType, setReportType] = useState<ReportType>('headcount_by_department');
  const [format, setFormat] = useState<Format>('xlsx');
  const [departments, setDepartments] = useState<string[]>([]);
  const [locations, setLocations] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<{ draft: Draft; ruleText?: string } | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.reportTypes().then((r) => setAiEnabled(r.ai)).catch(() => undefined);
  }, []);

  const handle = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const formRequest = (): ReportRequest => ({
    reportType,
    format,
    filters: { ...(departments.length ? { departments } : {}), ...(locations.length ? { locations } : {}) },
  });

  const submitForm = (e: FormEvent) => {
    e.preventDefault();
    return handle(async () => {
      await api.createReport(formRequest());
      setMessage('Queued. It will appear below as soon as the worker picks it up.');
      onCreated();
    });
  };

  const askAi = (e: FormEvent) => {
    e.preventDefault();
    return handle(async () => setDraft(await api.parse(text)));
  };

  const confirmDraft = () =>
    handle(async () => {
      if (!draft) return;
      if (draft.draft.schedule) {
        await api.createSchedule(draft.draft.schedule.name, draft.draft.request, draft.draft.schedule.rule);
        setDraft(null);
        setText('');
        onScheduled();
      } else {
        await api.createReport(draft.draft.request);
        setDraft(null);
        setText('');
        setMessage('Queued from your request.');
        onCreated();
      }
    });

  return (
    <section className="card">
      <h2>New report</h2>

      {aiEnabled && (
        <form className="ai" onSubmit={askAi}>
          <label>
            Describe it in plain English
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Sales headcount by location as Excel, every 2nd Monday at 9am" maxLength={500} />
          </label>
          <button type="submit" disabled={busy || text.trim().length < 3}>
            Read my request
          </button>
        </form>
      )}

      {draft && (
        <div className="draft">
          <p>
            <strong>Here is how I read it:</strong> {draft.draft.explanation}
          </p>
          <ul>
            <li>Report: {REPORT_TITLES[draft.draft.request.reportType]} ({draft.draft.request.format.toUpperCase()})</li>
            {draft.draft.request.filters.departments && <li>Departments: {draft.draft.request.filters.departments.join(', ')}</li>}
            {draft.draft.request.filters.locations && <li>Locations: {draft.draft.request.filters.locations.join(', ')}</li>}
            {(draft.draft.request.filters.from || draft.draft.request.filters.to) && (
              <li>
                Dates: {draft.draft.request.filters.from ?? '…'} to {draft.draft.request.filters.to ?? 'today'}
              </li>
            )}
            {draft.ruleText && <li>Schedule: {draft.ruleText}</li>}
          </ul>
          <div className="row">
            <button onClick={confirmDraft} disabled={busy}>
              {draft.draft.schedule ? 'Create schedule' : 'Run report'}
            </button>
            <button className="secondary" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <form onSubmit={submitForm} className="grid">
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
          Departments
          <select multiple value={departments} onChange={(e) => setDepartments([...e.target.selectedOptions].map((o) => o.value))}>
            {DEPARTMENTS.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
        </label>
        <label>
          Locations
          <select multiple value={locations} onChange={(e) => setLocations([...e.target.selectedOptions].map((o) => o.value))}>
            {LOCATIONS.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button type="submit" disabled={busy}>
            Run report
          </button>
          <span className="muted">Leave departments and locations empty for all.</span>
        </div>
      </form>
      {message && <p className="ok">{message}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
