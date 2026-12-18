import { useState, type FormEvent } from 'react';
import { ApiError, REPORT_TITLES, api, type Draft, type ReportRequest } from './api';
import { describeFilters, fieldsOf, useCatalog } from './catalog';
import { IconPlay, IconSparkle } from './icons';
import { ReportBuilder, builderProblem } from './ReportBuilder';

interface Props {
  onCreated: () => void;
  onScheduled: () => void;
  onAuthLost: () => void;
}

const INITIAL: ReportRequest = { reportType: 'headcount_by_department', format: 'xlsx', filters: {} };

/** Build a report with the builder, or describe it in plain English and let the AI fill the builder in. */
export function NewReport({ onCreated, onScheduled, onAuthLost }: Props) {
  const catalog = useCatalog();
  const [request, setRequest] = useState<ReportRequest>(INITIAL);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<{ draft: Draft; ruleText?: string } | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const def = catalog?.types.find((t) => t.reportType === request.reportType);
  const problem = builderProblem(def, request);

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

  const run = (e: FormEvent) => {
    e.preventDefault();
    return handle(async () => {
      await api.createReport(request);
      setMessage(`${REPORT_TITLES[request.reportType]} is queued. Watch it build below.`);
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

  const editDraft = () => {
    if (!draft) return;
    setRequest({ ...draft.draft.request, filters: { ...draft.draft.request.filters } });
    setDraft(null);
  };

  const draftDef = draft && catalog?.types.find((t) => t.reportType === draft.draft.request.reportType);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>New report</h2>
          <p className="sub">Pick a report, choose its columns and filters, and it builds in the background.</p>
        </div>
      </div>

      {catalog?.ai && (
        <form className="ai-bar" onSubmit={askAi}>
          <IconSparkle className="ai-icon" size={20} />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Describe it: “Sales roster with salary and tenure, joined since 2022, as CSV”" maxLength={500} aria-label="Describe the report in plain English" />
          <button type="submit" className="ai-go" disabled={busy || text.trim().length < 3}>
            {busy && !draft ? 'Reading…' : 'Ask AI'}
          </button>
        </form>
      )}

      {draft && (
        <div className="draft">
          <div className="draft-head">
            <IconSparkle size={16} /> <strong>Here is how I read it</strong>
          </div>
          <p>{draft.draft.explanation}</p>
          <div className="summary-chips">
            <span className="pill strong">
              {REPORT_TITLES[draft.draft.request.reportType]} · {draft.draft.request.format.toUpperCase()}
            </span>
            {describeFilters(draft.draft.request.filters).map((t) => (
              <span className="pill" key={t}>
                {t}
              </span>
            ))}
            {draft.draft.request.fields && <span className="pill">{fieldsOf(draftDef ?? undefined, draft.draft.request).map((x) => x.label).join(' · ')}</span>}
            {draft.ruleText && <span className="pill accent">{draft.ruleText}</span>}
          </div>
          <div className="row">
            <button className="primary" onClick={confirmDraft} disabled={busy}>
              {draft.draft.schedule ? 'Create schedule' : 'Run report'}
            </button>
            {!draft.draft.schedule && (
              <button className="secondary" onClick={editDraft}>
                Edit in builder
              </button>
            )}
            <button className="ghost" onClick={() => setDraft(null)}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {!catalog ? (
        <div className="skeleton" />
      ) : (
        <form onSubmit={run}>
          <ReportBuilder types={catalog.types} value={request} onChange={setRequest} />
          <div className="submit-bar">
            <div className="submit-summary">
              <strong>{def?.title}</strong>
              <span>
                {fieldsOf(def, request).length} column{fieldsOf(def, request).length === 1 ? '' : 's'}
                {describeFilters(request.filters).length > 0 ? ` · ${describeFilters(request.filters).join(' · ')}` : ' · no filters'}
              </span>
            </div>
            {problem && <span className="hint-bad">{problem}</span>}
            <button type="submit" className="primary big" disabled={busy || Boolean(problem)}>
              <IconPlay size={15} /> Run report
            </button>
          </div>
        </form>
      )}

      {message && <div className="toast ok">{message}</div>}
      {error && <div className="toast bad">{error}</div>}
    </section>
  );
}
