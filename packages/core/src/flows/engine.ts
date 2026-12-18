/**
 * The flow engine: what each step does to rows.
 *
 * Rows stream through filter, derive, select and union one at a time, so memory stays flat.
 * Aggregate keeps one small accumulator per group. Sort keeps the rows it orders (with a limit,
 * only the top N). Join loads its second (right) input into a hash map and streams the first,
 * so put the smaller input second, which is usually an aggregate.
 */
import { matches, tenureYears } from '../reports/builder.js';
import type { Employee } from '../domain/types.js';
import type { ReportFilters } from '../domain/schemas.js';
import { joinedName, type Column } from './graph.js';
import type { Condition, DeriveColumn, FlowNode } from './schema.js';

export type Value = string | number | null;
export type Row = Record<string, Value>;

export interface EngineContext {
  today: string;
}

const isEmpty = (v: Value | undefined) => v === null || v === undefined || v === '';

/** Compare two cells: numbers numerically, everything else as text; empty cells sort last. */
export function compare(a: Value | undefined, b: Value | undefined): number {
  if (isEmpty(a)) return isEmpty(b) ? 0 : 1;
  if (isEmpty(b)) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** Make a condition value comparable with the cell: "1200000" typed in a form compares as a number. */
const coerce = (cell: Value | undefined, v: string | number) => (typeof cell === 'number' && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : v);

export function test(row: Row, c: Condition): boolean {
  const cell = row[c.field];
  switch (c.op) {
    case 'isEmpty':
      return isEmpty(cell);
    case 'notEmpty':
      return !isEmpty(cell);
    case 'in':
    case 'notIn': {
      const list = (Array.isArray(c.value) ? c.value : [c.value ?? '']).map((v) => coerce(cell, v));
      const found = list.some((v) => compare(cell, v) === 0);
      return c.op === 'in' ? found : !found;
    }
    case 'contains':
      return !isEmpty(cell) && String(cell).toLowerCase().includes(String(c.value ?? '').toLowerCase());
  }
  if (isEmpty(cell)) return c.op === 'neq';
  const v = coerce(cell, Array.isArray(c.value) ? (c.value[0] ?? '') : (c.value ?? ''));
  const d = compare(cell, v);
  switch (c.op) {
    case 'eq':
      return d === 0;
    case 'neq':
      return d !== 0;
    case 'gt':
      return d > 0;
    case 'gte':
      return d >= 0;
    case 'lt':
      return d < 0;
    case 'lte':
      return d <= 0;
  }
}

const num = (v: Value | undefined) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);
const roundTo = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

function derive(row: Row, d: DeriveColumn): Value {
  switch (d.kind) {
    case 'math': {
      const a = 'field' in d.left ? num(row[d.left.field]) : d.left.value;
      const b = 'field' in d.right ? num(row[d.right.field]) : d.right.value;
      if (a === null || b === null) return null;
      const out = d.op === 'add' ? a + b : d.op === 'sub' ? a - b : d.op === 'mul' ? a * b : b === 0 ? null : a / b;
      return out === null ? null : roundTo(out, d.round);
    }
    case 'year': {
      const v = row[d.field];
      return typeof v === 'string' && /^\d{4}/.test(v) ? Number(v.slice(0, 4)) : null;
    }
    case 'bucket': {
      const v = num(row[d.field]);
      return v === null ? null : Math.floor(v / d.size) * d.size;
    }
    case 'concat':
      return d.fields.map((f) => row[f] ?? '').join(d.separator);
    case 'constant':
      return d.value;
  }
}

/** Employees from the dataset, filtered, as rows. */
export async function* sourceRows(employees: AsyncIterable<Employee>, filters: ReportFilters, ctx: EngineContext): AsyncGenerator<Row> {
  for await (const e of employees) {
    if (!matches(e, filters, 'ALL')) continue;
    yield { ...e, tenureYears: tenureYears(e, ctx.today) } as unknown as Row;
  }
}

async function* filterRows(rows: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'filter' }>) {
  const { match, conditions } = node.config;
  for await (const r of rows) {
    if (match === 'all' ? conditions.every((c) => test(r, c)) : conditions.some((c) => test(r, c))) yield r;
  }
}

async function* deriveRows(rows: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'derive' }>) {
  for await (const r of rows) {
    const out = { ...r };
    for (const d of node.config.columns) out[d.name] = derive(out, d);
    yield out;
  }
}

async function* aggregateRows(rows: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'aggregate' }>) {
  const { groupBy, metrics } = node.config;
  // count: rows; filled: non-empty cells of the field; n/sum: numeric cells, for sum and avg.
  type Acc = { count: number; filled: number; sum: number; n: number; min: Value; max: Value; distinct?: Set<string> };
  const groups = new Map<string, { keys: Value[]; accs: Acc[] }>();
  for await (const r of rows) {
    const keys = groupBy.map((g) => r[g] ?? null);
    const id = JSON.stringify(keys);
    let g = groups.get(id);
    if (!g) {
      g = { keys, accs: metrics.map((m) => ({ count: 0, filled: 0, sum: 0, n: 0, min: null, max: null, ...(m.op === 'countDistinct' ? { distinct: new Set<string>() } : {}) })) };
      groups.set(id, g);
    }
    metrics.forEach((m, i) => {
      const acc = g.accs[i]!;
      acc.count++;
      if (!m.field) return;
      const v = r[m.field];
      if (isEmpty(v)) return;
      acc.filled++;
      const n = num(v);
      if (n !== null) {
        acc.sum += n;
        acc.n++;
      }
      if (acc.min === null || compare(v ?? null, acc.min) < 0) acc.min = v ?? null;
      if (acc.max === null || compare(v ?? null, acc.max) > 0) acc.max = v ?? null;
      acc.distinct?.add(String(v));
    });
  }
  const sorted = [...groups.values()].sort((a, b) => {
    for (let i = 0; i < a.keys.length; i++) {
      const d = compare(a.keys[i], b.keys[i]);
      if (d) return d;
    }
    return 0;
  });
  for (const g of sorted) {
    const out: Row = {};
    groupBy.forEach((k, i) => (out[k] = g.keys[i] ?? null));
    metrics.forEach((m, i) => {
      const a = g.accs[i]!;
      out[m.as] =
        m.op === 'count'
          ? m.field
            ? a.filled
            : a.count
          : m.op === 'sum'
            ? roundTo(a.sum, 6)
            : m.op === 'avg'
              ? a.n === 0
                ? null
                : roundTo(a.sum / a.n, 2)
              : m.op === 'min'
                ? a.min
                : m.op === 'max'
                  ? a.max
                  : (a.distinct?.size ?? 0);
    });
    yield out;
  }
}

async function* joinRows(left: AsyncIterable<Row>, right: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'join' }>, leftColumns: Column[], rightColumns: Column[]) {
  const { on, how } = node.config;
  const keyOf = (r: Row, side: 'left' | 'right') => {
    const parts = on.map((k) => r[k[side]]);
    return parts.some(isEmpty) ? undefined : JSON.stringify(parts.map((p) => (typeof p === 'number' ? p : String(p))));
  };
  const rightKeys = new Set(on.map((k) => k.right));
  const rightCols = rightColumns.filter((c) => !rightKeys.has(c.name)).map((c) => ({ from: c.name, to: joinedName(node.inputs[1] ?? 'right', c.name, leftColumns) }));

  const table = new Map<string, Row[]>();
  for await (const r of right) {
    const k = keyOf(r, 'right');
    if (k === undefined) continue;
    const list = table.get(k);
    if (list) list.push(r);
    else table.set(k, [r]);
  }
  for await (const l of left) {
    const k = keyOf(l, 'left');
    const matchesFound = k === undefined ? undefined : table.get(k);
    if (matchesFound) {
      for (const r of matchesFound) {
        const out = { ...l };
        for (const c of rightCols) out[c.to] = r[c.from] ?? null;
        yield out;
      }
    } else if (how === 'left') {
      const out = { ...l };
      for (const c of rightCols) out[c.to] = null;
      yield out;
    }
  }
}

async function* unionRows(inputs: AsyncIterable<Row>[], columns: Column[]) {
  for (const rows of inputs) {
    for await (const r of rows) yield Object.fromEntries(columns.map((c) => [c.name, r[c.name] ?? null])) as Row;
  }
}

async function* sortRows(rows: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'sort' }>) {
  const { by, limit } = node.config;
  const cmp = (a: Row, b: Row) => {
    for (const s of by) {
      const d = compare(a[s.field], b[s.field]);
      // Empty cells stay last in both directions.
      if (d) return s.dir === 'desc' && !isEmpty(a[s.field]) && !isEmpty(b[s.field]) ? -d : d;
    }
    return 0;
  };
  let kept: Row[] = [];
  for await (const r of rows) {
    kept.push(r);
    // With a limit, trim now and then so a "top 10 of 100,000" never holds all rows.
    if (limit && kept.length >= limit * 4 + 1000) kept = kept.sort(cmp).slice(0, limit);
  }
  kept.sort(cmp);
  yield* limit ? kept.slice(0, limit) : kept;
}

async function* selectRows(rows: AsyncIterable<Row>, node: Extract<FlowNode, { type: 'select' }>) {
  const cols = node.config.columns;
  for await (const r of rows) yield Object.fromEntries(cols.map((c) => [c.as ?? c.field, r[c.field] ?? null])) as Row;
}

/**
 * The rows a transform step produces from its inputs' rows.
 * `inputColumns` are the inputs' inferred columns (needed by join and union).
 */
export function transformRows(node: FlowNode, inputs: AsyncIterable<Row>[], inputColumns: Column[][], ownColumns: Column[]): AsyncIterable<Row> {
  const [first] = inputs;
  if (node.type !== 'union' && node.type !== 'join' && !first) throw new Error(`Step ${node.id} has no input`);
  switch (node.type) {
    case 'filter':
      return filterRows(first!, node);
    case 'derive':
      return deriveRows(first!, node);
    case 'aggregate':
      return aggregateRows(first!, node);
    case 'join':
      return joinRows(inputs[0]!, inputs[1]!, node, inputColumns[0] ?? [], inputColumns[1] ?? []);
    case 'union':
      return unionRows(inputs, ownColumns);
    case 'sort':
      return sortRows(first!, node);
    case 'select':
      return selectRows(first!, node);
    case 'output':
      return first!;
    case 'source':
      throw new Error('Sources read the dataset, not other steps');
  }
}
