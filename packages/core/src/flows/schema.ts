/**
 * Flows: report pipelines described as a DAG (directed acyclic graph) of steps.
 *
 *   source ──> filter ──> aggregate ──┐
 *      └─────> filter ──> aggregate ──┴─> join ──> derive ──> sort ──> output (file)
 *
 * Every node names its inputs. Sources read the employee dataset, transforms read the rows of
 * their inputs, and outputs write a downloadable CSV or Excel file. A run executes each node as
 * its own queue message, so independent branches build in parallel on different workers.
 *
 * These zod schemas validate the shape of a flow. graph.ts then checks what a schema cannot:
 * that the graph has no cycles, and that every column a step refers to exists in its input.
 */
import { z } from 'zod';
import { filtersSchema, formatSchema } from '../domain/schemas.js';

export const MAX_NODES = 40;

const nodeId = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Node ids are lowercase letters, digits and _ (start with a letter)');
const column = z.string().min(1).max(60);
const newColumn = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,59}$/, 'Column names are letters, digits and _');
const label = z.string().trim().max(60).optional();
const scalar = z.union([z.string().max(200), z.number()]);

export const conditionSchema = z
  .object({
    field: column,
    op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'contains', 'isEmpty', 'notEmpty']),
    value: z.union([scalar, z.array(scalar).max(50)]).optional(),
  })
  .strict()
  .refine((c) => ['isEmpty', 'notEmpty'].includes(c.op) || c.value !== undefined, { message: 'This condition needs a value' })
  .refine((c) => !['in', 'notIn'].includes(c.op) || Array.isArray(c.value), { message: '"in" and "notIn" need a list of values' });

const operand = z.union([z.object({ field: column }).strict(), z.object({ value: z.number() }).strict()]);

export const deriveColumnSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('math'), name: newColumn, op: z.enum(['add', 'sub', 'mul', 'div']), left: operand, right: operand, round: z.number().int().min(0).max(6).default(2) }).strict(),
  z.object({ kind: z.literal('year'), name: newColumn, field: column }).strict(),
  z.object({ kind: z.literal('bucket'), name: newColumn, field: column, size: z.number().positive() }).strict(),
  z.object({ kind: z.literal('concat'), name: newColumn, fields: z.array(column).min(1).max(10), separator: z.string().max(5).default(' ') }).strict(),
  z.object({ kind: z.literal('constant'), name: newColumn, value: scalar }).strict(),
]);

export const metricSchema = z
  .object({
    op: z.enum(['count', 'sum', 'avg', 'min', 'max', 'countDistinct']),
    field: column.optional(),
    as: newColumn,
  })
  .strict()
  .refine((m) => m.op === 'count' || Boolean(m.field), { message: 'This metric needs a field' });

const base = { id: nodeId, label };

export const flowNodeSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('source'), inputs: z.array(nodeId).max(0).default([]), config: z.object({ filters: filtersSchema.default({}) }).strict() }).strict(),
  z
    .object({
      ...base,
      type: z.literal('filter'),
      inputs: z.array(nodeId),
      config: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(conditionSchema).min(1).max(20) }).strict(),
    })
    .strict(),
  z.object({ ...base, type: z.literal('derive'), inputs: z.array(nodeId), config: z.object({ columns: z.array(deriveColumnSchema).min(1).max(20) }).strict() }).strict(),
  z
    .object({
      ...base,
      type: z.literal('aggregate'),
      inputs: z.array(nodeId),
      config: z.object({ groupBy: z.array(column).max(6).default([]), metrics: z.array(metricSchema).min(1).max(12) }).strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('join'),
      inputs: z.array(nodeId),
      config: z.object({ how: z.enum(['inner', 'left']).default('inner'), on: z.array(z.object({ left: column, right: column }).strict()).min(1).max(4) }).strict(),
    })
    .strict(),
  z.object({ ...base, type: z.literal('union'), inputs: z.array(nodeId), config: z.object({}).strict().default({}) }).strict(),
  z
    .object({
      ...base,
      type: z.literal('sort'),
      inputs: z.array(nodeId),
      config: z
        .object({
          by: z.array(z.object({ field: column, dir: z.enum(['asc', 'desc']).default('asc') }).strict()).min(1).max(4),
          limit: z.number().int().min(1).max(1_000_000).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('select'),
      inputs: z.array(nodeId),
      config: z.object({ columns: z.array(z.object({ field: column, as: newColumn.optional() }).strict()).min(1).max(40) }).strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal('output'),
      inputs: z.array(nodeId),
      config: z.object({ name: z.string().trim().min(1).max(80), format: formatSchema.default('xlsx') }).strict(),
    })
    .strict(),
]);

export const flowDefinitionSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional(),
    nodes: z.array(flowNodeSchema).min(1).max(MAX_NODES),
  })
  .strict();

export type FlowNode = z.infer<typeof flowNodeSchema>;
export type FlowNodeType = FlowNode['type'];
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;
export type Condition = z.infer<typeof conditionSchema>;
export type DeriveColumn = z.infer<typeof deriveColumnSchema>;
export type Metric = z.infer<typeof metricSchema>;

/** How many inputs each step takes. */
export const ARITY: Record<FlowNodeType, { min: number; max: number }> = {
  source: { min: 0, max: 0 },
  filter: { min: 1, max: 1 },
  derive: { min: 1, max: 1 },
  aggregate: { min: 1, max: 1 },
  join: { min: 2, max: 2 },
  union: { min: 2, max: 8 },
  sort: { min: 1, max: 1 },
  select: { min: 1, max: 1 },
  output: { min: 1, max: 1 },
};

// --- Stored records ------------------------------------------------------------------

export interface Flow extends FlowDefinition {
  flowId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

export type NodeStatus = 'PENDING' | 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED';
export type FlowRunStatus = 'RUNNING' | 'DONE' | 'FAILED';

export interface NodeRun {
  status: NodeStatus;
  /** Inputs not finished yet. The node is queued when this reaches 0. */
  remaining: number;
  /** Inputs already counted, so a duplicate "parent done" never counts twice. */
  got: Record<string, true>;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  leaseUntil?: string;
  rowCount?: number;
  durationMs?: number;
  columns?: string[];
  /** Where this node's rows (NDJSON) or file (outputs) are stored. */
  fileKey?: string;
  error?: string;
}

export interface FlowRun {
  runId: string;
  flowId: string;
  userId: string;
  flowName: string;
  /** The flow as it was when the run started: editing the flow never changes a run in progress. */
  definition: FlowDefinition;
  status: FlowRunStatus;
  nodes: Record<string, NodeRun>;
  createdAt: string;
  finishedAt?: string;
  traceId: string;
  scheduleId?: string;
}

/** Queue message for one node of a run. Shares the jobs queue with report jobs. */
export interface FlowNodeMessage {
  kind: 'flowNode';
  runId: string;
  nodeId: string;
  traceId: string;
}
