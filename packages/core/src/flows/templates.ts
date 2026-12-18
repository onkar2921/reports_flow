/**
 * Ready-made flows for the editor's "Start from a template" menu. Each one shows a DAG shape
 * that a single report cannot express: a diamond (fan-out then join), several outputs from one
 * source, and a chain of derived columns. The test suite runs all of them end to end.
 */
import type { FlowDefinition } from './schema.js';

export interface FlowTemplate {
  id: string;
  title: string;
  description: string;
  definition: FlowDefinition;
}

export const FLOW_TEMPLATES: FlowTemplate[] = [
  {
    id: 'attrition_vs_headcount',
    title: 'Attrition vs headcount',
    description: 'Splits employees into active and leavers, counts each per department, joins the two and computes an attrition rate.',
    definition: {
      name: 'Attrition vs headcount',
      description: 'Active headcount and exits since 2026-01-01, side by side per department.',
      nodes: [
        { id: 'employees', type: 'source', label: 'All employees', inputs: [], config: { filters: {} } },
        { id: 'active', type: 'filter', label: 'Active', inputs: ['employees'], config: { match: 'all', conditions: [{ field: 'status', op: 'eq', value: 'ACTIVE' }] } },
        {
          id: 'leavers',
          type: 'filter',
          label: 'Left this year',
          inputs: ['employees'],
          config: { match: 'all', conditions: [{ field: 'status', op: 'eq', value: 'EXITED' }, { field: 'exitDate', op: 'gte', value: '2026-01-01' }] },
        },
        {
          id: 'headcount',
          type: 'aggregate',
          label: 'Headcount per department',
          inputs: ['active'],
          config: { groupBy: ['department'], metrics: [{ op: 'count', as: 'headcount' }, { op: 'avg', field: 'salary', as: 'avgSalary' }] },
        },
        { id: 'exits', type: 'aggregate', label: 'Exits per department', inputs: ['leavers'], config: { groupBy: ['department'], metrics: [{ op: 'count', as: 'exits' }] } },
        { id: 'combined', type: 'join', label: 'Side by side', inputs: ['headcount', 'exits'], config: { how: 'left', on: [{ left: 'department', right: 'department' }] } },
        {
          id: 'rate',
          type: 'derive',
          label: 'Attrition rate',
          inputs: ['combined'],
          config: { columns: [{ kind: 'math', name: 'exitsPer100', op: 'div', left: { field: 'exits' }, right: { field: 'headcount' }, round: 4 }] },
        },
        {
          id: 'pct',
          type: 'derive',
          label: 'As a percentage',
          inputs: ['rate'],
          config: { columns: [{ kind: 'math', name: 'attritionPct', op: 'mul', left: { field: 'exitsPer100' }, right: { value: 100 }, round: 2 }] },
        },
        { id: 'ranked', type: 'sort', label: 'Highest attrition first', inputs: ['pct'], config: { by: [{ field: 'attritionPct', dir: 'desc' }] } },
        {
          id: 'tidy',
          type: 'select',
          label: 'Final columns',
          inputs: ['ranked'],
          config: { columns: [{ field: 'department' }, { field: 'headcount' }, { field: 'exits' }, { field: 'attritionPct', as: 'attrition_pct' }, { field: 'avgSalary', as: 'avg_salary' }] },
        },
        { id: 'report', type: 'output', label: 'Excel file', inputs: ['tidy'], config: { name: 'Attrition vs headcount', format: 'xlsx' } },
      ],
    },
  },
  {
    id: 'top_earners_and_summary',
    title: 'Top earners + location summary',
    description: 'One source, two branches, two files: the 100 best-paid engineers, and pay statistics per location.',
    definition: {
      name: 'Top earners and location pay',
      nodes: [
        { id: 'engineering', type: 'source', label: 'Active engineers', inputs: [], config: { filters: { departments: ['Engineering'], status: 'ACTIVE' } } },
        { id: 'top', type: 'sort', label: 'Top 100 by salary', inputs: ['engineering'], config: { by: [{ field: 'salary', dir: 'desc' }], limit: 100 } },
        {
          id: 'top_cols',
          type: 'select',
          label: 'Columns',
          inputs: ['top'],
          config: { columns: [{ field: 'employeeId' }, { field: 'name' }, { field: 'title' }, { field: 'location' }, { field: 'band' }, { field: 'salary' }, { field: 'tenureYears' }] },
        },
        { id: 'top_file', type: 'output', label: 'Top earners CSV', inputs: ['top_cols'], config: { name: 'Top 100 engineers by salary', format: 'csv' } },
        {
          id: 'by_location',
          type: 'aggregate',
          label: 'Pay per location',
          inputs: ['engineering'],
          config: {
            groupBy: ['location'],
            metrics: [
              { op: 'count', as: 'engineers' },
              { op: 'avg', field: 'salary', as: 'avgSalary' },
              { op: 'min', field: 'salary', as: 'minSalary' },
              { op: 'max', field: 'salary', as: 'maxSalary' },
              { op: 'avg', field: 'tenureYears', as: 'avgTenure' },
            ],
          },
        },
        { id: 'location_file', type: 'output', label: 'Location summary', inputs: ['by_location'], config: { name: 'Engineering pay by location', format: 'xlsx' } },
      ],
    },
  },
  {
    id: 'salary_distribution',
    title: 'Salary distribution by joining year',
    description: 'Derives the joining year and a 5-lakh salary bucket, then counts employees in every year × bucket cell.',
    definition: {
      name: 'Salary distribution by joining year',
      nodes: [
        { id: 'active', type: 'source', label: 'Active employees', inputs: [], config: { filters: { status: 'ACTIVE' } } },
        {
          id: 'derived',
          type: 'derive',
          label: 'Year and bucket',
          inputs: ['active'],
          config: {
            columns: [
              { kind: 'year', name: 'joinYear', field: 'joinDate' },
              { kind: 'bucket', name: 'salaryBucket', field: 'salary', size: 500_000 },
            ],
          },
        },
        { id: 'cells', type: 'aggregate', label: 'Count per cell', inputs: ['derived'], config: { groupBy: ['joinYear', 'salaryBucket'], metrics: [{ op: 'count', as: 'employees' }] } },
        { id: 'file', type: 'output', label: 'CSV', inputs: ['cells'], config: { name: 'Salary distribution by joining year', format: 'csv' } },
      ],
    },
  },
];
