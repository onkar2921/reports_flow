/**
 * Input validation. Every request body, and every answer from the AI model,
 * passes through these schemas before it can reach the queue.
 */
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { BANDS, DEPARTMENTS, LOCATIONS, reportTypeDef } from './catalog.js';

export const REPORT_TYPES = [
  'employee_roster',
  'headcount_by_department',
  'attrition_summary',
  'salary_bands',
] as const;

export const reportTypeSchema = z.enum(REPORT_TYPES);
export const formatSchema = z.enum(['csv', 'xlsx']);

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const salary = z.number().int().min(0).max(100_000_000);

export const filtersSchema = z
  .object({
    departments: z.array(z.enum(DEPARTMENTS)).max(DEPARTMENTS.length).optional(),
    locations: z.array(z.enum(LOCATIONS)).max(LOCATIONS.length).optional(),
    bands: z.array(z.enum(BANDS)).max(BANDS.length).optional(),
    status: z.enum(['ACTIVE', 'EXITED', 'ALL']).optional(),
    from: isoDate.optional().describe('Attrition period start'),
    to: isoDate.optional().describe('Attrition period end'),
    joinedFrom: isoDate.optional().describe('Only employees who joined on or after this date'),
    joinedTo: isoDate.optional().describe('Only employees who joined on or before this date'),
    minSalary: salary.optional(),
    maxSalary: salary.optional(),
  })
  .strict()
  .refine((f) => !f.from || !f.to || f.from <= f.to, { message: '"from" must be on or before "to"' })
  .refine((f) => !f.joinedFrom || !f.joinedTo || f.joinedFrom <= f.joinedTo, { message: '"joinedFrom" must be on or before "joinedTo"' })
  .refine((f) => f.minSalary === undefined || f.maxSalary === undefined || f.minSalary <= f.maxSalary, { message: '"minSalary" must not exceed "maxSalary"' });

export const reportRequestSchema = z
  .object({
    reportType: reportTypeSchema,
    format: formatSchema.default('xlsx'),
    filters: filtersSchema.default({}),
    fields: z
      .array(z.string().max(40))
      .min(1)
      .max(20)
      .optional()
      .describe('Columns to include, in order. Omit for the report\'s default columns.'),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (!r.fields) return;
    const def = reportTypeDef(r.reportType);
    if (!def) return;
    const unknown = r.fields.filter((key) => !def.fields.some((f) => f.key === key));
    if (unknown.length) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: `Unknown field(s) for ${r.reportType}: ${unknown.join(', ')}` });
      return;
    }
    if (new Set(r.fields).size !== r.fields.length) ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Each field can be chosen once' });
    const kinds = r.fields.map((key) => def.fields.find((f) => f.key === key)?.kind);
    if (kinds.includes('dimension') && !kinds.includes('metric')) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Choose at least one metric' });
    }
  });

const weekday = z.number().int().min(1).max(7); // 1 = Monday ... 7 = Sunday (ISO, same as Luxon)
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm, 24-hour');
const timezone = z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown timezone, e.g. Asia/Kolkata');

const ruleBase = { timeOfDay, timezone };

export const scheduleRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('weekly'), everyNWeeks: z.number().int().min(1).max(12), weekday, ...ruleBase }).strict(),
  z.object({ kind: z.literal('monthlyDay'), day: z.number().int().min(1).max(31), ...ruleBase }).strict(),
  z
    .object({ kind: z.literal('monthlyNthWeekday'), nth: z.number().int().min(1).max(5), weekday, ...ruleBase })
    .strict(),
]);

export const createScheduleSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    /** Run a report... */
    request: reportRequestSchema.optional(),
    /** ...or a saved flow. Exactly one of the two. */
    flowId: z.string().regex(/^flw_[0-9A-Z]{26}$/, 'Unknown flow id').optional(),
    rule: scheduleRuleSchema,
  })
  .strict()
  .refine((s) => Boolean(s.request) !== Boolean(s.flowId), { message: 'Give either a report "request" or a "flowId"' });

export const updateScheduleSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    rule: scheduleRuleSchema.optional(),
    active: z.boolean().optional(),
  })
  .strict();

export const credentialsSchema = z
  .object({
    email: z.email().max(200).transform((e) => e.toLowerCase()),
    password: z.string().min(8).max(200),
  })
  .strict();

export const naturalLanguageSchema = z.object({ text: z.string().trim().min(3).max(500), timezone: timezone.optional() }).strict();

export type ReportType = z.infer<typeof reportTypeSchema>;
export type ReportFormat = z.infer<typeof formatSchema>;
export type ReportFilters = z.infer<typeof filtersSchema>;
export type ReportRequest = z.infer<typeof reportRequestSchema>;
export type ScheduleRule = z.infer<typeof scheduleRuleSchema>;
export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;
export type UpdateScheduleInput = z.infer<typeof updateScheduleSchema>;
