/** Worker Lambda: triggered by the jobs queue; builds one report, or one flow step, per message. */
import { createLogger, processMessage } from '@reportflow/core';
import { lazyDeps } from './deps.js';
import { sqsHandler } from './sqs.js';

const logger = createLogger('worker');
const deps = lazyDeps(logger);

export const handler = sqsHandler(logger, async (message, receiveCount) => processMessage(await deps(), message, receiveCount));
