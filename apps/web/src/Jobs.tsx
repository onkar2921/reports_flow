import { useCallback, useEffect, useState } from 'react';
import { ApiError, REPORT_TITLES, api, type Job } from './api';
import { describeFilters, fieldsOf, useCatalog } from './catalog';
import { IconCheck, IconClock, IconDownload, IconRetry, IconSparkle, IconX, REPORT_ICONS } from './icons';

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

const STATUS_LABEL: Record<Job['status'], string> = { QUEUED: 'Queued', RUNNING: 'Building', DONE: 'Ready', FAILED: 'Failed' };

/** The user's recent jobs. Polls every 2 seconds while any job is still queued or running. */
export function Jobs({ version, onAuthLost }: { version: number; onAuthLost: () => void }) {
  const catalog = useCatalog();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setJobs((await api.listReports()).items);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError((err as Error).message);
    }
  }, [onAuthLost]);

  useEffect(() => {
    load();
  }, [load, version]);

  const list = jobs ?? [];
  const waiting = list.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING' || (j.status === 'DONE' && !j.insights && Date.now() - Date.parse(j.createdAt) < 60_000));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  // Ask for a fresh signed link at click time, because links expire after 15 minutes.
  const download = async (jobId: string) => {
    try {
      const { downloadUrl } = await api.getReport(jobId);
      if (downloadUrl) window.location.href = downloadUrl;
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const retry = async (jobId: string) => {
    try {
      await api.retry(jobId);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const done = list.filter((j) => j.status === 'DONE');
  const totalRows = done.reduce((n, j) => n + (j.rowCount ?? 0), 0);
  const avgSec = done.length ? done.reduce((n, j) => n + (j.durationMs ?? 0), 0) / done.length / 1000 : 0;
  const stats = [
    { label: 'Reports', value: list.length.toLocaleString(), tone: '' },
    { label: 'In progress', value: list.filter((j) => j.status === 'QUEUED' || j.status === 'RUNNING').length.toLocaleString(), tone: 'blue' },
    { label: 'Rows delivered', value: totalRows.toLocaleString(), tone: 'green' },
    { label: 'Avg build time', value: done.length ? `${avgSec.toFixed(1)} s` : '–', tone: 'violet' },
  ];

  return (
    <>
      <div className="stats">
        {stats.map((s) => (
          <div className={`stat ${s.tone}`} key={s.label}>
            <span>{s.label}</span>
            <strong>{s.value}</strong>
          </div>
        ))}
      </div>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>Your reports</h2>
            <p className="sub">The 25 most recent. Download links are created fresh each time you click.</p>
          </div>
          {list.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING') && (
            <span className="live">
              <span className="dot" /> Live
            </span>
          )}
        </div>
        {error && <div className="toast bad">{error}</div>}
        {jobs === null ? (
          <div className="skeleton" />
        ) : list.length === 0 ? (
          <div className="empty">
            <IconClock size={28} />
            <strong>No reports yet</strong>
            <span>Build your first one above. It runs in the background, so you never wait on the page.</span>
          </div>
        ) : (
          <ul className="jobs">
            {list.map((j) => {
              const Icon = REPORT_ICONS[j.request.reportType];
              const def = catalog?.types.find((t) => t.reportType === j.request.reportType);
              const cols = fieldsOf(def, j.request);
              return (
                <li key={j.jobId} className={`job ${j.status.toLowerCase()}`}>
                  <span className="job-icon">
                    <Icon size={20} />
                  </span>
                  <div className="job-main">
                    <div className="job-title">
                      <strong>{REPORT_TITLES[j.request.reportType]}</strong>
                      <span className="fmt">{j.request.format === 'xlsx' ? 'XLSX' : 'CSV'}</span>
                      {j.scheduleId && <span className="pill accent tiny">Scheduled</span>}
                    </div>
                    <div className="summary-chips">
                      {cols.length > 0 && (
                        <span className="pill" title={cols.map((c) => c.label).join(', ')}>
                          {j.request.fields ? `${cols.length} custom columns` : `${cols.length} default columns`}
                        </span>
                      )}
                      {describeFilters(j.request.filters).map((t) => (
                        <span className="pill" key={t}>
                          {t}
                        </span>
                      ))}
                    </div>
                    {j.insights && (
                      <ul className="insights">
                        {j.insights.map((i) => (
                          <li key={i}>
                            <IconSparkle size={13} /> {i}
                          </li>
                        ))}
                      </ul>
                    )}
                    {j.status === 'FAILED' && j.error && <div className="job-error">{j.error}</div>}
                  </div>
                  <div className="job-meta">
                    <span className={`status ${j.status.toLowerCase()}`}>
                      {j.status === 'DONE' ? <IconCheck size={12} /> : j.status === 'FAILED' ? <IconX size={12} /> : <span className="dot" />}
                      {STATUS_LABEL[j.status]}
                    </span>
                    <span className="meta-line">
                      {j.rowCount !== undefined ? `${j.rowCount.toLocaleString()} rows` : '—'}
                      {j.durationMs !== undefined && ` · ${(j.durationMs / 1000).toFixed(1)} s`}
                    </span>
                    <span className="meta-line" title={new Date(j.createdAt).toLocaleString()}>
                      {timeAgo(j.createdAt)}
                    </span>
                  </div>
                  <div className="job-actions">
                    {j.status === 'DONE' && (
                      <button className="primary" onClick={() => download(j.jobId)}>
                        <IconDownload size={15} /> Download
                      </button>
                    )}
                    {j.status === 'FAILED' && (
                      <button className="secondary" onClick={() => retry(j.jobId)}>
                        <IconRetry size={15} /> Retry
                      </button>
                    )}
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
