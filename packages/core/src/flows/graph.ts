/**
 * Graph checks and column inference for flows.
 *
 * Works out, before anything runs, which columns every node produces. That lets us reject a
 * flow that refers to a missing column, show real column names in the editor, and write the
 * right header in output files. It also orders the nodes (Kahn's algorithm), which detects cycles.
 */
import { ARITY, flowDefinitionSchema, type FlowDefinition, type FlowNode } from './schema.js';

export type ColumnType = 'string' | 'number' | 'date';
export interface Column {
  name: string;
  type: ColumnType;
}
export interface GraphIssue {
  nodeId?: string;
  message: string;
}
export interface FlowAnalysis {
  ok: boolean;
  errors: GraphIssue[];
  warnings: GraphIssue[];
  /** Nodes in an order where every node comes after its inputs. */
  order: string[];
  columns: Record<string, Column[]>;
  children: Record<string, string[]>;
}

/** Columns the source step reads from the employee dataset. */
export const EMPLOYEE_COLUMNS: Column[] = [
  { name: 'employeeId', type: 'string' },
  { name: 'name', type: 'string' },
  { name: 'email', type: 'string' },
  { name: 'department', type: 'string' },
  { name: 'location', type: 'string' },
  { name: 'title', type: 'string' },
  { name: 'level', type: 'number' },
  { name: 'band', type: 'string' },
  { name: 'salary', type: 'number' },
  { name: 'joinDate', type: 'date' },
  { name: 'exitDate', type: 'date' },
  { name: 'status', type: 'string' },
  { name: 'tenureYears', type: 'number' },
];

/** Name for a right-hand join column that clashes with a left-hand one. */
export const joinedName = (rightNodeId: string, name: string, left: Column[]) => (left.some((c) => c.name === name) ? `${rightNodeId}_${name}` : name);

function inferColumns(node: FlowNode, inputs: Column[][], issue: (message: string) => void): Column[] {
  const input = inputs[0] ?? [];
  const find = (cols: Column[], name: string, where = 'the input') => {
    const col = cols.find((c) => c.name === name);
    if (!col) issue(`Column "${name}" is not in ${where}`);
    return col;
  };
  const needNumber = (name: string) => {
    const col = find(input, name);
    if (col && col.type !== 'number') issue(`Column "${name}" must be a number`);
  };
  const unique = (cols: Column[]) => {
    const seen = new Set<string>();
    for (const c of cols) {
      if (seen.has(c.name)) issue(`Column "${c.name}" appears twice`);
      seen.add(c.name);
    }
    return cols;
  };

  switch (node.type) {
    case 'source':
      return EMPLOYEE_COLUMNS;
    case 'filter':
      for (const c of node.config.conditions) {
        const col = find(input, c.field);
        if (col && c.op === 'contains' && col.type !== 'string') issue(`"contains" needs a text column, not "${c.field}"`);
      }
      return input;
    case 'derive': {
      const out = [...input];
      for (const d of node.config.columns) {
        if (out.some((c) => c.name === d.name)) issue(`Column "${d.name}" already exists`);
        if (d.kind === 'math') {
          for (const side of [d.left, d.right]) if ('field' in side) needNumber(side.field);
          out.push({ name: d.name, type: 'number' });
        } else if (d.kind === 'year') {
          const col = find(input, d.field);
          if (col && col.type !== 'date') issue(`"year" needs a date column, not "${d.field}"`);
          out.push({ name: d.name, type: 'number' });
        } else if (d.kind === 'bucket') {
          needNumber(d.field);
          out.push({ name: d.name, type: 'number' });
        } else if (d.kind === 'concat') {
          for (const f of d.fields) find(input, f);
          out.push({ name: d.name, type: 'string' });
        } else {
          out.push({ name: d.name, type: typeof d.value === 'number' ? 'number' : 'string' });
        }
      }
      return out;
    }
    case 'aggregate': {
      const out: Column[] = [];
      for (const g of node.config.groupBy) {
        const col = find(input, g);
        if (col) out.push(col);
      }
      for (const m of node.config.metrics) {
        if (m.op === 'sum' || m.op === 'avg') needNumber(m.field ?? '');
        const col = m.field ? find(input, m.field) : undefined;
        out.push({ name: m.as, type: m.op === 'min' || m.op === 'max' ? (col?.type ?? 'number') : 'number' });
      }
      return unique(out);
    }
    case 'join': {
      const [left = [], right = []] = inputs;
      for (const k of node.config.on) {
        const l = find(left, k.left, 'the left input');
        const r = find(right, k.right, 'the right input');
        if (l && r && l.type !== r.type) issue(`Cannot join ${l.type} "${k.left}" with ${r.type} "${k.right}"`);
      }
      const rightKeys = new Set(node.config.on.map((k) => k.right));
      return [...left, ...right.filter((c) => !rightKeys.has(c.name)).map((c) => ({ ...c, name: joinedName(node.inputs[1] ?? 'right', c.name, left) }))];
    }
    case 'union': {
      const out: Column[] = [];
      for (const cols of inputs) for (const c of cols) if (!out.some((o) => o.name === c.name)) out.push(c);
      return out;
    }
    case 'sort':
      for (const s of node.config.by) find(input, s.field);
      return input;
    case 'select':
      return unique(
        node.config.columns.flatMap((s) => {
          const col = find(input, s.field);
          return col ? [{ name: s.as ?? s.field, type: col.type }] : [];
        }),
      );
    case 'output':
      return input;
  }
}

export function analyzeFlow(def: FlowDefinition): FlowAnalysis {
  const errors: GraphIssue[] = [];
  const warnings: GraphIssue[] = [];
  const byId = new Map<string, FlowNode>();
  for (const n of def.nodes) {
    if (byId.has(n.id)) errors.push({ nodeId: n.id, message: `Two steps have the id "${n.id}"` });
    byId.set(n.id, n);
  }

  const children: Record<string, string[]> = Object.fromEntries(def.nodes.map((n) => [n.id, []]));
  for (const n of def.nodes) {
    const arity = ARITY[n.type];
    if (n.inputs.length < arity.min || n.inputs.length > arity.max) {
      const want = arity.min === arity.max ? `${arity.min}` : `${arity.min} to ${arity.max}`;
      errors.push({ nodeId: n.id, message: `A ${n.type} step takes ${want} input${arity.max === 1 ? '' : 's'}, it has ${n.inputs.length}` });
    }
    if (new Set(n.inputs).size !== n.inputs.length) errors.push({ nodeId: n.id, message: 'The same input is listed twice' });
    for (const p of n.inputs) {
      const parent = byId.get(p);
      if (!parent) errors.push({ nodeId: n.id, message: `Input "${p}" does not exist` });
      else if (parent.type === 'output') errors.push({ nodeId: n.id, message: `"${p}" is an output; outputs cannot feed other steps` });
      else children[p]!.push(n.id);
    }
  }

  // Kahn's algorithm: repeatedly take nodes whose inputs are all placed. Leftovers are on a cycle.
  const indegree = new Map(def.nodes.map((n) => [n.id, n.inputs.filter((p) => byId.has(p) && byId.get(p)!.type !== 'output').length]));
  const ready = def.nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const c of children[id] ?? []) {
      indegree.set(c, (indegree.get(c) ?? 0) - 1);
      if (indegree.get(c) === 0) ready.push(c);
    }
  }
  const cyclic = def.nodes.filter((n) => !order.includes(n.id));
  for (const n of cyclic) errors.push({ nodeId: n.id, message: 'This step is part of a cycle: a flow must not loop back on itself' });

  if (!def.nodes.some((n) => n.type === 'output')) errors.push({ message: 'Add at least one output step, or the flow produces no file' });

  // Steps that never reach an output do work nobody can download.
  const reachesOutput = new Set<string>();
  for (const id of [...order].reverse()) {
    const node = byId.get(id)!;
    if (node.type === 'output' || (children[id] ?? []).some((c) => reachesOutput.has(c))) reachesOutput.add(id);
  }
  for (const id of order) if (!reachesOutput.has(id)) warnings.push({ nodeId: id, message: 'This step does not lead to any output' });

  const columns: Record<string, Column[]> = {};
  for (const id of order) {
    const node = byId.get(id)!;
    const inputs = node.inputs.map((p) => columns[p] ?? []);
    columns[id] = inferColumns(node, inputs, (message) => errors.push({ nodeId: id, message }));
  }

  return { ok: errors.length === 0, errors, warnings, order, columns, children };
}

/**
 * Validate an unknown body as a flow: shape first (zod), then the graph.
 * Shape errors are mapped to the node they belong to, so the editor can highlight it.
 */
export function checkFlow(input: unknown): { definition?: FlowDefinition; analysis: FlowAnalysis } {
  const parsed = flowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    const raw = input as { nodes?: { id?: unknown }[] } | undefined;
    const errors = parsed.error.issues.map((issue) => {
      const [first, index, ...rest] = issue.path;
      const nodeId = first === 'nodes' && typeof index === 'number' ? raw?.nodes?.[index]?.id : undefined;
      const where = rest.length ? `${rest.join('.')}: ` : '';
      return { ...(typeof nodeId === 'string' ? { nodeId } : {}), message: `${where}${issue.message}` };
    });
    return { analysis: { ok: false, errors, warnings: [], order: [], columns: {}, children: {} } };
  }
  return { definition: parsed.data, analysis: analyzeFlow(parsed.data) };
}
