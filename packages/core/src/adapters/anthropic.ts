/**
 * LLM adapter for the Anthropic Claude API.
 *
 * Both calls use "tool use" (function calling) with a forced tool, so the model must answer
 * with JSON that matches a schema instead of free text. The JSON schema for the report request
 * is generated from the same zod schema the API uses, so there is one source of truth.
 * The result is still validated again by zod in the use case: never trust model output.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { BANDS, DEPARTMENTS, LOCATIONS, REPORT_CATALOG } from '../domain/catalog.js';
import { reportRequestSchema, scheduleRuleSchema } from '../domain/schemas.js';
import type { Llm } from '../ports.js';

const draftToolSchema = z.object({
  request: reportRequestSchema,
  schedule: z.object({ name: z.string(), rule: scheduleRuleSchema }).optional().describe('Only when the user asks for a recurring report'),
  explanation: z.string().describe('One sentence telling the user how you read their request'),
});

type ToolInputSchema = { type: 'object'; [key: string]: unknown };

export function draftJsonSchema(): ToolInputSchema {
  const schema = z.toJSONSchema(draftToolSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema as ToolInputSchema;
}

const insightsToolSchema: ToolInputSchema = {
  type: 'object',
  properties: {
    insights: { type: 'array', items: { type: 'string', maxLength: 200 }, minItems: 1, maxItems: 3 },
  },
  required: ['insights'],
};

export class AnthropicLlm implements Llm {
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: 30_000 });
  }

  private async forcedTool(name: string, description: string, inputSchema: ToolInputSchema, system: string, user: string) {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 1024,
      system,
      tools: [{ name, description, input_schema: inputSchema }],
      tool_choice: { type: 'tool', name },
      messages: [{ role: 'user', content: user }],
    });
    const block = response.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') throw new Error('The model did not return structured output');
    return block.input;
  }

  async parseReportRequest(text: string, context: { today: string; timezone: string }) {
    const catalog = REPORT_CATALOG.map(
      (r) =>
        `- ${r.reportType}: ${r.description} Filters: ${r.filters.join(', ')}. ` +
        `Fields: ${r.fields.map((f) => `${f.key} (${f.kind}${f.default ? ', default' : ''})`).join(', ')}.`,
    ).join('\n');
    const system = [
      'You turn an HR user\'s plain-English request into a report request for ReportFlow.',
      `Today is ${context.today}. The user's timezone is ${context.timezone}.`,
      'Report types:',
      catalog,
      `Departments (use exactly these names): ${DEPARTMENTS.join(', ')}.`,
      `Locations (use exactly these names): ${LOCATIONS.join(', ')}.`,
      `Bands: ${BANDS.join(', ')}. Salaries are yearly amounts in whole rupees.`,
      'Set "fields" only when the user asks for specific columns or groupings; otherwise leave it out. For aggregate reports, dimension fields set the grouping and at least one metric is required.',
      'Formats: "xlsx" (Excel, the default) or "csv".',
      'Dates are YYYY-MM-DD. Resolve relative dates like "last quarter" against today.',
      'Add "schedule" only if the user asks for a recurring report. Weekdays are numbers: 1 = Monday ... 7 = Sunday.',
      'Rule kinds: weekly (everyNWeeks, weekday), monthlyDay (day), monthlyNthWeekday (nth, weekday). Default time 09:00 in the user\'s timezone.',
      'Never invent departments or locations. If the request is unclear, pick the closest report and explain your reading in "explanation".',
    ].join('\n');
    return this.forcedTool('create_report_request', 'Create a ReportFlow report request', draftJsonSchema(), system, text);
  }

  async summarize(input: Parameters<Llm['summarize']>[0]) {
    const system = [
      'You are an HR analytics assistant. Write at most 3 short insights (one sentence each) about a finished report.',
      'Use only the numbers provided. Do not invent figures, causes or names. Mention the most notable groups.',
    ].join('\n');
    const user = JSON.stringify({ report: input.reportTitle, filters: input.request.filters, stats: input.stats });
    const out = (await this.forcedTool('write_insights', 'Write report insights', insightsToolSchema, system, user)) as { insights?: unknown };
    const insights = z.array(z.string().max(300)).min(1).max(3).parse(out.insights);
    return insights;
  }
}
