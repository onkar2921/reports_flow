/**
 * One-shot setup for Docker Compose: create the DynamoDB tables in DynamoDB Local and generate the
 * synthetic dataset into the shared files volume. Safe to run on every `docker compose up`.
 * (On AWS, the CDK stack creates the tables and `npm run seed` uploads the dataset to S3.)
 */
import { Readable } from 'node:stream';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DATASET_KEY, awsDeps, createLogger, ensureTables, generateEmployees } from '@reportflow/core';

const logger = createLogger('bootstrap');

async function main() {
  const names = {
    users: process.env.USERS_TABLE!,
    jobs: process.env.JOBS_TABLE!,
    schedules: process.env.SCHEDULES_TABLE!,
    flows: process.env.FLOWS_TABLE!,
    flowRuns: process.env.FLOW_RUNS_TABLE!,
  };
  // The emulators may still be starting: retry for up to a minute.
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureTables(new DynamoDBClient({}), names);
      break;
    } catch (error) {
      if (attempt >= 30) throw error;
      logger.info({ attempt, event: 'bootstrap.waiting' }, 'DynamoDB not ready yet; retrying');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  logger.info({ event: 'bootstrap.tables', ...names }, 'tables ready');

  const deps = awsDeps(logger);
  if (await deps.files.exists(DATASET_KEY)) {
    logger.info({ event: 'bootstrap.dataset_exists' }, 'dataset already present');
    return;
  }
  const count = Number(process.env.EMPLOYEES ?? 100_000);
  const lines = function* () {
    for (const e of generateEmployees(count)) yield `${JSON.stringify(e)}\n`;
  };
  await deps.files.putStream(DATASET_KEY, Readable.from(lines()), 'application/x-ndjson');
  logger.info({ event: 'bootstrap.dataset', count }, 'dataset generated');
}

main().catch((error) => {
  logger.fatal({ err: error, event: 'bootstrap.failed' }, 'bootstrap failed');
  process.exit(1);
});
