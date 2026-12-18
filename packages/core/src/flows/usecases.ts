/**
 * Flow use cases: save and validate flows, start runs, and execute one node per queue message.
 *
 * How a run moves through the DAG:
 *
 *   1. start:   every node gets `remaining = number of inputs`. Nodes with no inputs (sources)
 *               start QUEUED and a message is sent for each.
 *   2. node:    a worker claims the node (conditional write), reads its inputs' rows from the
 *               file store, writes its own rows (NDJSON) or file (outputs), and marks it DONE.
 *   3. fan-out: for each child, "input done" is recorded once per parent (conditional write).
 *               When a child's `remaining` reaches 0 a message is sent for it. Siblings whose
 *               inputs are ready run in parallel on different workers.
 *   4. finish:  when no node can make progress any more, the run becomes DONE or FAILED.
 *
 * Every step is safe to repeat. A duplicate message finds the node already claimed or DONE; for a
 * DONE node we re-run step 3, which recovers from a worker that crashed between 2 and 3. Sending a
 * child's message twice is harmless, because only one claim can win.
 */
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ulid } from 'ulid';
import { DATASET_KEY } from '../domain/dataset.js';
import { badRequest, conflict, notFound } from '../errors.js';
import type { Deps } from '../ports.js';
import { parseEmployees } from '../reports/builder.js';
import { createRowWriter } from '../reports/writers.js';
import { newTraceId } from '../usecases/jobs.js';
import { sourceRows, transformRows, type Row } from './engine.js';
import { analyzeFlow, checkFlow, type FlowAnalysis } from './graph.js';
import type { Flow, FlowDefinition, FlowNode, FlowNodeMessage, FlowRun, NodeRun } from './schema.js';

export type FlowOutcome = 'done' | 'skipped';

const TERMINAL = new Set(['DONE', 'FAILED', 'SKIPPED']);

function requireValid(input: unknown): FlowDefinition {
  const { definition, analysis } = checkFlow(input);
  if (!definition || !analysis.ok) throw badRequest('This flow has problems to fix first', analysis.errors);
  return definition;
}

/** For the editor: problems, warnings and the columns each step produces. Never throws. */
export function validateFlow(input: unknown) {
  const { analysis } = checkFlow(input);
  return { valid: analysis.ok, errors: analysis.errors, warnings: analysis.warnings, columns: analysis.columns, order: analysis.order };
}

// --- Flows -----------------------------------------------------------------------------

export async function createFlow(deps: Deps, userId: string, input: unknown): Promise<Flow> {
  const definition = requireValid(input);
  const now = deps.clock.now().toISOString();
  const flow: Flow = { ...definition, flowId: `flw_${ulid()}`, userId, createdAt: now, updatedAt: now };
  await deps.flows.create(flow);
  deps.logger.info({ flowId: flow.flowId, userId, nodes: flow.nodes.length, event: 'flow.created' }, 'flow created');
  return flow;
}

export async function getFlowForUser(deps: Deps, userId: string, flowId: string): Promise<Flow> {
  const flow = await deps.flows.get(flowId);
  if (!flow || flow.userId !== userId) throw notFound('Flow');
  return flow;
}

export async function updateFlow(deps: Deps, userId: string, flowId: string, input: unknown): Promise<Flow> {
  const current = await getFlowForUser(deps, userId, flowId);
  const definition = requireValid(input);
  const flow: Flow = { ...definition, flowId, userId, createdAt: current.createdAt, updatedAt: deps.clock.now().toISOString() };
  await deps.flows.put(flow);
  return flow;
}

export async function deleteFlow(deps: Deps, userId: string, flowId: string) {
  await getFlowForUser(deps, userId, flowId);
  await deps.flows.delete(flowId);
}

const definitionOf = (flow: Flow): FlowDefinition => ({ name: flow.name, ...(flow.description ? { description: flow.description } : {}), nodes: flow.nodes });

// --- Runs ------------------------------------------------------------------------------

const fileKeyFor = (run: Pick<FlowRun, 'userId' | 'runId'>, node: FlowNode) =>
  `reports/flows/${run.userId}/${run.runId}/${node.id}.${node.type === 'output' ? node.config.format : 'ndjson'}`;

const message = (run: FlowRun, nodeId: string): FlowNodeMessage => ({ kind: 'flowNode', runId: run.runId, nodeId, traceId: run.traceId });

export async function startFlowRun(deps: Deps, userId: string, flowId: string, opts: { scheduleId?: string; traceId?: string } = {}): Promise<FlowRun> {
  const flow = await getFlowForUser(deps, userId, flowId);
  const definition = requireValid(definitionOf(flow)); // re-check: the rules may have changed since it was saved
  const runId = `run_${ulid()}`;
  const nodes: Record<string, NodeRun> = {};
  for (const n of definition.nodes) nodes[n.id] = { status: n.inputs.length === 0 ? 'QUEUED' : 'PENDING', remaining: n.inputs.length, got: {}, attempts: 0 };
  const run: FlowRun = {
    runId,
    flowId,
    userId,
    flowName: flow.name,
    definition,
    status: 'RUNNING',
    nodes,
    createdAt: deps.clock.now().toISOString(),
    traceId: opts.traceId ?? newTraceId(),
    ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
  };
  await deps.flowRuns.create(run);
  const roots = definition.nodes.filter((n) => n.inputs.length === 0);
  for (const n of roots) await deps.jobQueue.send(message(run, n.id));
  deps.logger.info({ runId, flowId, userId, traceId: run.traceId, nodes: definition.nodes.length, roots: roots.length, event: 'flow.run.started' }, 'flow run started');
  return run;
}

export async function getFlowRunForUser(deps: Deps, userId: string, runId: string) {
  const run = await deps.flowRuns.get(runId);
  if (!run || run.userId !== userId) throw notFound('Run');
  // Fresh signed links for finished outputs, as for reports: they expire after a few minutes.
  const downloads: Record<string, string> = {};
  for (const node of run.definition.nodes) {
    const state = run.nodes[node.id];
    if (node.type !== 'output' || state?.status !== 'DONE' || !state.fileKey) continue;
    const name = `${node.config.name.replace(/[^\w.-]+/g, '_')}.${node.config.format}`;
    downloads[node.id] = await deps.files.signedDownloadUrl(state.fileKey, deps.config.downloadUrlTtlSeconds, name);
  }
  return { run, downloads };
}

export async function listFlowRuns(deps: Deps, userId: string, flowId: string, limit = 20) {
  await getFlowForUser(deps, userId, flowId);
  return deps.flowRuns.listByFlow(flowId, limit);
}

/**
 * Retry a failed run: re-run only the nodes that failed or were skipped. Finished nodes keep
 * their rows, so a failure late in a long flow does not repeat the early, expensive steps.
 */
export async function retryFlowRun(deps: Deps, userId: string, runId: string): Promise<FlowRun> {
  const run = await deps.flowRuns.get(runId);
  if (!run || run.userId !== userId) throw notFound('Run');
  if (run.status !== 'FAILED') throw conflict('Only failed runs can be retried');
  const nodes: Record<string, NodeRun> = {};
  for (const n of run.definition.nodes) {
    const state = run.nodes[n.id]!;
    if (state.status === 'DONE') {
      nodes[n.id] = state;
      continue;
    }
    const done = n.inputs.filter((p) => run.nodes[p]?.status === 'DONE');
    const remaining = n.inputs.length - done.length;
    nodes[n.id] = { status: remaining === 0 ? 'QUEUED' : 'PENDING', remaining, got: Object.fromEntries(done.map((p) => [p, true])), attempts: 0 };
  }
  const { finishedAt: _drop, ...rest } = run;
  const next: FlowRun = { ...rest, status: 'RUNNING', nodes };
  if (!(await deps.flowRuns.replace(next, 'FAILED'))) throw conflict('The run changed; reload and try again');
  for (const [id, state] of Object.entries(nodes)) if (state.status === 'QUEUED') await deps.jobQueue.send(message(next, id));
  deps.logger.info({ runId, traceId: run.traceId, event: 'flow.run.retried' }, 'flow run retried');
  return next;
}

async function* readRows(deps: Deps, key: string): AsyncGenerator<Row> {
  for await (const line of deps.files.readLines(key)) {
    if (line.trim() !== '') yield JSON.parse(line) as Row;
  }
}

/** The first rows a node produced, for the run view. Outputs show the rows they wrote. */
export async function previewFlowNode(deps: Deps, userId: string, runId: string, nodeId: string, limit = 50) {
  const run = await deps.flowRuns.get(runId);
  if (!run || run.userId !== userId) throw notFound('Run');
  const node = run.definition.nodes.find((n) => n.id === nodeId);
  if (!node) throw notFound('Step');
  const rowsFrom = node.type === 'output' ? node.inputs[0]! : node.id;
  const state = run.nodes[rowsFrom];
  if (state?.status !== 'DONE' || !state.fileKey) throw conflict('This step has not finished yet');
  const rows: Row[] = [];
  let more = false;
  for await (const r of readRows(deps, state.fileKey)) {
    if (rows.length === limit) {
      more = true;
      break;
    }
    rows.push(r);
  }
  return { columns: state.columns ?? [], rows, rowCount: state.rowCount ?? rows.length, truncated: more };
}

// --- Worker side -----------------------------------------------------------------------

/** Build one node: read its inputs, write its rows or its file. Returns what to record. */
async function executeNode(deps: Deps, run: FlowRun, node: FlowNode, analysis: FlowAnalysis, today: string) {
  const ownColumns = analysis.columns[node.id] ?? [];
  const names = ownColumns.map((c) => c.name);
  let rows: AsyncIterable<Row>;
  if (node.type === 'source') {
    rows = sourceRows(parseEmployees(deps.files.readLines(DATASET_KEY)), node.config.filters, { today });
  } else {
    const inputs = node.inputs.map((p) => {
      const key = run.nodes[p]?.fileKey;
      if (!key) throw new Error(`Input "${p}" has no rows yet`);
      return readRows(deps, key);
    });
    rows = transformRows(node, inputs, node.inputs.map((p) => analysis.columns[p] ?? []), ownColumns);
  }

  const fileKey = fileKeyFor(run, node);
  let rowCount = 0;
  if (node.type === 'output') {
    // Same streaming path as report jobs: rows -> CSV/Excel writer -> file store, all at once.
    const writer = createRowWriter(node.config.format, names, node.config.name);
    const body = new PassThrough();
    const upload = deps.files.putStream(fileKey, body, writer.contentType);
    const piping = pipeline(writer.stream, body);
    const build = (async () => {
      try {
        for await (const r of rows) {
          await writer.write(names.map((c) => r[c] ?? null));
          rowCount++;
        }
        await writer.end();
      } catch (error) {
        writer.abort(error as Error);
        throw error;
      }
    })();
    await Promise.all([build, piping, upload]);
  } else {
    const lines = async function* () {
      for await (const r of rows) {
        rowCount++;
        yield `${JSON.stringify(r)}\n`;
      }
    };
    await deps.files.putStream(fileKey, Readable.from(lines()), 'application/x-ndjson');
  }
  return { fileKey, rowCount, columns: names };
}

/** Tell each child this node is done; queue the children that have all their inputs now. */
async function propagate(deps: Deps, run: FlowRun, nodeId: string, analysis: FlowAnalysis) {
  for (const child of analysis.children[nodeId] ?? []) {
    const state = await deps.flowRuns.markInputDone(run.runId, child, nodeId);
    if (state && state.remaining <= 0 && (state.status === 'PENDING' || state.status === 'QUEUED')) await deps.jobQueue.send(message(run, child));
  }
}

async function skipDescendants(deps: Deps, run: FlowRun, nodeId: string, analysis: FlowAnalysis) {
  const seen = new Set<string>();
  const stack = [...(analysis.children[nodeId] ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    await deps.flowRuns.skipNode(run.runId, id, `Skipped because "${nodeId}" failed`);
    stack.push(...(analysis.children[id] ?? []));
  }
}

/** Close the run once every node is DONE, FAILED or SKIPPED. Only one caller wins. */
async function maybeFinish(deps: Deps, runId: string) {
  const run = await deps.flowRuns.get(runId);
  if (!run || run.status !== 'RUNNING') return;
  const states = Object.values(run.nodes);
  if (!states.every((s) => TERMINAL.has(s.status))) return;
  const status = states.every((s) => s.status === 'DONE') ? 'DONE' : 'FAILED';
  if (await deps.flowRuns.finish(runId, status, deps.clock.now().toISOString())) {
    deps.logger.info({ runId, flowId: run.flowId, traceId: run.traceId, status, event: 'flow.run.finished' }, 'flow run finished');
  }
}

/**
 * Process one node of a run. Called by the worker for flow messages on the jobs queue.
 * Throws to ask the queue for a retry; after the last attempt the node is FAILED, everything
 * downstream is SKIPPED, and the message goes to the dead-letter queue.
 */
export async function processFlowNode(deps: Deps, msg: FlowNodeMessage, receiveCount: number): Promise<FlowOutcome> {
  const log = deps.logger.child({ runId: msg.runId, nodeId: msg.nodeId, traceId: msg.traceId, receiveCount });
  const now = deps.clock.now();
  const run = await deps.flowRuns.claimNode(msg.runId, msg.nodeId, now, new Date(now.getTime() + deps.config.leaseSeconds * 1000));
  if (!run) {
    // Duplicate or late delivery. If the node is DONE, make sure its children were told.
    const current = await deps.flowRuns.get(msg.runId);
    if (current?.nodes[msg.nodeId]?.status === 'DONE') {
      await propagate(deps, current, msg.nodeId, analyzeFlow(current.definition));
      await maybeFinish(deps, msg.runId);
    }
    log.info({ event: 'flow.node.skipped' }, 'node already claimed or finished; skipping duplicate message');
    return 'skipped';
  }

  const analysis = analyzeFlow(run.definition);
  const node = run.definition.nodes.find((n) => n.id === msg.nodeId);
  if (!node) throw new Error(`Node ${msg.nodeId} is not in run ${msg.runId}`);
  log.info({ event: 'flow.node.started', type: node.type }, 'node started');
  const started = Date.now();
  try {
    const result = await executeNode(deps, run, node, analysis, now.toISOString().slice(0, 10));
    const durationMs = Date.now() - started;
    await deps.flowRuns.completeNode(run.runId, node.id, { ...result, durationMs, finishedAt: deps.clock.now().toISOString() });
    log.info({ event: 'flow.node.done', type: node.type, rowCount: result.rowCount, durationMs }, 'node done');
    await propagate(deps, run, node.id, analysis);
    await maybeFinish(deps, run.runId);
    return 'done';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (receiveCount >= deps.config.maxAttempts) {
      await deps.flowRuns.failNode(run.runId, node.id, reason, deps.clock.now().toISOString());
      await skipDescendants(deps, run, node.id, analysis);
      await maybeFinish(deps, run.runId);
      log.error({ err: error, event: 'flow.node.failed' }, 'node failed for good');
    } else {
      await deps.flowRuns.releaseNode(run.runId, node.id, reason);
      log.warn({ err: error, event: 'flow.node.retry' }, 'node failed; the queue will retry it');
    }
    throw error;
  }
}
