/**
 * The Express app. It validates, records and queues; it never builds a report itself.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  AppError,
  FLOW_TEMPLATES,
  REPORT_CATALOG,
  createFlow,
  deleteFlow,
  getFlowForUser,
  getFlowRunForUser,
  listFlowRuns,
  previewFlowNode,
  retryFlowRun,
  startFlowRun,
  updateFlow,
  validateFlow,
  createReportJob,
  createSchedule,
  deleteSchedule,
  describeRule,
  getJobForUser,
  naturalLanguageSchema,
  badRequest,
  parseNaturalLanguage,
  retryJob,
  updateSchedule,
  type Deps,
  type LocalFileStore,
} from '@reportflow/core';
import { authService, type AuthedRequest } from './auth.js';
import { rateLimit } from './rateLimit.js';

export interface AppOptions {
  jwtSecret: string;
  /** Built dashboard to serve (apps/web/dist). */
  webDir?: string;
  /** Local mode only: serves the signed "presigned" download links. */
  localFiles?: LocalFileStore;
  /** AI requests allowed per user per minute. */
  aiPerMinute?: number;
}

export function createApp(deps: Deps, options: AppOptions) {
  const app = express();
  const auth = authService(deps, options.jwtSecret);
  const requireUser = auth.requireUser.bind(auth);
  const user = (req: AuthedRequest) => req.userId as string;

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '128kb' })); // flows can hold up to 40 steps

  // Request id + one structured log line per request. The id becomes the job's traceId.
  app.use((req: Request & { id?: string }, res, next) => {
    req.id = (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) || randomUUID();
    res.setHeader('x-request-id', req.id);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      if (req.path === '/api/health') return;
      deps.logger.info(
        { event: 'http.request', requestId: req.id, method: req.method, path: req.route?.path ?? req.path, status: res.statusCode, durationMs: Number(process.hrtime.bigint() - started) / 1e6 },
        'request',
      );
    });
    next();
  });

  // --- Health -------------------------------------------------------------------------
  app.get('/api/health', async (_req, res) => {
    try {
      await deps.jobs.get('health-check');
      res.json({ ok: true, ai: Boolean(deps.llm) });
    } catch (error) {
      deps.logger.error({ err: error, event: 'health.failed' }, 'health check failed');
      res.status(503).json({ ok: false });
    }
  });

  // --- Auth ---------------------------------------------------------------------------
  app.post('/api/auth/signup', async (req, res) => res.status(201).json(await auth.signup(req.body)));
  app.post('/api/auth/login', async (req, res) => res.json(await auth.login(req.body)));

  // --- Reports ------------------------------------------------------------------------
  app.get('/api/report-types', requireUser, (_req, res) => res.json({ reportTypes: REPORT_CATALOG, ai: Boolean(deps.llm) }));

  app.post('/api/reports', requireUser, async (req: AuthedRequest & { id?: string }, res) => {
    const job = await createReportJob(deps, user(req), req.body, { traceId: req.id });
    res.status(202).json({ jobId: job.jobId, status: job.status });
  });

  app.get('/api/reports', requireUser, async (req: AuthedRequest, res) => {
    const limit = Math.min(Number(req.query.limit ?? 20) || 20, 50);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    res.json(await deps.jobs.listByUser(user(req), limit, cursor));
  });

  app.get('/api/reports/:id', requireUser, async (req: AuthedRequest, res) => {
    res.json(await getJobForUser(deps, user(req), String(req.params.id)));
  });

  app.post('/api/reports/:id/retry', requireUser, async (req: AuthedRequest, res) => {
    await retryJob(deps, user(req), String(req.params.id));
    res.status(202).json({ ok: true });
  });

  // --- AI -----------------------------------------------------------------------------
  app.post('/api/ai/parse', requireUser, rateLimit(options.aiPerMinute ?? 10, 60_000), async (req: AuthedRequest, res) => {
    const parsed = naturalLanguageSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Send { "text": "...", "timezone": "Asia/Kolkata" }', parsed.error.issues);
    const draft = await parseNaturalLanguage(deps, parsed.data.text, parsed.data.timezone ?? 'Asia/Kolkata');
    res.json({ draft, ruleText: draft.schedule ? describeRule(draft.schedule.rule) : undefined });
  });

  // --- Flows (DAG pipelines) ------------------------------------------------------------
  app.get('/api/flow-templates', requireUser, (_req, res) => res.json({ items: FLOW_TEMPLATES }));
  app.post('/api/flows/validate', requireUser, (req, res) => res.json(validateFlow(req.body)));
  app.get('/api/flows', requireUser, async (req: AuthedRequest, res) => res.json({ items: await deps.flows.listByUser(user(req)) }));
  app.post('/api/flows', requireUser, async (req: AuthedRequest, res) => res.status(201).json(await createFlow(deps, user(req), req.body)));
  app.get('/api/flows/:id', requireUser, async (req: AuthedRequest, res) => res.json(await getFlowForUser(deps, user(req), String(req.params.id))));
  app.put('/api/flows/:id', requireUser, async (req: AuthedRequest, res) => res.json(await updateFlow(deps, user(req), String(req.params.id), req.body)));
  app.delete('/api/flows/:id', requireUser, async (req: AuthedRequest, res) => {
    await deleteFlow(deps, user(req), String(req.params.id));
    res.status(204).end();
  });

  app.post('/api/flows/:id/runs', requireUser, async (req: AuthedRequest & { id?: string }, res) => {
    const run = await startFlowRun(deps, user(req), String(req.params.id), { traceId: req.id });
    res.status(202).json({ runId: run.runId, status: run.status });
  });
  app.get('/api/flows/:id/runs', requireUser, async (req: AuthedRequest, res) => res.json({ items: await listFlowRuns(deps, user(req), String(req.params.id)) }));
  app.get('/api/flow-runs/:runId', requireUser, async (req: AuthedRequest, res) => res.json(await getFlowRunForUser(deps, user(req), String(req.params.runId))));
  app.post('/api/flow-runs/:runId/retry', requireUser, async (req: AuthedRequest, res) => {
    const run = await retryFlowRun(deps, user(req), String(req.params.runId));
    res.status(202).json({ runId: run.runId, status: run.status });
  });
  app.get('/api/flow-runs/:runId/nodes/:nodeId/preview', requireUser, async (req: AuthedRequest, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);
    res.json(await previewFlowNode(deps, user(req), String(req.params.runId), String(req.params.nodeId), limit));
  });

  // --- Schedules ----------------------------------------------------------------------
  app.post('/api/schedules', requireUser, async (req: AuthedRequest, res) => {
    const s = await createSchedule(deps, user(req), req.body);
    res.status(201).json({ ...s, ruleText: describeRule(s.rule) });
  });

  app.get('/api/schedules', requireUser, async (req: AuthedRequest, res) => {
    const list = await deps.schedules.listByUser(user(req));
    res.json({ items: list.map((s) => ({ ...s, ruleText: describeRule(s.rule) })) });
  });

  app.patch('/api/schedules/:id', requireUser, async (req: AuthedRequest, res) => {
    const s = await updateSchedule(deps, user(req), String(req.params.id), req.body);
    res.json({ ...s, ruleText: describeRule(s.rule) });
  });

  app.delete('/api/schedules/:id', requireUser, async (req: AuthedRequest, res) => {
    await deleteSchedule(deps, user(req), String(req.params.id));
    res.status(204).end();
  });

  // --- Local mode: serve "presigned" downloads ---------------------------------------
  if (options.localFiles) {
    const files = options.localFiles;
    app.get('/local-files/:token', (req, res) => {
      const file = files.verify(String(req.params.token));
      if (!file) return res.status(403).json({ error: { code: 'link_expired', message: 'This download link has expired. Open the report again for a new one.' } });
      // dotfiles: 'allow' because the local data folder is .local-data; the path itself comes from a verified token.
      res.download(file.path, file.name, { dotfiles: 'allow' });
    });
  }

  app.use('/api', (_req, _res, next) => next(new AppError(404, 'not_found', 'No such API route')));

  // --- Dashboard ----------------------------------------------------------------------
  if (options.webDir && existsSync(options.webDir)) {
    const webDir = options.webDir;
    app.use(express.static(webDir, { index: false, maxAge: '1h' }));
    app.get('/{*path}', (_req, res) => res.sendFile(join(webDir, 'index.html')));
  }

  // --- Errors -------------------------------------------------------------------------
  app.use((error: unknown, req: Request & { id?: string }, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      return res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details } });
    }
    if ((error as { type?: string }).type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'bad_json', message: 'Request body is not valid JSON' } });
    }
    deps.logger.error({ err: error, requestId: req.id, event: 'http.error' }, 'unhandled error');
    res.status(500).json({ error: { code: 'internal', message: 'Something went wrong. Try again.', requestId: req.id } });
  });

  return app;
}
