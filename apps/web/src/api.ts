/** Tiny API client. The JWT lives in sessionStorage, so closing the tab signs you out. */

export type ReportType = 'employee_roster' | 'headcount_by_department' | 'attrition_summary' | 'salary_bands';
export type Format = 'csv' | 'xlsx';
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type Status = 'ACTIVE' | 'EXITED' | 'ALL';

export interface Filters {
  departments?: string[];
  locations?: string[];
  bands?: string[];
  status?: Status;
  from?: string;
  to?: string;
  joinedFrom?: string;
  joinedTo?: string;
  minSalary?: number;
  maxSalary?: number;
}
export type FilterKey = keyof Filters;

export interface ReportRequest {
  reportType: ReportType;
  format: Format;
  filters: Filters;
  /** Columns in order; omitted means the report's defaults. */
  fields?: string[];
}

export interface FieldDef {
  key: string;
  label: string;
  kind: 'column' | 'dimension' | 'metric';
  default: boolean;
}

export interface ReportTypeDef {
  reportType: ReportType;
  title: string;
  description: string;
  filters: FilterKey[];
  fields: FieldDef[];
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
  request?: ReportRequest;
  flowId?: string;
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

// --- Flows (DAG pipelines) ---------------------------------------------------------------

export type NodeType = 'source' | 'filter' | 'derive' | 'aggregate' | 'join' | 'union' | 'sort' | 'select' | 'output';
export type Scalar = string | number;
export type CondOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'notIn' | 'contains' | 'isEmpty' | 'notEmpty';
export interface Condition {
  field: string;
  op: CondOp;
  value?: Scalar | Scalar[];
}
export type Operand = { field: string } | { value: number };
export type DeriveCol =
  | { kind: 'math'; name: string; op: 'add' | 'sub' | 'mul' | 'div'; left: Operand; right: Operand; round: number }
  | { kind: 'year'; name: string; field: string }
  | { kind: 'bucket'; name: string; field: string; size: number }
  | { kind: 'concat'; name: string; fields: string[]; separator: string }
  | { kind: 'constant'; name: string; value: Scalar };
export type MetricOp = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'countDistinct';
export interface Metric {
  op: MetricOp;
  field?: string;
  as: string;
}

interface NodeBase {
  id: string;
  label?: string;
  inputs: string[];
}
export type FlowNode = NodeBase &
  (
    | { type: 'source'; config: { filters: Filters } }
    | { type: 'filter'; config: { match: 'all' | 'any'; conditions: Condition[] } }
    | { type: 'derive'; config: { columns: DeriveCol[] } }
    | { type: 'aggregate'; config: { groupBy: string[]; metrics: Metric[] } }
    | { type: 'join'; config: { how: 'inner' | 'left'; on: { left: string; right: string }[] } }
    | { type: 'union'; config: Record<string, never> }
    | { type: 'sort'; config: { by: { field: string; dir: 'asc' | 'desc' }[]; limit?: number } }
    | { type: 'select'; config: { columns: { field: string; as?: string }[] } }
    | { type: 'output'; config: { name: string; format: Format } }
  );

export interface FlowDefinition {
  name: string;
  description?: string;
  nodes: FlowNode[];
}
export interface Flow extends FlowDefinition {
  flowId: string;
  createdAt: string;
  updatedAt: string;
}
export interface FlowTemplate {
  id: string;
  title: string;
  description: string;
  definition: FlowDefinition;
}
export interface Column {
  name: string;
  type: 'string' | 'number' | 'date';
}
export interface Issue {
  nodeId?: string;
  message: string;
}
export interface Validation {
  valid: boolean;
  errors: Issue[];
  warnings: Issue[];
  columns: Record<string, Column[]>;
  order: string[];
}
export type NodeStatus = 'PENDING' | 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED';
export interface NodeRun {
  status: NodeStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  rowCount?: number;
  durationMs?: number;
  columns?: string[];
  error?: string;
}
export interface FlowRun {
  runId: string;
  flowId: string;
  flowName: string;
  definition: FlowDefinition;
  status: 'RUNNING' | 'DONE' | 'FAILED';
  nodes: Record<string, NodeRun>;
  createdAt: string;
  finishedAt?: string;
  traceId: string;
  scheduleId?: string;
}
export interface Preview {
  columns: string[];
  rows: Record<string, Scalar | null>[];
  rowCount: number;
  truncated: boolean;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly details?: unknown) {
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
    throw new ApiError(res.status, data?.error?.message ?? `Request failed (${res.status})`, data?.error?.details);
  }
  return data as T;
}

export const api = {
  signup: (email: string, password: string) => call<{ token: string }>('POST', '/api/auth/signup', { email, password }),
  login: (email: string, password: string) => call<{ token: string }>('POST', '/api/auth/login', { email, password }),
  reportTypes: () => call<{ reportTypes: ReportTypeDef[]; ai: boolean }>('GET', '/api/report-types'),
  createReport: (request: ReportRequest) => call<{ jobId: string }>('POST', '/api/reports', request),
  listReports: () => call<{ items: Job[] }>('GET', '/api/reports?limit=25'),
  getReport: (id: string) => call<{ job: Job; downloadUrl?: string }>('GET', `/api/reports/${id}`),
  retry: (id: string) => call<void>('POST', `/api/reports/${id}/retry`),
  parse: (text: string) =>
    call<{ draft: Draft; ruleText?: string }>('POST', '/api/ai/parse', { text, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  listSchedules: () => call<{ items: Schedule[] }>('GET', '/api/schedules'),
  createSchedule: (name: string, request: ReportRequest, rule: Rule) => call<Schedule>('POST', '/api/schedules', { name, request, rule }),
  createFlowSchedule: (name: string, flowId: string, rule: Rule) => call<Schedule>('POST', '/api/schedules', { name, flowId, rule }),
  flowTemplates: () => call<{ items: FlowTemplate[] }>('GET', '/api/flow-templates'),
  validateFlow: (def: FlowDefinition) => call<Validation>('POST', '/api/flows/validate', def),
  listFlows: () => call<{ items: Flow[] }>('GET', '/api/flows'),
  createFlow: (def: FlowDefinition) => call<Flow>('POST', '/api/flows', def),
  updateFlow: (id: string, def: FlowDefinition) => call<Flow>('PUT', `/api/flows/${id}`, def),
  deleteFlow: (id: string) => call<void>('DELETE', `/api/flows/${id}`),
  runFlow: (id: string) => call<{ runId: string }>('POST', `/api/flows/${id}/runs`),
  listFlowRuns: (id: string) => call<{ items: FlowRun[] }>('GET', `/api/flows/${id}/runs`),
  getFlowRun: (runId: string) => call<{ run: FlowRun; downloads: Record<string, string> }>('GET', `/api/flow-runs/${runId}`),
  retryFlowRun: (runId: string) => call<{ runId: string }>('POST', `/api/flow-runs/${runId}/retry`),
  previewNode: (runId: string, nodeId: string) => call<Preview>('GET', `/api/flow-runs/${runId}/nodes/${nodeId}/preview?limit=50`),
  updateSchedule: (id: string, changes: { active?: boolean }) => call<Schedule>('PATCH', `/api/schedules/${id}`, changes),
  deleteSchedule: (id: string) => call<void>('DELETE', `/api/schedules/${id}`),
};

export const DEPARTMENTS = ['Engineering', 'Sales', 'Marketing', 'Finance', 'HR', 'Operations', 'Customer Support', 'Product'];
export const LOCATIONS = ['Pune', 'Bengaluru', 'Hyderabad', 'Mumbai', 'Delhi', 'Chennai', 'Singapore', 'Dubai'];
export const BANDS = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'];
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const REPORT_TITLES: Record<ReportType, string> = {
  employee_roster: 'Employee roster',
  headcount_by_department: 'Headcount by department',
  attrition_summary: 'Attrition summary',
  salary_bands: 'Salary bands',
};
