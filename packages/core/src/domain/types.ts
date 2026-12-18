/**
 * Domain types shared by the API, the Lambda workers and the tests.
 * Nothing in this file knows about AWS: that is the job of the adapters.
 */
import type { ReportRequest, ScheduleRule } from './schemas.js';

export type JobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

export interface User {
  userId: string;
  email: string;
  passwordHash: string;
  createdAt: string;
}

/** Small, aggregated numbers about a finished report. Safe to send to the AI model: no employee-level rows. */
export interface ReportStats {
  rowCount: number;
  /** Top groups for aggregate reports, e.g. [{ label: 'Sales', value: 1830 }]. */
  topGroups: { label: string; value: number }[];
  /** Extra totals, e.g. { activeHeadcount: 91234, exits: 4120 }. */
  totals: Record<string, number>;
}

export interface Job {
  jobId: string;
  userId: string;
  request: ReportRequest;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** While RUNNING, another worker may take over the job only after this time. */
  leaseUntil?: string;
  attempts: number;
  /** Fixed per job, so a retry overwrites the same file instead of creating a second one. */
  fileKey: string;
  rowCount?: number;
  durationMs?: number;
  stats?: ReportStats;
  insights?: string[];
  error?: string;
  scheduleId?: string;
  /** Correlation id that follows the job through API, queue, worker and logs. */
  traceId: string;
}

export interface Schedule {
  scheduleId: string;
  userId: string;
  name: string;
  /** What to run: a report request, or a flow (exactly one of the two). */
  request?: ReportRequest;
  flowId?: string;
  rule: ScheduleRule;
  active: boolean;
  /** Next run in UTC (ISO 8601). */
  nextRunAt: string;
  lastRunAt?: string;
  createdAt: string;
}

/** Message sent through the jobs queue and the insights queue. Kept tiny on purpose: the job lives in the database. */
export interface JobMessage {
  jobId: string;
  traceId: string;
}

export interface Employee {
  employeeId: string;
  name: string;
  email: string;
  department: string;
  location: string;
  title: string;
  level: number;
  band: string;
  salary: number;
  joinDate: string;
  exitDate: string | null;
  status: 'ACTIVE' | 'EXITED';
}
