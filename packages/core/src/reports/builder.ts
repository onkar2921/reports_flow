/**
 * Report definitions: how each report type filters, groups and writes employee rows.
 *
 * The roster report streams row by row. The other reports are aggregates: they keep only
 * small counters per group (the dimensions the user picked), never the employee rows.
 *
 * Every report produces rows as records keyed by field; `buildReport` keeps only the fields
 * the request asked for, in its order, so the column picker works the same for every report.
 */
import { REPORT_CATALOG, resolveFields, type FieldDef } from '../domain/catalog.js';
import type { ReportFilters, ReportRequest } from '../domain/schemas.js';
import type { Employee, ReportStats } from '../domain/types.js';
import type { Cell, RowWriter } from './writers.js';

export interface BuildContext {
  /** Today's date (YYYY-MM-DD), used for default date ranges and tenure. */
  today: string;
}

type Row = Record<string, Cell>;
type Emit = (row: Row) => Promise<void>;

export interface ReportDefinition {
  run(employees: AsyncIterable<Employee>, emit: Emit, request: ReportRequest, fields: FieldDef[], ctx: BuildContext): Promise<ReportStats>;
}

export function reportTitle(reportType: ReportRequest['reportType']): string {
  return REPORT_CATALOG.find((r) => r.reportType === reportType)?.title ?? reportType;
}

/** Column headers for a request: the chosen fields' labels, or the report's defaults. */
export function reportColumns(request: Pick<ReportRequest, 'reportType' | 'fields'>): string[] {
  return resolveFields(request.reportType, request.fields).map((f) => f.label);
}

export function matches(e: Employee, f: ReportFilters, defaultStatus: 'ACTIVE' | 'EXITED' | 'ALL'): boolean {
  if (f.departments?.length && !f.departments.includes(e.department as never)) return false;
  if (f.locations?.length && !f.locations.includes(e.location as never)) return false;
  if (f.bands?.length && !f.bands.includes(e.band as never)) return false;
  if (f.joinedFrom && e.joinDate < f.joinedFrom) return false;
  if (f.joinedTo && e.joinDate > f.joinedTo) return false;
  if (f.minSalary !== undefined && e.salary < f.minSalary) return false;
  if (f.maxSalary !== undefined && e.salary > f.maxSalary) return false;
  const status = f.status ?? defaultStatus;
  if (status !== 'ALL' && e.status !== status) return false;
  return true;
}

function top(map: Map<string, number>, n = 5) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 }));
}

const bump = (map: Map<string, number>, key: string, by = 1) => map.set(key, (map.get(key) ?? 0) + by);
const round1 = (n: number) => Math.round(n * 10) / 10;
const DAY_MS = 86_400_000;

/** Years between joining and leaving (or today), one decimal. */
export function tenureYears(e: Employee, today: string): number {
  const end = e.exitDate ?? today;
  return round1(Math.max(0, Date.parse(end) - Date.parse(e.joinDate)) / (365.25 * DAY_MS));
}

/**
 * Small helper for aggregate reports: one accumulator per combination of the chosen dimensions.
 * Rows come out sorted by their dimension values.
 */
class Groups<A> {
  private readonly groups = new Map<string, { dims: Row; acc: A }>();
  constructor(private readonly dims: FieldDef[], private readonly init: () => A) {}

  get(e: Employee): A {
    const values = this.dims.map((d) => String(e[d.key as keyof Employee] ?? ''));
    const key = values.join('\u0000');
    let group = this.groups.get(key);
    if (!group) {
      group = { dims: Object.fromEntries(this.dims.map((d, i) => [d.key, values[i] ?? ''])), acc: this.init() };
      this.groups.set(key, group);
    }
    return group.acc;
  }

  sorted() {
    return [...this.groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, g]) => g);
  }
}

const dimensions = (fields: FieldDef[]) => fields.filter((f) => f.kind === 'dimension');

const roster: ReportDefinition = {
  async run(employees, emit, request, _fields, ctx) {
    const byDept = new Map<string, number>();
    let active = 0;
    let exited = 0;
    let rows = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ALL')) continue;
      await emit({ ...e, tenureYears: tenureYears(e, ctx.today) } as unknown as Row);
      rows++;
      bump(byDept, e.department);
      if (e.status === 'ACTIVE') active++;
      else exited++;
    }
    return { rowCount: rows, topGroups: top(byDept), totals: { active, exited } };
  },
};

const headcount: ReportDefinition = {
  async run(employees, emit, request, fields, ctx) {
    const groups = new Groups(dimensions(fields), () => ({ count: 0, salary: 0, tenure: 0 }));
    const byDept = new Map<string, number>();
    let total = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ACTIVE')) continue;
      const g = groups.get(e);
      g.count++;
      g.salary += e.salary;
      g.tenure += tenureYears(e, ctx.today);
      bump(byDept, e.department);
      total++;
    }
    const rows = groups.sorted();
    for (const { dims, acc } of rows) {
      await emit({ ...dims, headcount: acc.count, averageSalary: Math.round(acc.salary / acc.count), averageTenureYears: round1(acc.tenure / acc.count) });
    }
    return { rowCount: rows.length, topGroups: top(byDept), totals: { activeHeadcount: total, departments: byDept.size } };
  },
};

const attrition: ReportDefinition = {
  async run(employees, emit, request, fields, ctx) {
    const to = request.filters.to ?? ctx.today;
    const from = request.filters.from ?? `${Number(to.slice(0, 4)) - 1}${to.slice(4)}`; // default: the last 12 months
    const groups = new Groups(dimensions(fields), () => ({ start: 0, exits: 0 }));
    const deptStart = new Map<string, number>();
    const deptExits = new Map<string, number>();
    let totalStart = 0;
    let totalExits = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ALL')) continue;
      const employedAtStart = e.joinDate < from && (e.exitDate === null || e.exitDate >= from);
      const exitedInRange = e.exitDate !== null && e.exitDate >= from && e.exitDate <= to;
      if (!employedAtStart && !exitedInRange) continue;
      const g = groups.get(e);
      if (employedAtStart) {
        g.start++;
        totalStart++;
        bump(deptStart, e.department);
      }
      if (exitedInRange) {
        g.exits++;
        totalExits++;
        bump(deptExits, e.department);
      }
    }
    const rate = (exits: number, start: number) => (start === 0 ? 0 : Math.round((exits / start) * 10000) / 100);
    const rows = groups.sorted();
    for (const { dims, acc } of rows) {
      await emit({ ...dims, headcountAtStart: acc.start, exits: acc.exits, attritionRatePct: rate(acc.exits, acc.start) });
    }
    const deptRates = new Map([...new Set([...deptStart.keys(), ...deptExits.keys()])].map((d) => [d, rate(deptExits.get(d) ?? 0, deptStart.get(d) ?? 0)]));
    return {
      rowCount: rows.length,
      topGroups: top(deptRates),
      totals: { headcountAtStart: totalStart, exits: totalExits, attritionRatePct: rate(totalExits, totalStart) },
    };
  },
};

const salaryBands: ReportDefinition = {
  async run(employees, emit, request, fields) {
    const groups = new Groups(dimensions(fields), () => ({ count: 0, sum: 0, min: Infinity, max: -Infinity }));
    const byBand = new Map<string, number>();
    let employeesTotal = 0;
    let salaryTotal = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ACTIVE')) continue;
      const g = groups.get(e);
      g.count++;
      g.sum += e.salary;
      g.min = Math.min(g.min, e.salary);
      g.max = Math.max(g.max, e.salary);
      bump(byBand, e.band);
      employeesTotal++;
      salaryTotal += e.salary;
    }
    const rows = groups.sorted();
    for (const { dims, acc } of rows) {
      await emit({ ...dims, employees: acc.count, averageSalary: Math.round(acc.sum / acc.count), minSalary: acc.min, maxSalary: acc.max, totalSalary: acc.sum });
    }
    return {
      rowCount: rows.length,
      topGroups: top(byBand),
      totals: { employees: employeesTotal, averageSalary: employeesTotal === 0 ? 0 : Math.round(salaryTotal / employeesTotal) },
    };
  },
};

export const REPORTS: Record<ReportRequest['reportType'], ReportDefinition> = {
  employee_roster: roster,
  headcount_by_department: headcount,
  attrition_summary: attrition,
  salary_bands: salaryBands,
};

/** Run a report and write only the requested fields, in the requested order. */
export async function buildReport(employees: AsyncIterable<Employee>, writer: RowWriter, request: ReportRequest, ctx: BuildContext): Promise<ReportStats> {
  const fields = resolveFields(request.reportType, request.fields);
  const keys = fields.map((f) => f.key);
  const emit: Emit = (row) => writer.write(keys.map((k) => row[k] ?? null));
  return REPORTS[request.reportType].run(employees, emit, request, fields, ctx);
}

/** Turn a stream of NDJSON lines into employees, skipping blank lines. */
export async function* parseEmployees(lines: AsyncIterable<string>): AsyncGenerator<Employee> {
  for await (const line of lines) {
    if (line.trim() === '') continue;
    yield JSON.parse(line) as Employee;
  }
}
