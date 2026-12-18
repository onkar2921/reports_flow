/**
 * Input validation. Every request body, and every answer from the AI model,
 * passes through these schemas before it can reach the queue.
 */
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { DEPARTMENTS, LOCATIONS } from './catalog.js';

export const REPORT_TYPES = [
  'employee_roster',
  'headcount_by_department',
  'attrition_summary',
  'salary_bands',
] as const;

export const reportTypeSchema = z.enum(REPORT_TYPES);
export const formatSchema = z.enum(['csv', 'xlsx']);

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const filtersSchema = z
  .object({
    departments: z.array(z.enum(DEPARTMENTS)).max(DEPARTMENTS.length).optional(),
    locations: z.array(z.enum(LOCATIONS)).max(LOCATIONS.length).optional(),
    status: z.enum(['ACTIVE', 'EXITED', 'ALL']).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict()
  .refine((f) => !f.from || !f.to || f.from <= f.to, { message: '"from" must be on or before "to"' });

export const reportRequestSchema = z
  .object({
    reportType: reportTypeSchema,
    format: formatSchema.default('xlsx'),
    filters: filtersSchema.default({}),
  })
  .strict();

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
    request: reportRequestSchema,
    rule: scheduleRuleSchema,
  })
  .strict();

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
