/**
 * Draws a flow as a top-to-bottom DAG. Layered layout: a step's row is one more than its
 * furthest input's, so every edge points down; each row is centred. Edges are SVG curves
 * under HTML node cards.
 */
import type { ComponentType, SVGProps } from 'react';
import type { Column, FlowNode, NodeRun, NodeType } from './api';
import { IconAlert, IconCheck, IconColumns, IconDatabase, IconDownload, IconFilter, IconFx, IconLayers, IconMerge, IconSigma, IconSort, IconX } from './icons';

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

export const NODE_META: Record<NodeType, { label: string; hint: string; Icon: Icon; tone: string }> = {
  source: { label: 'Source', hint: 'Employees from the dataset', Icon: IconDatabase, tone: 'blue' },
  filter: { label: 'Filter', hint: 'Keep rows that match', Icon: IconFilter, tone: 'amber' },
  derive: { label: 'Derive', hint: 'Add computed columns', Icon: IconFx, tone: 'teal' },
  aggregate: { label: 'Aggregate', hint: 'Group and summarise', Icon: IconSigma, tone: 'violet' },
  join: { label: 'Join', hint: 'Match rows of two inputs', Icon: IconMerge, tone: 'pink' },
  union: { label: 'Union', hint: 'Stack inputs on top of each other', Icon: IconLayers, tone: 'pink' },
  sort: { label: 'Sort', hint: 'Order rows, keep the top N', Icon: IconSort, tone: 'slate' },
  select: { label: 'Select', hint: 'Pick and rename columns', Icon: IconColumns, tone: 'slate' },
  output: { label: 'Output', hint: 'Write a CSV or Excel file', Icon: IconDownload, tone: 'green' },
};

export function nodeSummary(n: FlowNode): string {
  switch (n.type) {
    case 'source': {
      const f = n.config.filters;
      const parts = [f.departments?.join(', '), f.locations?.join(', '), f.bands?.join(', '), f.status && f.status !== 'ALL' ? f.status.toLowerCase() : ''].filter(Boolean);
      return parts.length ? parts.join(' · ') : 'All employees';
    }
    case 'filter':
      return n.config.conditions.map((c) => `${c.field} ${OP_SYMBOL[c.op]}${c.value !== undefined ? ` ${Array.isArray(c.value) ? c.value.join('|') : c.value}` : ''}`).join(n.config.match === 'all' ? ' and ' : ' or ');
    case 'derive':
      return `+ ${n.config.columns.map((c) => c.name).join(', ')}`;
    case 'aggregate':
      return `${n.config.groupBy.length ? `by ${n.config.groupBy.join(', ')}` : 'total'} → ${n.config.metrics.map((m) => m.as).join(', ')}`;
    case 'join':
      return `${n.config.how} on ${n.config.on.map((k) => (k.left === k.right ? k.left : `${k.left}=${k.right}`)).join(', ')}`;
    case 'union':
      return `${n.inputs.length} inputs`;
    case 'sort':
      return `${n.config.by.map((b) => `${b.field} ${b.dir === 'desc' ? '↓' : '↑'}`).join(', ')}${n.config.limit ? ` · top ${n.config.limit}` : ''}`;
    case 'select':
      return n.config.columns.map((c) => c.as ?? c.field).join(', ');
    case 'output':
      return `${n.config.name} · ${n.config.format.toUpperCase()}`;
  }
}

export const OP_SYMBOL: Record<string, string> = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', in: 'in', notIn: 'not in', contains: 'contains', isEmpty: 'is empty', notEmpty: 'is set' };

const W = 228;
const H = 104;
const GAP_X = 24;
const GAP_Y = 46;
const PAD = 24;

export function layout(nodes: FlowNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const level = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    if (level.has(id)) return level.get(id)!;
    if (visiting.has(id)) return 0; // a cycle: the validator reports it; just keep drawing
    visiting.add(id);
    const n = byId.get(id);
    const d = n && n.inputs.length ? 1 + Math.max(...n.inputs.map((p) => (byId.has(p) ? depth(p) : -1))) : 0;
    visiting.delete(id);
    level.set(id, Math.max(0, d));
    return Math.max(0, d);
  };
  nodes.forEach((n) => depth(n.id));
  const rows: string[][] = [];
  for (const n of nodes) (rows[level.get(n.id)!] ??= []).push(n.id);
  const widest = Math.max(1, ...rows.map((r) => r?.length ?? 0));
  const width = PAD * 2 + widest * (W + GAP_X) - GAP_X;
  const pos = new Map<string, { x: number; y: number }>();
  rows.forEach((ids, r) => {
    const rowWidth = ids.length * (W + GAP_X) - GAP_X;
    const left = (width - rowWidth) / 2;
    ids.forEach((id, c) => pos.set(id, { x: left + c * (W + GAP_X), y: PAD + r * (H + GAP_Y) }));
  });
  const height = PAD * 2 + Math.max(1, rows.length) * (H + GAP_Y) - GAP_Y;
  return { pos, width, height };
}

interface Props {
  nodes: FlowNode[];
  selected?: string;
  onSelect: (id: string) => void;
  errorIds?: Set<string>;
  warningIds?: Set<string>;
  columns?: Record<string, Column[]>;
  states?: Record<string, NodeRun>;
}

const STATUS_TEXT: Record<string, string> = { PENDING: 'Waiting', QUEUED: 'Queued', RUNNING: 'Running', DONE: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped' };

export function FlowGraph({ nodes, selected, onSelect, errorIds, warningIds, columns, states }: Props) {
  const { pos, width, height } = layout(nodes);
  const edges = nodes.flatMap((n) =>
    n.inputs
      .filter((p) => pos.has(p))
      .map((p, i) => {
        const a = pos.get(p)!;
        const b = pos.get(n.id)!;
        const x1 = a.x + W / 2;
        const y1 = a.y + H;
        // Several inputs land at different points along the top, so a join shows which side is which.
        const x2 = b.x + (n.inputs.length > 1 ? (W * (i + 1)) / (n.inputs.length + 1) : W / 2);
        const y2 = b.y;
        const dy = Math.max(24, (y2 - y1) / 2);
        const state = states?.[p]?.status;
        return { key: `${p}->${n.id}`, d: `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`, done: state === 'DONE', backwards: y2 <= y1 };
      }),
  );

  return (
    <div className="graph-scroll">
      <div className="graph" style={{ width, height }}>
        <svg width={width} height={height} className="edges" aria-hidden="true">
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="#a5a8c8" />
            </marker>
            <marker id="arrow-done" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="#10b981" />
            </marker>
          </defs>
          {edges.map((e) => (
            <path key={e.key} d={e.d} className={`edge${e.done ? ' done' : ''}${e.backwards ? ' bad' : ''}`} markerEnd={`url(#${e.done ? 'arrow-done' : 'arrow'})`} />
          ))}
        </svg>
        {nodes.map((n) => {
          const p = pos.get(n.id)!;
          const meta = NODE_META[n.type];
          const state = states?.[n.id];
          const cls = ['node', meta.tone, selected === n.id ? 'selected' : '', errorIds?.has(n.id) ? 'has-error' : '', state ? `st-${state.status.toLowerCase()}` : ''].join(' ');
          return (
            <button type="button" key={n.id} className={cls} style={{ left: p.x, top: p.y, width: W, height: H }} onClick={() => onSelect(n.id)}>
              <span className="node-head">
                <span className="node-icon">
                  <meta.Icon size={15} />
                </span>
                <span className="node-title">{n.label || n.id}</span>
                {errorIds?.has(n.id) ? (
                  <IconAlert className="node-flag bad" size={15} />
                ) : warningIds?.has(n.id) ? (
                  <IconAlert className="node-flag warn" size={15} />
                ) : null}
              </span>
              <span className="node-sum">{nodeSummary(n)}</span>
              <span className="node-foot">
                {state ? (
                  <>
                    <span className={`node-status ${state.status.toLowerCase()}`}>
                      {state.status === 'DONE' ? <IconCheck size={11} /> : state.status === 'FAILED' ? <IconX size={11} /> : <span className="dot" />}
                      {STATUS_TEXT[state.status]}
                    </span>
                    <span>{state.rowCount !== undefined ? `${state.rowCount.toLocaleString()} rows` : ''}</span>
                    <span>{state.durationMs !== undefined ? `${(state.durationMs / 1000).toFixed(2)} s` : ''}</span>
                  </>
                ) : (
                  <>
                    <span className="node-type">{meta.label}</span>
                    <span>{columns?.[n.id] ? `${columns[n.id]!.length} cols` : ''}</span>
                  </>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
