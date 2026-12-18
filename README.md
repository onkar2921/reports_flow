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

- **Flows (DAG pipelines):** chain sources, filters, computed columns, aggregates, joins, unions, sorts and selects into a graph that writes one or more files. Each step runs as its own queue message, so independent branches build in parallel on different workers; failed steps retry, and a failed run can resume from where it broke.
- **Custom columns and filters:** pick the columns (and their order) for any report, or the group-by dimensions and metrics for summary reports; filter by department, location, band, status, join date and salary range.
- **Asynchronous pipeline:** API → SQS → Lambda → S3, with the dashboard polling job status.
- **Streaming:** rows stream from the dataset, through the CSV/Excel writer, into an S3 multipart upload. Memory stays flat no matter how big the report is.
- **Fault tolerance:** conditional "claim" writes with a lease, idempotent retries, partial batch failures, a dead-letter queue and an alarm.
- **Recurring schedules:** every N weeks, monthly on a day, or the nth weekday of the month, computed in the user's timezone. Overlapping scheduler runs can never queue the same run twice.
- **AI:** plain-English requests through LLM function calling, validated by the same zod schemas as the API, and confirmed by the user before anything runs. Report summaries use only aggregated numbers, never employee rows.
- **Observability:** JSON logs with `jobId` and `traceId` on every line, viewable in Kibana locally or CloudWatch Logs Insights on AWS.
- **Security:** bcrypt + JWT, ownership checks on every read, a private bucket, least-privilege IAM per component, secrets in SSM Parameter Store, no SSH port (Session Manager instead).
- **Docker:** one small multi-stage image for every role (API, worker, insights, scheduler). Docker Compose runs the whole system on the real AWS code paths against local emulators, and scales workers with one flag. CI runs it end to end on every push.
- **Infrastructure as code:** the whole AWS stack in one AWS CDK file, with CI on GitHub Actions.

## Flows: report pipelines as a DAG

A flow is a graph of steps. A **source** reads employees (with filters), **transforms** reshape rows, and **outputs** write CSV or Excel files. One flow can branch, merge and produce several files in a single run.

```mermaid
flowchart TB
  S[source: all employees] --> A[filter: active] --> HA[aggregate: headcount by dept]
  S --> L[filter: left this year] --> EX[aggregate: exits by dept]
  HA --> J[join on department]
  EX --> J
  J --> D[derive: attrition %] --> O[(output: Excel)]
```

| Step | Does |
| --- | --- |
| source | Employees from the dataset, with the same filters as reports |
| filter | Keep rows matching all/any conditions (=, ≠, <, >, in, contains, empty…) |
| derive | New columns: arithmetic, year of a date, numeric buckets, text concat, constants |
| aggregate | Group by any columns; count, sum, avg, min, max, count distinct |
| join | Inner or left join of two inputs on one or more keys |
| union | Stack inputs, matching columns by name |
| sort | Order by several columns, optionally keep the top N |
| select | Pick, order and rename columns |
| output | Write a CSV or Excel file with a signed download link |

**How a run executes.** Every step is one message on the existing jobs queue, handled by the same worker as reports, so it gets the same claims, leases, retries and dead-letter queue. A step reads its inputs' rows (NDJSON in S3), writes its own, and then records "input done" on each child with a conditional DynamoDB update, once per parent. A child is queued when its last input finishes, so a diamond's two branches run on two workers at once and the join waits for both. Duplicate deliveries are harmless: the claim lets only one worker run a step, and a repeated message for a finished step only re-notifies its children, which also recovers from a worker that crashed between finishing a step and queueing the next. A step that fails every retry marks everything downstream as skipped while independent branches finish; **Retry** re-runs only the failed and skipped steps and reuses the rows already built.

Flows are validated before they are saved (cycles, missing inputs, wrong number of inputs, columns that will not exist, outputs feeding other steps), and the editor gets the inferred columns of every step for its pickers. Runs keep a snapshot of the flow, so editing never changes a run in progress. Flows can be scheduled with the same rules as reports, and three templates are included (`packages/core/src/flows/templates.ts`).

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
| Containers | Docker (multi-stage, BuildKit cache), Docker Compose, DynamoDB Local, ElasticMQ |
| DevOps | GitHub Actions, GitHub Container Registry |

## Run it locally (no AWS needed)

There are two ways, depending on what you want to see.

### Option 1: Docker Compose (the full system)

```bash
docker compose up --build                      # http://localhost:3000
docker compose up -d --scale worker=3          # three report workers on one queue
docker compose logs -f worker                  # watch reports spread across them
docker compose down -v                         # stop and delete the data
```

This runs the same code as AWS (`MODE=aws`), pointed at free local emulators through the standard AWS SDK endpoint settings:

| Service | AWS | Docker Compose |
| --- | --- | --- |
| Tables | DynamoDB | DynamoDB Local (by AWS) |
| Queues + dead-letter queues | SQS | ElasticMQ (web UI on http://localhost:9325) |
| Files | S3 | a volume shared by the API and workers |
| Workers | Lambda | containers that long-poll SQS |
| Scheduler | EventBridge + Lambda | a container ticking every minute |

A one-shot `bootstrap` container creates the tables and the 100,000-employee dataset before anything else starts. Workers shut down gracefully: on `docker compose down`, a worker finishes the report in hand before exiting.

Add ELK for searchable logs:

```bash
docker compose -f docker-compose.yml -f docker-compose.elk.yml up --build
./ops/elk/setup-kibana.sh
```

Then open Kibana at http://localhost:5601 → Discover → "ReportFlow logs". Search `app.traceId : "<id>"` to follow one report from the API request to the worker that built it.

### Option 2: Node only (fastest for coding)

```bash
npm install
npm run dev          # API + in-process worker + scheduler on http://localhost:3000
npm run dev:web      # dashboard with hot reload on http://localhost:5173
```

Everything runs in one process with in-memory tables and queues. Same business logic, different adapters.

To turn on the AI features in either option, set `ANTHROPIC_API_KEY` (and `INSIGHTS_ENABLED=true` for Docker Compose).

## Deploy to AWS

See [docs/deploy.md](docs/deploy.md). In short: create two SSM parameters, push to `main` so CI publishes the image, then `npx cdk deploy`.

## Tests

```bash
npm test                       # 75 unit and integration tests
npm run typecheck
node scripts/e2e.mjs           # end-to-end against a running stack (CI runs it on Docker Compose)
```

The DynamoDB adapters are tested against dynalite, a local DynamoDB emulator, so the real condition expressions and index queries are checked. The tests cover the parts that are easy to get wrong: daylight-saving and month-end schedule math, duplicate SQS deliveries, a crashed worker's lease being taken over, retries ending in the dead-letter queue, two scheduler runs racing, ownership checks, expired download links, and AI output that invents a department being rejected.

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
  src/flows/       Flow schema, graph checks and column inference, step engine, run orchestration
apps/api/          Express API; local mode runs the worker and scheduler in-process
apps/lambdas/      Worker, insights and scheduler Lambda handlers
apps/web/          React dashboard
infra/             AWS CDK stack
ops/               ElasticMQ queue config, Logstash pipeline, Kibana setup
docker-compose.yml       Full system on local emulators
docker-compose.elk.yml   Adds Elasticsearch, Logstash, Kibana
load-tests/        k6 API test and burst throughput script
docs/              How it works, deploy guide, results
```

## Design decisions

- **DynamoDB, not PostgreSQL:** a Lambda reading a database on EC2/RDS would need a VPC, and a VPC Lambda needs a NAT gateway to reach SQS and S3, which costs money every hour. DynamoDB needs no VPC.
- **Ports and adapters:** the business logic never imports an AWS SDK, so the whole system runs and is tested locally with in-memory adapters.
- **One scheduler tick, not one AWS schedule per user schedule:** the recurrence rules live in tested code, not scattered across cloud resources.
- **Batch size 1 for the worker:** one report per invocation, so one slow report never delays others in the same batch.

More in [docs/how-it-works.md](docs/how-it-works.md).
