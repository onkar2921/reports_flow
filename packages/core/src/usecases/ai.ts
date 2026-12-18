/**
 * AI features.
 *
 * 1. Plain-English requests: the model fills in a structured draft; our zod schemas validate it.
 *    Nothing is queued until the user confirms the draft in the dashboard.
 * 2. Insights: after a report finishes, the model gets only aggregated numbers (ReportStats),
 *    never employee rows, and writes a short summary.
 */
import { badRequest, unavailable } from '../errors.js';
import { reportRequestSchema, scheduleRuleSchema } from '../domain/schemas.js';
import type { JobMessage } from '../domain/types.js';
import type { Deps, NaturalLanguageDraft } from '../ports.js';
import { reportTitle } from '../reports/builder.js';
import { z } from 'zod';

const draftSchema = z.object({
  request: reportRequestSchema,
  schedule: z.object({ name: z.string().trim().min(1).max(80), rule: scheduleRuleSchema }).optional(),
  explanation: z.string().max(400).default(''),
});

export async function parseNaturalLanguage(deps: Deps, text: string, timezone: string): Promise<NaturalLanguageDraft> {
  if (!deps.llm) throw unavailable('AI features are not configured (set ANTHROPIC_API_KEY)');
  const today = deps.clock.now().toISOString().slice(0, 10);
  const raw = await deps.llm.parseReportRequest(text, { today, timezone });
  const parsed = draftSchema.safeParse(raw);
  if (!parsed.success) {
    deps.logger.warn({ event: 'ai.parse_rejected', issues: parsed.error.issues }, 'AI draft failed validation');
    throw badRequest('Could not turn that into a valid report. Try naming the report type and filters.', parsed.error.issues);
  }
  deps.logger.info({ event: 'ai.parsed', reportType: parsed.data.request.reportType, scheduled: Boolean(parsed.data.schedule) }, 'AI draft ready');
  return parsed.data as NaturalLanguageDraft;
}

/**
 * Called by the insights worker. The report is already DONE before this runs, so an AI failure
 * never affects the file: the error is thrown, the insights queue retries a few times, and after
 * that the report simply has no summary.
 */
export async function generateInsights(deps: Deps, message: JobMessage): Promise<void> {
  const log = deps.logger.child({ jobId: message.jobId, traceId: message.traceId, event: 'insights' });
  if (!deps.llm) return;
  const job = await deps.jobs.get(message.jobId);
  if (!job || job.status !== 'DONE' || !job.stats) return;
  if (job.insights?.length) {
    log.info('insights already present; skipping duplicate message');
    return;
  }
  const started = Date.now();
  const insights = await deps.llm.summarize({ reportTitle: reportTitle(job.request.reportType), request: job.request, stats: job.stats });
  await deps.jobs.setInsights(job.jobId, insights.slice(0, 3));
  log.info({ durationMs: Date.now() - started }, 'insights written');
}
