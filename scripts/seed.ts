/**
 * Upload the synthetic employee dataset to S3 (production) or to .local-data (local).
 *
 *   npm run seed -- --bucket <FilesBucketName> [--count 100000]
 *   npm run seed -- --local [--count 100000]
 *
 * Uses your normal AWS credentials (aws configure / AWS_PROFILE).
 */
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { DATASET_KEY, LocalFileStore, S3FileStore, generateEmployees } from '@reportflow/core';

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const count = Number(arg('count') ?? 100_000);
const bucket = arg('bucket');
const store = bucket ? new S3FileStore(new S3Client({}), bucket) : new LocalFileStore('.local-data', 'http://localhost:3000', 'unused');

const lines = function* () {
  for (const e of generateEmployees(count)) yield `${JSON.stringify(e)}\n`;
};

const started = Date.now();
await store.putStream(DATASET_KEY, Readable.from(lines()), 'application/x-ndjson');
console.log(`Wrote ${count.toLocaleString()} employees to ${bucket ? `s3://${bucket}/${DATASET_KEY}` : `.local-data/${DATASET_KEY}`} in ${Date.now() - started} ms`);
