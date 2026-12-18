/**
 * Flows: build report pipelines as a DAG, run them, watch every step, download the outputs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, type Column, type Flow, type FlowDefinition, type FlowNode, type FlowRun, type FlowTemplate, type NodeType, type Preview, type Validation } from './api';
import { FlowGraph, NODE_META } from './FlowGraph';
import { FlowNodeForm } from './FlowNodeForm';
import { IconAlert, IconCalendar, IconCheck, IconChevronLeft, IconDownload, IconEye, IconFlow, IconPlay, IconPlus, IconRetry, IconSave, IconTrash } from './icons';
import { timeAgo } from './Jobs';
import { useRuleForm } from './RuleFields';

interface Props {
  onAuthLost: () => void;
  onScheduled: () => void;
}

const BLANK: FlowDefinition = {
  name: 'Untitled flow',
  nodes: [
    { id: 'source_1', type: 'source', label: 'Employees', inputs: [], config: { filters: {} } },
    { id: 'output_1', type: 'output', label: 'File', inputs: ['source_1'], config: { name: 'Untitled flow', format: 'xlsx' } },
  ],
};

/** Only the fields the API accepts as a flow definition. */
const toDefinition = (f: FlowDefinition): FlowDefinition => ({ name: f.name, ...(f.description ? { description: f.description } : {}), nodes: f.nodes });

const ADDABLE: NodeType[] = ['source', 'filter', 'derive', 'aggregate', 'join', 'union', 'sort', 'select', 'output'];

/** A new step with a config that is valid for its input where possible. */
function newNode(type: NodeType, nodes: FlowNode[], from: FlowNode | undefined, cols: Column[], flowName: string): FlowNode {
  let k = nodes.filter((n) => n.type === type).length + 1;
  while (nodes.some((n) => n.id === `${type}_${k}`)) k++;
  const id = `${type}_${k}`;
  const inputs = type === 'source' || !from || from.type === 'output' ? [] : [from.id];
  const first = cols[0]?.name ?? '';
  const num = cols.find((c) => c.type === 'number')?.name ?? '';
  const text = cols.find((c) => c.type === 'string')?.name ?? first;
  const base = { id, inputs, label: NODE_META[type].label };
  switch (type) {
    case 'source':
      return { ...base, type, config: { filters: {} } };
    case 'filter':
      return { ...base, type, config: { match: 'all', conditions: [{ field: first, op: 'notEmpty' }] } };
    case 'derive':
      return { ...base, type, config: { columns: [{ kind: 'math', name: `${num || 'value'}_x2`, op: 'mul', left: { field: num }, right: { value: 2 }, round: 2 }] } };
    case 'aggregate':
      return { ...base, type, config: { groupBy: text ? [text] : [], metrics: [{ op: 'count', as: 'rows' }] } };
    case 'join':
      return { ...base, type, config: { how: 'inner', on: [{ left: text, right: text }] } };
    case 'union':
      return { ...base, type, config: {} };
    case 'sort':
      return { ...base, type, config: { by: [{ field: num || first, dir: 'desc' }] } };
    case 'select':
      return { ...base, type, config: { columns: cols.slice(0, 4).map((c) => ({ field: c.name })) } };
    case 'output':
      return { ...base, type, config: { name: flowName, format: 'xlsx' } };
  }
}

export function Flows({ onAuthLost, onScheduled }: Props) {
  const [flows, setFlows] = useState<Flow[] | null>(null);
  const [templates, setTemplates] = useState<FlowTemplate[]>([]);
  const [open, setOpen] = useState<{ flowId?: string; definition: FlowDefinition; key: number } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [f, t] = await Promise.all([api.listFlows(), api.flowTemplates()]);
      setFlows(f.items);
      setTemplates(t.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError((err as Error).message);
    }
  }, [onAuthLost]);
  useEffect(() => {
    load();
  }, [load]);

  if (open) {
    return (
      <FlowEditor
        key={open.key}
        flowId={open.flowId}
        initial={open.definition}
        onBack={() => (setOpen(null), load())}
        onAuthLost={onAuthLost}
        onScheduled={onScheduled}
        onSaved={(flow) => setOpen((o) => (o ? { ...o, flowId: flow.flowId } : o))}
      />
    );
  }

  const start = (definition: FlowDefinition, flowId?: string) => setOpen({ flowId, definition: structuredClone(toDefinition(definition)), key: Date.now() });

  return (
    <>
      {error && <div className="toast bad">{error}</div>}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Your flows</h2>
            <p className="sub">Each flow is a pipeline of steps. Steps whose inputs are ready run in parallel on separate workers.</p>
          </div>
          <button className="primary" onClick={() => start(BLANK)}>
            <IconPlus size={15} /> New flow
          </button>
        </div>
        {flows === null ? (
          <div className="skeleton" />
        ) : flows.length === 0 ? (
          <div className="empty">
            <IconFlow size={28} />
            <strong>No flows yet</strong>
            <span>Start from a template below, or build one from scratch.</span>
          </div>
        ) : (
          <div className="flow-grid">
            {flows.map((f) => (
              <button key={f.flowId} className="flow-card" onClick={() => start(f, f.flowId)}>
                <MiniGraph nodes={f.nodes} />
                <strong>{f.name}</strong>
                <span>
                  {f.nodes.length} steps · {f.nodes.filter((n) => n.type === 'output').length} output{f.nodes.filter((n) => n.type === 'output').length === 1 ? '' : 's'} · edited {timeAgo(f.updatedAt)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>Start from a template</h2>
            <p className="sub">Ready-made pipelines that show what a single report cannot do: branches, joins and several files at once.</p>
          </div>
        </div>
        <div className="flow-grid">
          {templates.map((t) => (
            <button key={t.id} className="flow-card template" onClick={() => start(t.definition)}>
              <MiniGraph nodes={t.definition.nodes} />
              <strong>{t.title}</strong>
              <span>{t.description}</span>
            </button>
          ))}
        </div>
      </section>
    </>
  );
}

/** Tiny dot-and-line preview of a flow's shape for the gallery cards. */
function MiniGraph({ nodes }: { nodes: FlowNode[] }) {
  const level = new Map<string, number>();
  const depth = (n: FlowNode, guard = 0): number => {
    if (level.has(n.id)) return level.get(n.id)!;
    const d = guard > 50 || !n.inputs.length ? 0 : 1 + Math.max(...n.inputs.map((p) => { const q = nodes.find((x) => x.id === p); return q ? depth(q, guard + 1) : 0; }));
    level.set(n.id, d);
    return d;
  };
  nodes.forEach((n) => depth(n));
  const rows = new Map<number, number>();
  const pos = new Map<string, [number, number]>();
  for (const n of nodes) {
    const l = level.get(n.id)!;
    const r = rows.get(l) ?? 0;
    rows.set(l, r + 1);
    pos.set(n.id, [10 + l * 26, 10 + r * 16]);
  }
  const w = 20 + Math.max(...[...level.values()]) * 26;
  const h = 20 + (Math.max(...rows.values()) - 1) * 16;
  return (
    <svg className="mini" viewBox={`0 0 ${Math.max(w, 60)} ${Math.max(h, 20)}`} height={Math.min(56, Math.max(h, 20) * 1.4)} aria-hidden="true">
      {nodes.flatMap((n) =>
        n.inputs.filter((p) => pos.has(p)).map((p) => {
          const [x1, y1] = pos.get(p)!;
          const [x2, y2] = pos.get(n.id)!;
          return <path key={`${p}-${n.id}`} d={`M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`} />;
        }),
      )}
      {nodes.map((n) => {
        const [x, y] = pos.get(n.id)!;
        return <circle key={n.id} cx={x} cy={y} r={4.5} className={NODE_META[n.type].tone} />;
      })}
    </svg>
  );
}

// --- Editor --------------------------------------------------------------------------------

interface EditorProps {
  flowId?: string;
  initial: FlowDefinition;
  onBack: () => void;
  onAuthLost: () => void;
  onScheduled: () => void;
  onSaved: (flow: Flow) => void;
}

function FlowEditor({ flowId, initial, onBack, onAuthLost, onScheduled, onSaved }: EditorProps) {
  const [draft, setDraft] = useState<FlowDefinition>(initial);
  const [saved, setSaved] = useState(flowId ? JSON.stringify(initial) : '');
  const [validation, setValidation] = useState<Validation | null>(null);
  const [selected, setSelected] = useState<string | undefined>(initial.nodes[0]?.id);
  const [runs, setRuns] = useState<FlowRun[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [panel, setPanel] = useState<'none' | 'schedule'>('none');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(draft) !== saved;

  const guard = useCallback(
    async (work: () => Promise<void>) => {
      setError('');
      try {
        await work();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return onAuthLost();
        setError((err as Error).message);
      }
    },
    [onAuthLost],
  );

  // Live validation while editing (debounced): errors per step and the columns each produces.
  useEffect(() => {
    const t = setTimeout(() => {
      api.validateFlow(draft).then(setValidation, () => undefined);
    }, 250);
    return () => clearTimeout(t);
  }, [draft]);

  const loadRuns = useCallback(() => (flowId ? guard(async () => setRuns((await api.listFlowRuns(flowId)).items)) : Promise.resolve()), [flowId, guard]);
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);
  const anyRunning = runs.some((r) => r.status === 'RUNNING');
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(loadRuns, 2000);
    return () => clearInterval(t);
  }, [anyRunning, loadRuns]);

  const columns = validation?.columns ?? {};
  const errorIds = useMemo(() => new Set((validation?.errors ?? []).map((e) => e.nodeId).filter((x): x is string => Boolean(x))), [validation]);
  const warningIds = useMemo(() => new Set((validation?.warnings ?? []).map((e) => e.nodeId).filter((x): x is string => Boolean(x))), [validation]);
  const node = draft.nodes.find((n) => n.id === selected);

  const updateNode = (next: FlowNode) => setDraft((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === next.id ? next : n)) }));
  const deleteNode = (id: string) => {
    setDraft((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== id).map((n) => ({ ...n, inputs: n.inputs.filter((p) => p !== id) })) }));
    setSelected(undefined);
  };
  const addNode = (type: NodeType) => {
    const from = draft.nodes.find((n) => n.id === selected);
    const n = newNode(type, draft.nodes, from, from ? (columns[from.id] ?? []) : [], draft.name);
    setDraft((d) => ({ ...d, nodes: [...d.nodes, n] }));
    setSelected(n.id);
    setRunId(null);
  };

  const save = async (): Promise<string | undefined> => {
    let id = flowId;
    await guard(async () => {
      const flow = id ? await api.updateFlow(id, draft) : await api.createFlow(draft);
      const def = toDefinition(flow);
      id = flow.flowId;
      setDraft(def);
      setSaved(JSON.stringify(def));
      onSaved(flow);
      setMessage('Saved.');
    });
    return id;
  };

  const run = () =>
    guard(async () => {
      setBusy(true);
      setMessage('');
      try {
        const id = dirty || !flowId ? await save() : flowId;
        if (!id) return;
        const { runId: newRun } = await api.runFlow(id);
        setRunId(newRun);
        setMessage('');
        const list = await api.listFlowRuns(id);
        setRuns(list.items);
      } finally {
        setBusy(false);
      }
    });

  const remove = () =>
    guard(async () => {
      if (!flowId || !window.confirm(`Delete “${draft.name}”? Its past runs stay downloadable until they expire.`)) return;
      await api.deleteFlow(flowId);
      onBack();
    });

  const problems = validation?.errors ?? [];
  const issuesFor = (id: string) => problems.filter((p) => p.nodeId === id).map((p) => p.message);

  return (
    <div className="flow-editor">
      <div className="editor-bar card">
        <button className="icon-btn" onClick={onBack} aria-label="Back to flows" title="Back to flows">
          <IconChevronLeft />
        </button>
        <div className="editor-names">
          <input className="title-input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={80} aria-label="Flow name" />
          <input className="desc-input" value={draft.description ?? ''} placeholder="Add a description" onChange={(e) => setDraft({ ...draft, description: e.target.value || undefined })} maxLength={300} aria-label="Flow description" />
        </div>
        <span className={`check ${validation ? (validation.valid ? 'ok' : 'bad') : ''}`}>
          {validation ? validation.valid ? <><IconCheck size={14} /> Valid</> : <><IconAlert size={14} /> {problems.length} problem{problems.length === 1 ? '' : 's'}</> : 'Checking…'}
        </span>
        {flowId && (
          <>
            <button className="icon-btn danger" onClick={remove} aria-label="Delete flow" title="Delete flow">
              <IconTrash size={17} />
            </button>
            <button className="secondary" onClick={() => setPanel(panel === 'schedule' ? 'none' : 'schedule')} disabled={dirty}>
              <IconCalendar size={15} /> Schedule
            </button>
          </>
        )}
        <button className="secondary" onClick={() => save()} disabled={!dirty || !validation?.valid}>
          <IconSave size={15} /> {dirty ? 'Save' : 'Saved'}
        </button>
        <button className="primary" onClick={run} disabled={busy || !validation?.valid}>
          <IconPlay size={15} /> {dirty || !flowId ? 'Save & run' : 'Run'}
        </button>
      </div>

      {message && <div className="toast ok">{message}</div>}
      {error && <div className="toast bad">{error}</div>}
      {panel === 'schedule' && flowId && <SchedulePanel flowId={flowId} flowName={draft.name} onDone={() => (setPanel('none'), onScheduled())} guard={guard} />}

      {runId ? (
        <RunView runId={runId} onClose={() => setRunId(null)} onAuthLost={onAuthLost} onChanged={loadRuns} />
      ) : (
        <div className="editor-body">
          <section className="card canvas-card">
            <div className="palette">
              <span className="palette-label">Add step{node && node.type !== 'output' ? ` after “${node.label || node.id}”` : ''}</span>
              {ADDABLE.map((t) => {
                const M = NODE_META[t];
                return (
                  <button key={t} type="button" className={`palette-btn ${M.tone}`} onClick={() => addNode(t)} title={M.hint}>
                    <M.Icon size={14} /> {M.label}
                  </button>
                );
              })}
            </div>
            <FlowGraph nodes={draft.nodes} selected={selected} onSelect={setSelected} errorIds={errorIds} warningIds={warningIds} columns={columns} />
            {(problems.length > 0 || (validation?.warnings.length ?? 0) > 0) && (
              <ul className="flow-issues">
                {[...problems.map((p) => ({ ...p, tone: 'bad' })), ...(validation?.warnings ?? []).map((w) => ({ ...w, tone: 'warn' }))].map((p) => (
                  <li key={`${p.tone}${p.nodeId}${p.message}`} className={p.tone}>
                    <IconAlert size={14} />
                    {p.nodeId ? (
                      <button type="button" className="link" onClick={() => setSelected(p.nodeId)}>
                        {draft.nodes.find((n) => n.id === p.nodeId)?.label || p.nodeId}
                      </button>
                    ) : null}
                    <span>{p.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <aside className="card side">
            {node ? (
              <FlowNodeForm key={node.id} node={node} nodes={draft.nodes} columns={columns} issues={issuesFor(node.id)} onChange={updateNode} onDelete={() => deleteNode(node.id)} />
            ) : (
              <div className="empty slim">
                <IconFlow size={24} />
                <strong>Select a step</strong>
                <span>Click a step to edit it, or add one from the bar above. New steps connect to the selected one.</span>
              </div>
            )}
          </aside>
        </div>
      )}

      {flowId && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>Runs</h2>
              <p className="sub">Each run keeps a snapshot of the flow, so editing never changes a run in progress.</p>
            </div>
          </div>
          {runs.length === 0 ? (
            <p className="sub">No runs yet. Press Run to build every output.</p>
          ) : (
            <ul className="runs">
              {runs.map((r) => {
                const states = Object.values(r.nodes);
                const done = states.filter((s) => s.status === 'DONE').length;
                const ms = r.finishedAt ? Date.parse(r.finishedAt) - Date.parse(r.createdAt) : undefined;
                return (
                  <li key={r.runId} className={r.runId === runId ? 'active' : ''}>
                    <span className={`status ${r.status === 'RUNNING' ? 'running' : r.status.toLowerCase()}`}>
                      {r.status === 'RUNNING' ? <span className="dot" /> : r.status === 'DONE' ? <IconCheck size={12} /> : <IconAlert size={12} />}
                      {r.status === 'RUNNING' ? 'Running' : r.status === 'DONE' ? 'Done' : 'Failed'}
                    </span>
                    <div className="progress" aria-label={`${done} of ${states.length} steps done`}>
                      <span style={{ width: `${(done / states.length) * 100}%` }} />
                    </div>
                    <span className="meta-line">
                      {done}/{states.length} steps{ms !== undefined ? ` · ${(ms / 1000).toFixed(1)} s` : ''}
                    </span>
                    <span className="meta-line">
                      {r.scheduleId ? 'scheduled · ' : ''}
                      {timeAgo(r.createdAt)}
                    </span>
                    <button className="secondary" onClick={() => setRunId(r.runId)}>
                      <IconEye size={15} /> View
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

function SchedulePanel({ flowId, flowName, onDone, guard }: { flowId: string; flowName: string; onDone: () => void; guard: (w: () => Promise<void>) => Promise<void> }) {
  const [name, setName] = useState(flowName);
  const { rule, fields } = useRuleForm();
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Schedule this flow</h2>
          <p className="sub">Each due run starts the saved flow; you will find it under Runs and on the Schedules page.</p>
        </div>
      </div>
      <div className="when-grid">
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </label>
        {fields}
      </div>
      <div className="row">
        <button className="primary" onClick={() => guard(async () => (await api.createFlowSchedule(name, flowId, rule()), onDone()))}>
          <IconCalendar size={15} /> Create schedule
        </button>
      </div>
    </section>
  );
}

// --- Run view --------------------------------------------------------------------------------

function RunView({ runId, onClose, onAuthLost, onChanged }: { runId: string; onClose: () => void; onAuthLost: () => void; onChanged: () => void }) {
  const [data, setData] = useState<{ run: FlowRun; downloads: Record<string, string> } | null>(null);
  const [selected, setSelected] = useState<string | undefined>();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const wasRunning = useRef(false);

  const load = useCallback(async () => {
    try {
      const d = await api.getFlowRun(runId);
      setData(d);
      if (wasRunning.current && d.run.status !== 'RUNNING') onChanged();
      wasRunning.current = d.run.status === 'RUNNING';
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError((err as Error).message);
    }
  }, [runId, onAuthLost, onChanged]);
  useEffect(() => {
    load();
  }, [load]);
  const running = data?.run.status === 'RUNNING';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 1200);
    return () => clearInterval(t);
  }, [running, load]);

  const state = selected ? data?.run.nodes[selected] : undefined;
  const node = data?.run.definition.nodes.find((n) => n.id === selected);
  const previewable = state?.status === 'DONE' || (node?.type === 'output' && data?.run.nodes[node.inputs[0] ?? '']?.status === 'DONE');
  useEffect(() => {
    setPreview(null);
    if (!selected || !previewable) return;
    api.previewNode(runId, selected).then(setPreview, () => undefined);
  }, [runId, selected, previewable]);

  if (!data) return <div className="skeleton" />;
  const { run, downloads } = data;
  const outputs = run.definition.nodes.filter((n) => n.type === 'output');
  const elapsed = ((run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.createdAt)) / 1000;

  return (
    <div className="editor-body">
      <section className="card canvas-card">
        <div className="run-bar">
          <button className="ghost" onClick={onClose}>
            <IconChevronLeft size={14} /> Back to editor
          </button>
          <span className={`status ${run.status === 'RUNNING' ? 'running' : run.status.toLowerCase()}`}>
            {run.status === 'RUNNING' ? <span className="dot" /> : run.status === 'DONE' ? <IconCheck size={12} /> : <IconAlert size={12} />}
            {run.status === 'RUNNING' ? 'Running' : run.status === 'DONE' ? 'Done' : 'Failed'}
          </span>
          <span className="meta-line">
            {elapsed.toFixed(1)} s · started {timeAgo(run.createdAt)} · trace {run.traceId}
          </span>
          <span className="spacer" />
          {run.status === 'FAILED' && (
            <button className="secondary" onClick={() => api.retryFlowRun(run.runId).then(load, (e: Error) => setError(e.message))}>
              <IconRetry size={15} /> Retry failed steps
            </button>
          )}
        </div>
        {error && <div className="toast bad">{error}</div>}
        <div className="downloads">
          {outputs.map((o) => (
            <a key={o.id} className={`download${downloads[o.id] ? '' : ' disabled'}`} href={downloads[o.id] ?? undefined} onClick={(e) => !downloads[o.id] && e.preventDefault()}>
              <IconDownload size={15} />
              <span>
                <strong>{o.type === 'output' ? o.config.name : o.id}</strong>
                <small>
                  {o.type === 'output' ? o.config.format.toUpperCase() : ''}
                  {run.nodes[o.id]?.rowCount !== undefined ? ` · ${run.nodes[o.id]!.rowCount!.toLocaleString()} rows` : ` · ${run.nodes[o.id]?.status.toLowerCase()}`}
                </small>
              </span>
            </a>
          ))}
        </div>
        <FlowGraph nodes={run.definition.nodes} selected={selected} onSelect={setSelected} states={run.nodes} />
      </section>
      <aside className="card side">
        {!node || !state ? (
          <div className="empty slim">
            <IconEye size={24} />
            <strong>Inspect a step</strong>
            <span>Click a step to see its status, timing and the first rows it produced.</span>
          </div>
        ) : (
          <div className="inspector">
            <div className={`insp-title ${NODE_META[node.type].tone}`}>
              <span className="node-icon">{(() => { const I = NODE_META[node.type].Icon; return <I size={16} />; })()}</span>
              <div>
                <strong>{node.label || node.id}</strong>
                <small>{NODE_META[node.type].label}</small>
              </div>
            </div>
            <dl className="facts">
              <dt>Status</dt>
              <dd>{state.status.toLowerCase()}</dd>
              <dt>Attempts</dt>
              <dd>{state.attempts}</dd>
              {state.rowCount !== undefined && (
                <>
                  <dt>Rows</dt>
                  <dd>{state.rowCount.toLocaleString()}</dd>
                </>
              )}
              {state.durationMs !== undefined && (
                <>
                  <dt>Time</dt>
                  <dd>{(state.durationMs / 1000).toFixed(2)} s</dd>
                </>
              )}
            </dl>
            {state.error && <div className="toast bad">{state.error}</div>}
            {preview && (
              <div className="preview">
                <div className="group-label">
                  Preview <span>{preview.truncated ? `first ${preview.rows.length} of ${preview.rowCount.toLocaleString()}` : `${preview.rows.length} rows`}</span>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        {preview.columns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rows.map((r, i) => (
                        <tr key={i}>
                          {preview.columns.map((c) => (
                            <td key={c} className={typeof r[c] === 'number' ? 'num' : ''}>
                              {r[c] === null || r[c] === undefined ? <span className="null">–</span> : typeof r[c] === 'number' ? (r[c] as number).toLocaleString() : String(r[c])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
