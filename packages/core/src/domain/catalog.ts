/**
 * The fixed lists the dataset is built from. Filters are validated against these,
 * so a user (or the AI model) can never ask for a department that does not exist.
 */
export const DEPARTMENTS = [
  'Engineering',
  'Sales',
  'Marketing',
  'Finance',
  'HR',
  'Operations',
  'Customer Support',
  'Product',
] as const;

export const LOCATIONS = ['Pune', 'Bengaluru', 'Hyderabad', 'Mumbai', 'Delhi', 'Chennai', 'Singapore', 'Dubai'] as const;

export const BANDS = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'] as const;

export type FilterKey = 'departments' | 'locations' | 'bands' | 'status' | 'from' | 'to' | 'joinedFrom' | 'joinedTo' | 'minSalary' | 'maxSalary';

/**
 * A column the user can pick for a report.
 * - roster reports: every field is a plain employee column.
 * - aggregate reports: "dimension" fields decide how rows are grouped, "metric" fields are computed per group.
 */
export interface FieldDef {
  key: string;
  label: string;
  kind: 'column' | 'dimension' | 'metric';
  /** Part of the report when the request does not name its fields. */
  default: boolean;
}

export interface ReportTypeDef {
  reportType: 'employee_roster' | 'headcount_by_department' | 'attrition_summary' | 'salary_bands';
  title: string;
  description: string;
  filters: readonly FilterKey[];
  fields: readonly FieldDef[];
}

const col = (key: string, label: string, isDefault = true): FieldDef => ({ key, label, kind: 'column', default: isDefault });
const dim = (key: string, label: string, isDefault = true): FieldDef => ({ key, label, kind: 'dimension', default: isDefault });
const metric = (key: string, label: string, isDefault = true): FieldDef => ({ key, label, kind: 'metric', default: isDefault });

const PEOPLE_FILTERS = ['departments', 'locations', 'bands', 'joinedFrom', 'joinedTo', 'minSalary', 'maxSalary'] as const;

export const REPORT_CATALOG: readonly ReportTypeDef[] = [
  {
    reportType: 'employee_roster',
    title: 'Employee roster',
    description: 'One row per employee with department, location, title, band and status.',
    filters: [...PEOPLE_FILTERS, 'status'],
    fields: [
      col('employeeId', 'Employee ID'),
      col('name', 'Name'),
      col('email', 'Email'),
      col('department', 'Department'),
      col('location', 'Location'),
      col('title', 'Title'),
      col('level', 'Level', false),
      col('band', 'Band'),
      col('salary', 'Salary', false),
      col('joinDate', 'Join date'),
      col('exitDate', 'Exit date'),
      col('status', 'Status'),
      col('tenureYears', 'Tenure (years)', false),
    ],
  },
  {
    reportType: 'headcount_by_department',
    title: 'Headcount by department',
    description: 'Active employees grouped by department and location.',
    filters: PEOPLE_FILTERS,
    fields: [
      dim('department', 'Department'),
      dim('location', 'Location'),
      dim('band', 'Band', false),
      dim('title', 'Title', false),
      metric('headcount', 'Active headcount'),
      metric('averageSalary', 'Average salary', false),
      metric('averageTenureYears', 'Average tenure (years)', false),
    ],
  },
  {
    reportType: 'attrition_summary',
    title: 'Attrition summary',
    description: 'Exits and attrition rate per department for a date range.',
    filters: [...PEOPLE_FILTERS, 'from', 'to'],
    fields: [
      dim('department', 'Department'),
      dim('location', 'Location', false),
      dim('band', 'Band', false),
      metric('headcountAtStart', 'Headcount at start'),
      metric('exits', 'Exits'),
      metric('attritionRatePct', 'Attrition rate (%)'),
    ],
  },
  {
    reportType: 'salary_bands',
    title: 'Salary bands',
    description: 'Employee count and salary statistics per department and band.',
    filters: [...PEOPLE_FILTERS, 'status'],
    fields: [
      dim('department', 'Department'),
      dim('band', 'Band'),
      dim('location', 'Location', false),
      metric('employees', 'Employees'),
      metric('averageSalary', 'Average salary'),
      metric('minSalary', 'Minimum salary', false),
      metric('maxSalary', 'Maximum salary', false),
      metric('totalSalary', 'Total salary', false),
    ],
  },
];

export function reportTypeDef(reportType: string): ReportTypeDef | undefined {
  return REPORT_CATALOG.find((r) => r.reportType === reportType);
}

/** The fields a request asked for, in its order, or the report's defaults. */
export function resolveFields(reportType: string, fields?: readonly string[]): FieldDef[] {
  const def = reportTypeDef(reportType);
  if (!def) return [];
  if (!fields?.length) return def.fields.filter((f) => f.default);
  return fields.map((key) => def.fields.find((f) => f.key === key)).filter((f): f is FieldDef => Boolean(f));
}
