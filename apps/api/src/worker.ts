/**
 * Background roles as long-running processes, for containers.
 *
 *   ROLE=worker     builds reports and flow steps from the jobs queue (Lambda: Worker)
 *   ROLE=insights   writes AI summaries from the insights queue (Lambda: Insights)
 *   ROLE=scheduler  queues due scheduled reports every minute   (Lambda: Scheduler)
 *
 * Same use cases as the Lambdas, different runtime. Scale workers with
 * `docker compose up --scale worker=3`: SQS hands each message to one worker, and the
 * conditional claim in DynamoDB keeps a duplicate delivery from running a report twice.
 * Several schedulers are safe too, for the same reason (conditional nextRunAt update).
 */
import { SQSClient } from '@aws-sdk/client-sqs';
import { awsDeps, createLogger, generateInsights, loadSecretsFromSsm, processMessage, runSchedulerTick, type JobMessage } from '@reportflow/core';
import { SqsRunner } from './sqsRunner.js';

const role = process.env.ROLE ?? 'worker';
const logger = createLogger(role);

async function main() {
  await loadSecretsFromSsm();
  const deps = awsDeps(logger);

  if (role === 'scheduler') {
    const everyMs = Number(process.env.SCHEDULER_INTERVAL_SECONDS ?? 60) * 1000;
    const tick = () => runSchedulerTick(deps).catch((err) => logger.error({ err, event: 'scheduler.error' }, 'tick failed'));
    await tick();
    const timer = setInterval(tick, everyMs);
    process.on('SIGTERM', () => {
      clearInterval(timer);
      logger.info({ event: 'scheduler.stopped' }, 'stopped cleanly');
    });
    return;
  }

  const queueUrl = role === 'insights' ? process.env.INSIGHTS_QUEUE_URL : process.env.JOB_QUEUE_URL;
  if (!queueUrl) throw new Error(`Missing queue URL for role ${role}`);
  const runner = new SqsRunner({
    sqs: new SQSClient({}),
    queueUrl,
    logger,
    batchSize: role === 'insights' ? 5 : 1,
    handle: role === 'insights' ? (m) => generateInsights(deps, m as JobMessage) : (m, n) => processMessage(deps, m, n),
  });
  process.on('SIGTERM', () => {
    logger.info({ event: 'runner.stopping' }, 'SIGTERM: finishing the current message, then exiting');
    runner.stop().then(() => process.exit(0));
  });
  await runner.start();
}

main().catch((error) => {
  logger.fatal({ err: error, event: 'worker.crashed' }, 'could not start');
  process.exit(1);
});
