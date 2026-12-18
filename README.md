# ReportFlow

**Serverless report generation platform.** Request a large HR report (100,000 rows) and get a CSV or Excel file without the page ever waiting: an Express API on EC2 queues the job to SQS, Lambda workers build and stream the file to S3, and you download it through an expiring presigned link. Reports can run on recurring schedules, be requested in plain English through an LLM, and come with AI-written summaries. Every step logs structured JSON that ELK (Elasticsearch, Logstash, Kibana) can trace end to end.

![CI](https://github.com/onkar2921/reportflow/actions/workflows/ci.yml/badge.svg)

## Architecture

```mermaid
flowchart LR
  UI[React dashboard] -->|HTTPS + JWT| API[Express API on EC2<br/>Docker]
  API -->|job record| DDB[(DynamoDB<br/>jobs, schedules, users)]
  API -->|jobId| Q[[SQS jobs queue]]
  Q -->|1 message| W[Worker Lambda<br/>CSV / Excel]
  Q -.->|after 5 failures| DLQ[[Dead-letter queue]] -.-> ALARM[CloudWatch alarm]
  W -->|streamed multipart upload| S3[(S3 private bucket)]
  W -->|status, stats| DDB
  W -->|jobId| IQ[[SQS insights queue]] --> I[Insights Lambda<br/>LLM summary]
  I --> DDB
  EB[EventBridge<br/>every 15 min] --> SCH[Scheduler Lambda] -->|due runs| Q
  SCH --> DDB
  UI -->|presigned URL, 15 min| S3
```

The API never builds a report. It validates the request, saves a job, sends a tiny `{ jobId, traceId }` message and answers `202 Accepted` in milliseconds.

## Features

- **Asynchronous pipeline:** API → SQS → Lambda → S3, with the dashboard polling job status.
- **Streaming:** rows stream from the dataset, through the CSV/Excel writer, into an S3 multipart upload. Memory stays flat no matter how big the report is.
- **Fault tolerance:** conditional "claim" writes with a lease, idempotent retries, partial batch failures, a dead-letter queue and an alarm.
- **Recurring schedules:** every N weeks, monthly on a day, or the nth weekday of the month, computed in the user's timezone. Overlapping scheduler runs can never queue the same run twice.
- **AI:** plain-English requests through LLM function calling, validated by the same zod schemas as the API, and confirmed by the user before anything runs. Report summaries use only aggregated numbers, never employee rows.
- **Observability:** JSON logs with `jobId` and `traceId` on every line, viewable in Kibana locally or CloudWatch Logs Insights on AWS.
- **Security:** bcrypt + JWT, ownership checks on every read, a private bucket, least-privilege IAM per component, secrets in SSM Parameter Store, no SSH port (Session Manager instead).
- **Infrastructure as code:** the whole AWS stack in one AWS CDK file, with CI on GitHub Actions.

## Tech stack

| Area | Tools |
| --- | --- |
| Backend | Node.js 22, TypeScript, Express 5, zod |
| AWS | EC2, SQS, Lambda, S3, DynamoDB, EventBridge, CloudWatch, SSM Parameter Store, CDK |
| Files | csv-stringify, ExcelJS streaming writer |
| AI | Anthropic Claude API with tool use (function calling) |
| Frontend | React 19, Vite |
| Logging | pino, ELK (Elasticsearch, Logstash, Kibana) |
| Testing | Vitest, Supertest, k6 |
| DevOps | Docker, GitHub Actions, GitHub Container Registry |

## Run it locally (no AWS needed)

```bash
npm install
npm run dev          # API + background worker + scheduler on http://localhost:3000
npm run dev:web      # dashboard with hot reload on http://localhost:5173
```

The first start generates a deterministic synthetic dataset of 100,000 employees (no real people). In local mode the queues and tables are in memory and the files are on disk, but the code paths are the same ones that run on AWS: only the adapters differ.

To turn on the AI features, put `ANTHROPIC_API_KEY=...` in your environment before `npm run dev`.

### With ELK

```bash
docker compose -f ops/elk/docker-compose.yml up --build
./ops/elk/setup-kibana.sh
```

Then open Kibana at http://localhost:5601 → Discover → "ReportFlow logs". Search `app.traceId : "<id>"` to follow one report from the API request to the worker and the insights step.

## Deploy to AWS

See [docs/deploy.md](docs/deploy.md). In short: create two SSM parameters, push to `main` so CI publishes the image, then `npx cdk deploy`.

## Tests

```bash
npm test             # 36 unit and integration tests
npm run typecheck
```

The tests cover the parts that are easy to get wrong: daylight-saving and month-end schedule math, duplicate SQS deliveries, a crashed worker's lease being taken over, retries ending in the dead-letter queue, two scheduler runs racing, ownership checks, expired download links, and AI output that invents a department being rejected.

## Results

Measured locally on a 2-vCPU machine, with one in-process worker:

| Measurement | Result |
| --- | --- |
| 100,000-row Excel report | 2.8 s median, 3.2 s p95 (40 runs) |
| 100,000-row CSV report | about 0.5 s (single run) |
| 40-report burst, one worker | 21 jobs/min, 0 failures |

AWS numbers (Lambda concurrency, p95 API latency under k6) go in [docs/results.md](docs/results.md) after deployment.

## Project layout

```
packages/core/     Domain logic, ports and adapters (memory, AWS, Anthropic) + tests
apps/api/          Express API; local mode runs the worker and scheduler in-process
apps/lambdas/      Worker, insights and scheduler Lambda handlers
apps/web/          React dashboard
infra/             AWS CDK stack
ops/elk/           Docker Compose for Elasticsearch, Logstash, Kibana
load-tests/        k6 API test and burst throughput script
docs/              How it works, deploy guide, results
```

## Design decisions

- **DynamoDB, not PostgreSQL:** a Lambda reading a database on EC2/RDS would need a VPC, and a VPC Lambda needs a NAT gateway to reach SQS and S3, which costs money every hour. DynamoDB needs no VPC.
- **Ports and adapters:** the business logic never imports an AWS SDK, so the whole system runs and is tested locally with in-memory adapters.
- **One scheduler tick, not one AWS schedule per user schedule:** the recurrence rules live in tested code, not scattered across cloud resources.
- **Batch size 1 for the worker:** one report per invocation, so one slow report never delays others in the same batch.

More in [docs/how-it-works.md](docs/how-it-works.md).
