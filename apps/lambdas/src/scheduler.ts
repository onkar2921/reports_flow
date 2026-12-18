/** Scheduler Lambda: triggered by an EventBridge rule every 15 minutes; queues due scheduled reports. */
import type { ScheduledEvent } from 'aws-lambda';
import { createLogger, runSchedulerTick } from '@reportflow/core';
import { lazyDeps } from './deps.js';

const logger = createLogger('scheduler');
const deps = lazyDeps(logger);

export const handler = async (_event: ScheduledEvent) => runSchedulerTick(await deps());
