/**
 * One worker, two kinds of message on the jobs queue: report jobs and flow nodes.
 * Both get the same claims, leases, retries and dead-letter queue.
 */
import type { JobMessage } from '../domain/types.js';
import type { FlowNodeMessage } from '../flows/schema.js';
import { processFlowNode } from '../flows/usecases.js';
import type { Deps, QueueMessage } from '../ports.js';
import { processJob } from './jobs.js';

export const isFlowMessage = (m: QueueMessage): m is FlowNodeMessage => (m as FlowNodeMessage).kind === 'flowNode';

export function processMessage(deps: Deps, message: QueueMessage, receiveCount: number) {
  return isFlowMessage(message) ? processFlowNode(deps, message, receiveCount) : processJob(deps, message as JobMessage, receiveCount);
}
