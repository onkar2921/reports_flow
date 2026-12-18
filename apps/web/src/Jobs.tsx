import { useCallback, useEffect, useState } from 'react';
import { ApiError, REPORT_TITLES, api, type Job } from './api';

/** The user's recent jobs. Polls every 2 seconds while any job is still queued or running. */
export function Jobs({ version, onAuthLost }: { version: number; onAuthLost: () => void }) {
  const [jobs, setJobs] = useState<Job[]>([]);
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

  const waiting = jobs.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING' || (j.status === 'DONE' && !j.insights && Date.now() - Date.parse(j.createdAt) < 60_000));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  // Ask for a fresh signed link at click time, because links expire after 15 minutes.
  const download = async (jobId: string) => {
    const { downloadUrl } = await api.getReport(jobId);
    if (downloadUrl) window.location.href = downloadUrl;
  };

  const retry = async (jobId: string) => {
    await api.retry(jobId);
    load();
  };

  return (
    <section className="card">
      <h2>Your reports</h2>
      {error && <p className="error">{error}</p>}
      {jobs.length === 0 ? (
        <p className="muted">No reports yet. Run one above.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Report</th>
              <th>Status</th>
              <th>Rows</th>
              <th>Time</th>
              <th>Requested</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.jobId}>
                <td>
                  {REPORT_TITLES[j.request.reportType]} <span className="muted">{j.request.format.toUpperCase()}</span>
                  {j.scheduleId && <span className="badge">scheduled</span>}
                  {j.insights && (
                    <ul className="insights">
                      {j.insights.map((i) => (
                        <li key={i}>{i}</li>
                      ))}
                    </ul>
                  )}
                  {j.status === 'FAILED' && j.error && <div className="error small">{j.error}</div>}
                </td>
                <td>
                  <span className={`status ${j.status.toLowerCase()}`}>{j.status}</span>
                </td>
                <td>{j.rowCount?.toLocaleString() ?? '–'}</td>
                <td>{j.durationMs !== undefined ? `${(j.durationMs / 1000).toFixed(1)} s` : '–'}</td>
                <td>{new Date(j.createdAt).toLocaleString()}</td>
                <td>
                  {j.status === 'DONE' && <button onClick={() => download(j.jobId)}>Download</button>}
                  {j.status === 'FAILED' && (
                    <button className="secondary" onClick={() => retry(j.jobId)}>
                      Retry
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
