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

export const REPORT_CATALOG = [
  {
    reportType: 'employee_roster',
    title: 'Employee roster',
    description: 'One row per employee with department, location, title, band and status.',
    filters: ['departments', 'locations', 'status'],
  },
  {
    reportType: 'headcount_by_department',
    title: 'Headcount by department',
    description: 'Active employees per department and location.',
    filters: ['departments', 'locations'],
  },
  {
    reportType: 'attrition_summary',
    title: 'Attrition summary',
    description: 'Exits and attrition rate per department for a date range.',
    filters: ['departments', 'locations', 'from', 'to'],
  },
  {
    reportType: 'salary_bands',
    title: 'Salary bands',
    description: 'Employee count and average salary per department and band.',
    filters: ['departments', 'locations', 'status'],
  },
] as const;
