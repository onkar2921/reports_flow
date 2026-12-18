/** Insights Lambda: triggered by the insights queue after a report is done; asks the AI model for a short summary. */
import { createLogger, generateInsights, type JobMessage } from '@reportflow/core';
import { lazyDeps } from './deps.js';
import { sqsHandler } from './sqs.js';

const logger = createLogger('insights');
const deps = lazyDeps(logger);

export const handler = sqsHandler(logger, async (message) => generateInsights(await deps(), message as JobMessage));
