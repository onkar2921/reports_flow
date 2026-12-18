/**
 * Entry point.
 *
 *   MODE=local (default)  everything in one process: in-memory tables and queues, files on disk,
 *                         plus background loops that play the parts of the worker Lambda,
 *                         the insights Lambda and the EventBridge scheduler. No AWS needed.
 *   MODE=aws              DynamoDB, SQS and S3. The Lambdas do the background work.
 */
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  DATASET_KEY,
  LocalFileStore,
  awsDeps,
  createLogger,
  generateEmployees,
  generateInsights,
  type JobMessage,
  llmFromEnv,
  loadSecretsFromSsm,
  localDeps,
  processMessage,
  runSchedulerTick,
} from '@reportflow/core';
import { createApp } from './app.js';

const here = dirname(fileURLToPath(import.meta.url));
const logger = createLogger('api');
const port = Number(process.env.PORT ?? 3000);
const mode = process.env.MODE ?? 'local';
const webDir = process.env.WEB_DIR ?? resolve(here, '../../web/dist');

async function jwtSecret(): Promise<string> {
  if (mode === 'aws') await loadSecretsFromSsm();
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (mode === 'local') return 'local-dev-secret-change-me';
  throw new Error('Set JWT_SECRET or JWT_SECRET_PARAM');
}

async function main() {
  const secret = await jwtSecret();

  if (mode === 'aws') {
    const deps = awsDeps(logger);
    // In Docker Compose the files live on a shared volume instead of S3; the API serves their signed links.
    const localFiles = deps.files instanceof LocalFileStore ? deps.files : undefined;
    const app = createApp(deps, { jwtSecret: secret, webDir, ...(localFiles ? { localFiles } : {}) });
    const server = app.listen(port, () => logger.info({ port, mode, ai: Boolean(deps.llm), event: 'api.started' }, 'API listening'));
    process.on('SIGTERM', () => server.close());
    return;
  }

  const llm = llmFromEnv();
  const deps = localDeps(logger, {
    dataDir: process.env.DATA_DIR ?? resolve(process.cwd(), '.local-data'),
    publicBaseUrl: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
    secret,
    ...(llm ? { llm } : {}),
  });

  if (!(await deps.files.exists(DATASET_KEY))) {
    const count = Number(process.env.EMPLOYEES ?? 100_000);
    logger.info({ count, event: 'seed.start' }, 'generating the synthetic employee dataset');
    const lines = function* () {
      for (const e of generateEmployees(count)) yield `${JSON.stringify(e)}\n`;
    };
    await deps.files.putStream(DATASET_KEY, Readable.from(lines()), 'application/x-ndjson');
    logger.info({ count, event: 'seed.done' }, 'dataset ready');
  }

  // Stand-ins for the Lambdas and EventBridge, so the whole flow runs on one machine.
  deps.jobQueue.start((message, receiveCount) => processMessage(deps, message, receiveCount));
  deps.insightsQueue.start((message) => generateInsights(deps, message as JobMessage));
  const tick = setInterval(() => runSchedulerTick(deps).catch((err) => logger.error({ err, event: 'scheduler.error' }, 'scheduler tick failed')), 60_000);
  tick.unref();

  const app = createApp(deps, { jwtSecret: secret, webDir, localFiles: deps.files });
  const server = app.listen(port, () => logger.info({ port, mode, ai: Boolean(llm), event: 'api.started' }, `ReportFlow running at http://localhost:${port}`));
  process.on('SIGTERM', () => server.close());
}

main().catch((error) => {
  logger.fatal({ err: error, event: 'api.crashed' }, 'could not start');
  process.exit(1);
});
