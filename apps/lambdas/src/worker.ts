/** Report worker Lambda: triggered by the jobs queue, builds one report per message. */
import { createLogger, processJob } from '@reportflow/core';
import { lazyDeps } from './deps.js';
import { sqsHandler } from './sqs.js';

const logger = createLogger('worker');
const deps = lazyDeps(logger);

export const handler = sqsHandler(logger, async (message, receiveCount) => processJob(await deps(), message, receiveCount));
