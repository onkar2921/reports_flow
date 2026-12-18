/**
 * Report definitions: how each report type filters, groups and writes employee rows.
 *
 * The roster report streams row by row. The other reports are aggregates: they keep only
 * small counters in memory (departments x locations x bands), never the employee rows.
 */
import { REPORT_CATALOG } from '../domain/catalog.js';
import type { ReportFilters, ReportRequest } from '../domain/schemas.js';
import type { Employee, ReportStats } from '../domain/types.js';
import type { RowWriter } from './writers.js';

export interface BuildContext {
  /** Today's date (YYYY-MM-DD), used for default date ranges. */
  today: string;
}

export interface ReportDefinition {
  columns: string[];
  run(employees: AsyncIterable<Employee>, writer: RowWriter, request: ReportRequest, ctx: BuildContext): Promise<ReportStats>;
}

export function reportTitle(reportType: ReportRequest['reportType']): string {
  return REPORT_CATALOG.find((r) => r.reportType === reportType)?.title ?? reportType;
}

function matches(e: Employee, f: ReportFilters, defaultStatus: 'ACTIVE' | 'EXITED' | 'ALL'): boolean {
  if (f.departments?.length && !f.departments.includes(e.department as never)) return false;
  if (f.locations?.length && !f.locations.includes(e.location as never)) return false;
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

const roster: ReportDefinition = {
  columns: ['Employee ID', 'Name', 'Email', 'Department', 'Location', 'Title', 'Band', 'Join date', 'Exit date', 'Status'],
  async run(employees, writer, request) {
    const byDept = new Map<string, number>();
    let active = 0;
    let exited = 0;
    let rows = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ALL')) continue;
      await writer.write([e.employeeId, e.name, e.email, e.department, e.location, e.title, e.band, e.joinDate, e.exitDate, e.status]);
      rows++;
      bump(byDept, e.department);
      if (e.status === 'ACTIVE') active++;
      else exited++;
    }
    return { rowCount: rows, topGroups: top(byDept), totals: { active, exited } };
  },
};

const headcount: ReportDefinition = {
  columns: ['Department', 'Location', 'Active headcount'],
  async run(employees, writer, request) {
    const cells = new Map<string, number>();
    const byDept = new Map<string, number>();
    let total = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ACTIVE')) continue;
      bump(cells, `${e.department}\u0000${e.location}`);
      bump(byDept, e.department);
      total++;
    }
    const keys = [...cells.keys()].sort();
    for (const key of keys) {
      const [department, location] = key.split('\u0000');
      await writer.write([department ?? '', location ?? '', cells.get(key) ?? 0]);
    }
    return { rowCount: keys.length, topGroups: top(byDept), totals: { activeHeadcount: total, departments: byDept.size } };
  },
};

const attrition: ReportDefinition = {
  columns: ['Department', 'Headcount at start', 'Exits', 'Attrition rate (%)'],
  async run(employees, writer, request, ctx) {
    const to = request.filters.to ?? ctx.today;
    const from = request.filters.from ?? `${Number(to.slice(0, 4)) - 1}${to.slice(4)}`; // default: the last 12 months
    const start = new Map<string, number>();
    const exits = new Map<string, number>();
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ALL')) continue;
      const employedAtStart = e.joinDate < from && (e.exitDate === null || e.exitDate >= from);
      if (employedAtStart) bump(start, e.department);
      if (e.exitDate !== null && e.exitDate >= from && e.exitDate <= to) bump(exits, e.department);
    }
    const departments = [...new Set([...start.keys(), ...exits.keys()])].sort();
    const rates = new Map<string, number>();
    let totalStart = 0;
    let totalExits = 0;
    for (const d of departments) {
      const s = start.get(d) ?? 0;
      const x = exits.get(d) ?? 0;
      const rate = s === 0 ? 0 : Math.round((x / s) * 10000) / 100;
      rates.set(d, rate);
      totalStart += s;
      totalExits += x;
      await writer.write([d, s, x, rate]);
    }
    const overall = totalStart === 0 ? 0 : Math.round((totalExits / totalStart) * 10000) / 100;
    return { rowCount: departments.length, topGroups: top(rates), totals: { headcountAtStart: totalStart, exits: totalExits, attritionRatePct: overall } };
  },
};

const salaryBands: ReportDefinition = {
  columns: ['Department', 'Band', 'Employees', 'Average salary'],
  async run(employees, writer, request) {
    const count = new Map<string, number>();
    const sum = new Map<string, number>();
    const byBand = new Map<string, number>();
    let employeesTotal = 0;
    let salaryTotal = 0;
    for await (const e of employees) {
      if (!matches(e, request.filters, 'ACTIVE')) continue;
      const key = `${e.department}\u0000${e.band}`;
      bump(count, key);
      bump(sum, key, e.salary);
      bump(byBand, e.band);
      employeesTotal++;
      salaryTotal += e.salary;
    }
    const keys = [...count.keys()].sort();
    for (const key of keys) {
      const [department, band] = key.split('\u0000');
      const n = count.get(key) ?? 0;
      await writer.write([department ?? '', band ?? '', n, n === 0 ? 0 : Math.round((sum.get(key) ?? 0) / n)]);
    }
    return {
      rowCount: keys.length,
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

/** Turn a stream of NDJSON lines into employees, skipping blank lines. */
export async function* parseEmployees(lines: AsyncIterable<string>): AsyncGenerator<Employee> {
  for await (const line of lines) {
    if (line.trim() === '') continue;
    yield JSON.parse(line) as Employee;
  }
}
