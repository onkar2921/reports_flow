/** Tiny API client. The JWT lives in sessionStorage, so closing the tab signs you out. */

export type ReportType = 'employee_roster' | 'headcount_by_department' | 'attrition_summary' | 'salary_bands';
export type Format = 'csv' | 'xlsx';
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface ReportRequest {
  reportType: ReportType;
  format: Format;
  filters: { departments?: string[]; locations?: string[]; status?: 'ACTIVE' | 'EXITED' | 'ALL'; from?: string; to?: string };
}

export type Rule =
  | { kind: 'weekly'; everyNWeeks: number; weekday: Weekday; timeOfDay: string; timezone: string }
  | { kind: 'monthlyDay'; day: number; timeOfDay: string; timezone: string }
  | { kind: 'monthlyNthWeekday'; nth: number; weekday: Weekday; timeOfDay: string; timezone: string };

export interface Job {
  jobId: string;
  request: ReportRequest;
  status: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
  createdAt: string;
  rowCount?: number;
  durationMs?: number;
  insights?: string[];
  error?: string;
  scheduleId?: string;
  attempts: number;
}

export interface Schedule {
  scheduleId: string;
  name: string;
  request: ReportRequest;
  rule: Rule;
  ruleText: string;
  active: boolean;
  nextRunAt: string;
  lastRunAt?: string;
}

export interface Draft {
  request: ReportRequest;
  schedule?: { name: string; rule: Rule };
  explanation: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const TOKEN_KEY = 'reportflow.token';
export const session = {
  get: () => sessionStorage.getItem(TOKEN_KEY),
  set: (t: string) => sessionStorage.setItem(TOKEN_KEY, t),
  clear: () => sessionStorage.removeItem(TOKEN_KEY),
};

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = session.get();
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token) session.clear();
    throw new ApiError(res.status, data?.error?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  signup: (email: string, password: string) => call<{ token: string }>('POST', '/api/auth/signup', { email, password }),
  login: (email: string, password: string) => call<{ token: string }>('POST', '/api/auth/login', { email, password }),
  reportTypes: () => call<{ reportTypes: { reportType: ReportType; title: string; description: string }[]; ai: boolean }>('GET', '/api/report-types'),
  createReport: (request: ReportRequest) => call<{ jobId: string }>('POST', '/api/reports', request),
  listReports: () => call<{ items: Job[] }>('GET', '/api/reports?limit=25'),
  getReport: (id: string) => call<{ job: Job; downloadUrl?: string }>('GET', `/api/reports/${id}`),
  retry: (id: string) => call<void>('POST', `/api/reports/${id}/retry`),
  parse: (text: string) =>
    call<{ draft: Draft; ruleText?: string }>('POST', '/api/ai/parse', { text, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  listSchedules: () => call<{ items: Schedule[] }>('GET', '/api/schedules'),
  createSchedule: (name: string, request: ReportRequest, rule: Rule) => call<Schedule>('POST', '/api/schedules', { name, request, rule }),
  updateSchedule: (id: string, changes: { active?: boolean }) => call<Schedule>('PATCH', `/api/schedules/${id}`, changes),
  deleteSchedule: (id: string) => call<void>('DELETE', `/api/schedules/${id}`),
};

export const DEPARTMENTS = ['Engineering', 'Sales', 'Marketing', 'Finance', 'HR', 'Operations', 'Customer Support', 'Product'];
export const LOCATIONS = ['Pune', 'Bengaluru', 'Hyderabad', 'Mumbai', 'Delhi', 'Chennai', 'Singapore', 'Dubai'];
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const REPORT_TITLES: Record<ReportType, string> = {
  employee_roster: 'Employee roster',
  headcount_by_department: 'Headcount by department',
  attrition_summary: 'Attrition summary',
  salary_bands: 'Salary bands',
};
