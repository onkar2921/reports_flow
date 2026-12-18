/**
 * Inspector for one flow step: its inputs and a form for its type. Column pickers are filled
 * from the server's column inference, so you can only choose columns that will exist.
 */
import type { ReactNode } from 'react';
import { BANDS, DEPARTMENTS, LOCATIONS, type Column, type CondOp, type Condition, type DeriveCol, type FlowNode, type Metric, type MetricOp, type Operand, type Scalar } from './api';
import { NODE_META, OP_SYMBOL } from './FlowGraph';
import { IconPlus, IconTrash, IconX } from './icons';
import { FilterFields, Segmented } from './ReportBuilder';

interface Props {
  node: FlowNode;
  nodes: FlowNode[];
  columns: Record<string, Column[]>;
  issues: string[];
  onChange: (node: FlowNode) => void;
  onDelete: () => void;
}

const SUGGESTIONS: Record<string, readonly string[]> = { department: DEPARTMENTS, location: LOCATIONS, band: BANDS, status: ['ACTIVE', 'EXITED'] };
const SOURCE_FILTERS = ['departments', 'locations', 'bands', 'status', 'joinedFrom', 'joinedTo', 'minSalary', 'maxSalary'] as const;

/** Steps downstream of `id` (they cannot become its inputs: that would be a cycle). */
export function descendants(nodes: FlowNode[], id: string): Set<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const n of nodes) if (n.inputs.includes(cur) && !out.has(n.id)) (out.add(n.id), stack.push(n.id));
  }
  return out;
}

function ColumnSelect({ columns, value, onChange, types, placeholder = 'Choose a column' }: { columns: Column[]; value?: string; onChange: (v: string) => void; types?: Column['type'][]; placeholder?: string }) {
  const options = columns.filter((c) => !types || types.includes(c.type));
  const missing = value && !options.some((c) => c.name === value);
  return (
    <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} className={missing ? 'missing' : ''}>
      {!value && <option value="">{placeholder}</option>}
      {missing && <option value={value}>{value} (not available)</option>}
      {options.map((c) => (
        <option key={c.name} value={c.name}>
          {c.name}
        </option>
      ))}
    </select>
  );
}

function Section({ title, hint, children, action }: { title: string; hint?: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="insp-section">
      <div className="insp-head">
        <span className="group-label">
          {title} {hint && <span>{hint}</span>}
        </span>
        {action}
      </div>
      {children}
    </div>
  );
}

const AddButton = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button type="button" className="ghost" onClick={onClick}>
    <IconPlus size={14} /> {children}
  </button>
);
const RemoveButton = ({ onClick, label }: { onClick: () => void; label: string }) => (
  <button type="button" className="icon-btn" aria-label={label} onClick={onClick}>
    <IconX size={14} />
  </button>
);

function ValueInput({ column, op, value, onChange }: { column?: Column; op: CondOp; value?: Scalar | Scalar[]; onChange: (v: Scalar | Scalar[] | undefined) => void }) {
  if (op === 'isEmpty' || op === 'notEmpty') return null;
  const listId = column && SUGGESTIONS[column.name] ? `sugg-${column.name}` : undefined;
  const parse = (raw: string): Scalar => (column?.type === 'number' && raw.trim() !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : raw);
  if (op === 'in' || op === 'notIn') {
    const text = Array.isArray(value) ? value.join(', ') : '';
    return (
      <input
        placeholder="Values, comma separated"
        defaultValue={text}
        key={text}
        onBlur={(e) => onChange(e.target.value.split(',').map((v) => v.trim()).filter(Boolean).map(parse))}
      />
    );
  }
  return (
    <>
      <input
        type={column?.type === 'date' ? 'date' : column?.type === 'number' ? 'number' : 'text'}
        list={listId}
        value={Array.isArray(value) ? '' : (value ?? '')}
        placeholder="Value"
        onChange={(e) => onChange(e.target.value === '' ? '' : parse(e.target.value))}
      />
      {listId && (
        <datalist id={listId}>
          {SUGGESTIONS[column!.name]!.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </>
  );
}

function OperandInput({ columns, value, onChange }: { columns: Column[]; value: Operand; onChange: (v: Operand) => void }) {
  const isNumber = 'value' in value;
  return (
    <div className="operand">
      <select value={isNumber ? '#number' : value.field} onChange={(e) => onChange(e.target.value === '#number' ? { value: 1 } : { field: e.target.value })}>
        <option value="#number">Number…</option>
        {columns
          .filter((c) => c.type === 'number')
          .map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        {!isNumber && !columns.some((c) => c.name === value.field) && <option value={value.field}>{value.field} (not available)</option>}
      </select>
      {isNumber && <input type="number" value={value.value} onChange={(e) => onChange({ value: Number(e.target.value) })} />}
    </div>
  );
}

export function FlowNodeForm({ node, nodes, columns, issues, onChange, onDelete }: Props) {
  const meta = NODE_META[node.type];
  const input = columns[node.inputs[0] ?? ''] ?? [];
  const blocked = descendants(nodes, node.id);
  const candidates = nodes.filter((n) => n.id !== node.id && n.type !== 'output' && !blocked.has(n.id));
  const set = <T extends FlowNode>(patch: Partial<T>) => onChange({ ...node, ...patch } as FlowNode);
  const setConfig = (config: object) => onChange({ ...node, config } as FlowNode);
  const name = (id: string) => nodes.find((n) => n.id === id)?.label || id;

  const inputSelect = (index: number, label: string) => (
    <label className="field" key={index}>
      <span>{label}</span>
      <select
        value={node.inputs[index] ?? ''}
        onChange={(e) => {
          const next = [...node.inputs];
          next[index] = e.target.value;
          set({ inputs: next.filter(Boolean) });
        }}
      >
        <option value="">Choose a step</option>
        {candidates.map((c) => (
          <option key={c.id} value={c.id}>
            {name(c.id)}
          </option>
        ))}
      </select>
    </label>
  );

  let form: ReactNode = null;
  switch (node.type) {
    case 'source':
      form = (
        <Section title="Which employees">
          <div className="insp-filters">
            <FilterFields keys={SOURCE_FILTERS} filters={node.config.filters} defaultStatus="ALL" onChange={(filters) => setConfig({ filters })} />
          </div>
        </Section>
      );
      break;

    case 'filter': {
      const c = node.config;
      const update = (i: number, patch: Partial<Condition>) => setConfig({ ...c, conditions: c.conditions.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
      form = (
        <Section title="Keep rows where" action={<Segmented value={c.match} options={[['all', 'All match'], ['any', 'Any matches']]} onChange={(match) => setConfig({ ...c, match })} />}>
          {c.conditions.map((cond, i) => (
            <div className="cond" key={i}>
              <ColumnSelect columns={input} value={cond.field} onChange={(field) => update(i, { field })} />
              <select value={cond.op} onChange={(e) => update(i, { op: e.target.value as CondOp, value: ['in', 'notIn'].includes(e.target.value) ? [] : ['isEmpty', 'notEmpty'].includes(e.target.value) ? undefined : '' })}>
                {Object.entries(OP_SYMBOL).map(([op, sym]) => (
                  <option key={op} value={op}>
                    {sym}
                  </option>
                ))}
              </select>
              <ValueInput column={input.find((x) => x.name === cond.field)} op={cond.op} value={cond.value} onChange={(value) => update(i, { value })} />
              <RemoveButton label="Remove condition" onClick={() => setConfig({ ...c, conditions: c.conditions.filter((_, j) => j !== i) })} />
            </div>
          ))}
          <AddButton onClick={() => setConfig({ ...c, conditions: [...c.conditions, { field: input[0]?.name ?? '', op: 'notEmpty' }] })}>Condition</AddButton>
        </Section>
      );
      break;
    }

    case 'derive': {
      const cols = node.config.columns;
      const update = (i: number, next: DeriveCol) => setConfig({ columns: cols.map((x, j) => (j === i ? next : x)) });
      const firstNum = input.find((x) => x.type === 'number')?.name ?? '';
      const blank = (kind: DeriveCol['kind'], name: string): DeriveCol =>
        kind === 'math'
          ? { kind, name, op: 'mul', left: { field: firstNum }, right: { value: 1 }, round: 2 }
          : kind === 'year'
            ? { kind, name, field: input.find((x) => x.type === 'date')?.name ?? '' }
            : kind === 'bucket'
              ? { kind, name, field: firstNum, size: 100_000 }
              : kind === 'concat'
                ? { kind, name, fields: input.slice(0, 2).map((x) => x.name), separator: ' ' }
                : { kind, name, value: '' };
      form = (
        <Section title="New columns">
          {cols.map((d, i) => (
            <div className="derive" key={i}>
              <div className="derive-top">
                <input value={d.name} onChange={(e) => update(i, { ...d, name: e.target.value })} placeholder="column_name" aria-label="New column name" />
                <select value={d.kind} onChange={(e) => update(i, blank(e.target.value as DeriveCol['kind'], d.name))}>
                  <option value="math">Arithmetic</option>
                  <option value="year">Year of a date</option>
                  <option value="bucket">Bucket a number</option>
                  <option value="concat">Join text</option>
                  <option value="constant">Fixed value</option>
                </select>
                <RemoveButton label="Remove column" onClick={() => setConfig({ columns: cols.filter((_, j) => j !== i) })} />
              </div>
              {d.kind === 'math' && (
                <div className="derive-row">
                  <OperandInput columns={input} value={d.left} onChange={(left) => update(i, { ...d, left })} />
                  <select value={d.op} onChange={(e) => update(i, { ...d, op: e.target.value as typeof d.op })} className="narrow">
                    <option value="add">+</option>
                    <option value="sub">−</option>
                    <option value="mul">×</option>
                    <option value="div">÷</option>
                  </select>
                  <OperandInput columns={input} value={d.right} onChange={(right) => update(i, { ...d, right })} />
                  <label className="inline">
                    decimals
                    <input type="number" min={0} max={6} value={d.round} onChange={(e) => update(i, { ...d, round: Number(e.target.value) })} />
                  </label>
                </div>
              )}
              {d.kind === 'year' && <ColumnSelect columns={input} types={['date']} value={d.field} onChange={(field) => update(i, { ...d, field })} />}
              {d.kind === 'bucket' && (
                <div className="derive-row">
                  <ColumnSelect columns={input} types={['number']} value={d.field} onChange={(field) => update(i, { ...d, field })} />
                  <label className="inline">
                    every
                    <input type="number" min={1} value={d.size} onChange={(e) => update(i, { ...d, size: Number(e.target.value) })} />
                  </label>
                </div>
              )}
              {d.kind === 'concat' && (
                <div className="chips">
                  {input.map((c) => {
                    const on = d.fields.includes(c.name);
                    return (
                      <button type="button" key={c.name} className={`chip small${on ? ' on' : ''}`} onClick={() => update(i, { ...d, fields: on ? d.fields.filter((x) => x !== c.name) : [...d.fields, c.name] })}>
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              )}
              {d.kind === 'constant' && <input value={String(d.value)} onChange={(e) => update(i, { ...d, value: e.target.value })} placeholder="Value" />}
            </div>
          ))}
          <AddButton onClick={() => setConfig({ columns: [...cols, blank('math', `column_${cols.length + 1}`)] })}>Column</AddButton>
        </Section>
      );
      break;
    }

    case 'aggregate': {
      const c = node.config;
      const update = (i: number, patch: Partial<Metric>) => setConfig({ ...c, metrics: c.metrics.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
      form = (
        <>
          <Section title="Group by" hint={c.groupBy.length ? '' : 'none: one total row'}>
            <div className="chips">
              {input.map((col) => {
                const on = c.groupBy.includes(col.name);
                return (
                  <button type="button" key={col.name} className={`chip small${on ? ' on' : ''}`} onClick={() => setConfig({ ...c, groupBy: on ? c.groupBy.filter((g) => g !== col.name) : [...c.groupBy, col.name] })}>
                    {col.name}
                  </button>
                );
              })}
            </div>
          </Section>
          <Section title="Metrics">
            {c.metrics.map((m, i) => (
              <div className="cond" key={i}>
                <select value={m.op} onChange={(e) => update(i, { op: e.target.value as MetricOp })}>
                  {['count', 'sum', 'avg', 'min', 'max', 'countDistinct'].map((op) => (
                    <option key={op} value={op}>
                      {op === 'countDistinct' ? 'count distinct' : op}
                    </option>
                  ))}
                </select>
                {m.op === 'count' ? (
                  <select value={m.field ?? ''} onChange={(e) => update(i, { field: e.target.value || undefined })}>
                    <option value="">rows</option>
                    {input.map((col) => (
                      <option key={col.name} value={col.name}>
                        non-empty {col.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <ColumnSelect columns={input} types={m.op === 'sum' || m.op === 'avg' ? ['number'] : undefined} value={m.field} onChange={(field) => update(i, { field })} />
                )}
                <input value={m.as} onChange={(e) => update(i, { as: e.target.value })} placeholder="as" aria-label="Metric column name" />
                <RemoveButton label="Remove metric" onClick={() => setConfig({ ...c, metrics: c.metrics.filter((_, j) => j !== i) })} />
              </div>
            ))}
            <AddButton onClick={() => setConfig({ ...c, metrics: [...c.metrics, { op: 'count', as: `metric_${c.metrics.length + 1}` }] })}>Metric</AddButton>
          </Section>
        </>
      );
      break;
    }

    case 'join': {
      const c = node.config;
      const right = columns[node.inputs[1] ?? ''] ?? [];
      const update = (i: number, patch: Partial<{ left: string; right: string }>) => setConfig({ ...c, on: c.on.map((k, j) => (j === i ? { ...k, ...patch } : k)) });
      form = (
        <Section title="Match rows where" hint="the right input is held in memory: put the smaller one there" action={<Segmented value={c.how} options={[['inner', 'Only matches'], ['left', 'Keep all left']]} onChange={(how) => setConfig({ ...c, how })} />}>
          {c.on.map((k, i) => (
            <div className="cond" key={i}>
              <ColumnSelect columns={input} value={k.left} onChange={(left) => update(i, { left })} placeholder="Left column" />
              <span className="eq">=</span>
              <ColumnSelect columns={right} value={k.right} onChange={(r) => update(i, { right: r })} placeholder="Right column" />
              <RemoveButton label="Remove key" onClick={() => setConfig({ ...c, on: c.on.filter((_, j) => j !== i) })} />
            </div>
          ))}
          <AddButton onClick={() => setConfig({ ...c, on: [...c.on, { left: input[0]?.name ?? '', right: right[0]?.name ?? '' }] })}>Key</AddButton>
        </Section>
      );
      break;
    }

    case 'union':
      form = <p className="insp-note">Rows of every input, one after another. Columns are matched by name; a column missing from an input is left empty.</p>;
      break;

    case 'sort': {
      const c = node.config;
      form = (
        <Section title="Order by">
          {c.by.map((b, i) => (
            <div className="cond" key={i}>
              <ColumnSelect columns={input} value={b.field} onChange={(field) => setConfig({ ...c, by: c.by.map((x, j) => (j === i ? { ...x, field } : x)) })} />
              <Segmented value={b.dir} options={[['asc', '↑ Asc'], ['desc', '↓ Desc']]} onChange={(dir) => setConfig({ ...c, by: c.by.map((x, j) => (j === i ? { ...x, dir } : x)) })} />
              <RemoveButton label="Remove sort key" onClick={() => setConfig({ ...c, by: c.by.filter((_, j) => j !== i) })} />
            </div>
          ))}
          <AddButton onClick={() => setConfig({ ...c, by: [...c.by, { field: input[0]?.name ?? '', dir: 'asc' }] })}>Sort key</AddButton>
          <label className="field">
            <span>Keep only the first rows (optional)</span>
            <input type="number" min={1} value={c.limit ?? ''} placeholder="All rows" onChange={(e) => setConfig({ ...c, limit: e.target.value ? Number(e.target.value) : undefined })} />
          </label>
        </Section>
      );
      break;
    }

    case 'select': {
      const chosen = node.config.columns;
      form = (
        <Section title="Columns" hint="tick to keep; rename on the right">
          <div className="select-list">
            {input.map((col) => {
              const entry = chosen.find((x) => x.field === col.name);
              const toggle = () => setConfig({ columns: entry ? chosen.filter((x) => x.field !== col.name) : [...chosen, { field: col.name }] });
              return (
                <div className={`select-row${entry ? ' on' : ''}`} key={col.name}>
                  <label>
                    <input type="checkbox" checked={Boolean(entry)} onChange={toggle} /> {col.name}
                  </label>
                  {entry && (
                    <input
                      placeholder="same name"
                      value={entry.as ?? ''}
                      onChange={(e) => setConfig({ columns: chosen.map((x) => (x.field === col.name ? (e.target.value ? { ...x, as: e.target.value } : { field: x.field }) : x)) })}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </Section>
      );
      break;
    }

    case 'output':
      form = (
        <Section title="File">
          <label className="field">
            <span>File name</span>
            <input value={node.config.name} onChange={(e) => setConfig({ ...node.config, name: e.target.value })} maxLength={80} />
          </label>
          <Segmented value={node.config.format} options={[['xlsx', 'Excel (.xlsx)'], ['csv', 'CSV (.csv)']]} onChange={(format) => setConfig({ ...node.config, format })} />
        </Section>
      );
      break;
  }

  return (
    <div className="inspector">
      <div className={`insp-title ${meta.tone}`}>
        <span className="node-icon">
          <meta.Icon size={16} />
        </span>
        <div>
          <strong>{meta.label}</strong>
          <small>{meta.hint}</small>
        </div>
        <button type="button" className="icon-btn danger" aria-label="Delete step" title="Delete step" onClick={onDelete}>
          <IconTrash size={16} />
        </button>
      </div>

      <label className="field">
        <span>Label</span>
        <input value={node.label ?? ''} placeholder={node.id} onChange={(e) => set({ label: e.target.value || undefined })} maxLength={60} />
      </label>

      {node.type !== 'source' && (
        <Section title={node.type === 'union' ? 'Inputs' : node.type === 'join' ? 'Inputs' : 'Input'}>
          {node.type === 'join' ? (
            <div className="two">
              {inputSelect(0, 'Left')}
              {inputSelect(1, 'Right')}
            </div>
          ) : node.type === 'union' ? (
            <div className="chips">
              {candidates.map((c) => {
                const on = node.inputs.includes(c.id);
                return (
                  <button type="button" key={c.id} className={`chip small${on ? ' on' : ''}`} onClick={() => set({ inputs: on ? node.inputs.filter((x) => x !== c.id) : [...node.inputs, c.id] })}>
                    {name(c.id)}
                  </button>
                );
              })}
            </div>
          ) : (
            inputSelect(0, 'Rows from')
          )}
        </Section>
      )}

      {form}

      {issues.length > 0 && (
        <ul className="insp-issues">
          {issues.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}

      {columns[node.id] && (
        <Section title="Produces" hint={`${columns[node.id]!.length} columns`}>
          <div className="col-list">
            {columns[node.id]!.map((c) => (
              <span key={c.name} className={`col-pill ${c.type}`}>
                {c.name}
              </span>
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
