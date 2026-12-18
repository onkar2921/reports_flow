# How ReportFlow works

A guided tour of the code, in the order a report travels. Read it with the files open. Each section ends with the interview questions it prepares you for.

## 1. The big idea: never do heavy work inside a request

A 100,000-row Excel file takes seconds to build. If the API built it inside the HTTP request, the browser would wait, the server would be tied up, and a timeout or a deploy would lose the work.

So the API only **records** the job and **queues** a pointer to it. A separate worker picks it up. This is the "asynchronous job" or "queue-based load leveling" pattern.

> Interview: *Why a queue instead of calling the worker directly?* The queue absorbs bursts (1,000 requests do not need 1,000 workers at once), retries failures automatically, and keeps the API fast even when workers are slow or down.

## 2. Ports and adapters (`packages/core/src/ports.ts`)

The business logic talks to interfaces (ports): `JobRepository`, `Queue`, `FileStore`, `Llm`. Each port has two implementations (adapters):

| Port | Local adapter | AWS adapter |
| --- | --- | --- |
| JobRepository | `MemoryJobRepository` | `DynamoJobRepository` |
| Queue | `MemoryQueue` | `SqsQueue` |
| FileStore | `LocalFileStore` | `S3FileStore` |
| Llm | a fake in tests | `AnthropicLlm` |

`deps.ts` picks the adapters. That is why `npm run dev` runs everything without AWS, and why the tests exercise the real logic.

> Interview: *How do you test code that depends on SQS and DynamoDB?* The logic depends on interfaces; tests use in-memory adapters that follow the same rules (conditional writes, redelivery, dead-letter queue).

## 3. Creating a job (`usecases/jobs.ts` → `createReportJob`)

1. zod validates the body (`domain/schemas.ts`). Departments and locations must come from fixed lists, so bad input fails here and never reaches the queue.
2. The job gets a fixed file key `reports/<user>/<job>.<format>`. Retries overwrite the same file instead of creating duplicates.
3. The job is saved as `QUEUED`, then `{ jobId, traceId }` goes to SQS. The message is tiny on purpose: the job lives in the database, not the queue.
4. The API answers `202 Accepted`.

The `traceId` is the HTTP request id. It follows the job everywhere, which is what makes the Kibana trace work.

## 4. Processing a job (`processJob`)

This is the heart of the project. SQS delivers **at least once**, so the same message can arrive twice. Every step must be safe to repeat.

**Step 1: claim.** One conditional write in `DynamoJobRepository.claim`:

```
SET status = RUNNING, leaseUntil = now + 5 min, attempts = attempts + 1
IF status = QUEUED OR (status = RUNNING AND leaseUntil < now)
```

DynamoDB checks the condition and applies the update as one atomic step. A duplicate message finds the job already `RUNNING` (or `DONE`) and exits with `skipped`. If a worker crashed mid-job, its lease expires and the next delivery can take over.

**Step 2: build and upload at the same time.** `parseEmployees` reads the dataset line by line from S3, the report definition (`reports/builder.ts`) filters or aggregates, the writer (`reports/writers.ts`) turns rows into CSV or Excel bytes, and `S3FileStore.putStream` uploads those bytes in 8 MB parts as they fill. No step holds the whole file. The CSV writer also waits for `drain` when the upload is slower than the producer (backpressure).

**Step 3: mark done** with row count, duration and small aggregated stats.

**Step 4: queue insights** if AI is on. A failure here does not fail the report.

**On error:** if this was not the last attempt, the job goes back to `QUEUED` and the error is re-thrown so SQS redelivers it after the visibility timeout. On the 5th attempt it is marked `FAILED`; SQS then moves the message to the dead-letter queue, and a CloudWatch alarm fires.

> Interview: *What happens if the same message is processed twice?* The conditional claim lets only one worker run it, and the fixed file key means even a repeated run overwrites the same file.
>
> *What if the worker crashes halfway?* The lease expires; the message reappears after the visibility timeout (30 min = 6 × the 5-minute Lambda timeout, per AWS guidance); the next worker takes over.
>
> *Why is the visibility timeout six times the function timeout?* If it were shorter than the function timeout, SQS would hand the message to a second worker while the first is still working.

## 5. The Lambda wrapper (`apps/lambdas/src/sqs.ts`)

The SQS event source uses **partial batch responses** (`ReportBatchItemFailures`): the handler returns only the ids of failed messages, so successful ones in the same batch are not retried. The worker uses batch size 1 anyway (one big report per invocation); the insights Lambda uses 5.

Adapters are created once per Lambda container (`lazyDeps`) and reused, which saves time on every warm invocation.

## 6. Schedules (`domain/recurrence.ts`, `usecases/schedules.ts`)

All schedule math runs in the schedule's own timezone with Luxon and is stored in UTC. "09:00 every Monday in New York" stays 09:00 across daylight-saving changes (there is a test for it).

The EventBridge rule runs the scheduler Lambda every 15 minutes. For each due schedule it:

1. computes the next run, skipping any that are already in the past (if the scheduler was down, a schedule runs once, not in a burst);
2. moves `nextRunAt` forward with a conditional write: `IF nextRunAt = <the value I read>`;
3. only if that write wins, queues the job.

Two overlapping ticks both read the same schedule, but only one wins step 2, so the run is queued once. There is a test that runs two ticks in parallel.

The "what is due" query uses a **sparse index**: only active schedules carry `activeKey = "Y"`, so the query `activeKey = Y AND nextRunAt <= now` never reads paused schedules.

> Interview: *How do you prevent a scheduled report from running twice?* Optimistic concurrency: a conditional update on `nextRunAt`, the same idea as a version number.

## 7. AI (`usecases/ai.ts`, `adapters/anthropic.ts`)

**Plain-English requests.** The model is forced to call a tool (`tool_choice`) whose input schema is generated from the same zod schema the API uses (`z.toJSONSchema`). Then the output is validated again by zod. If the model invents a department, validation fails and nothing is queued. The dashboard shows the draft and the user confirms it before it runs.

**Insights.** The insights Lambda sends the model only `ReportStats`: totals and top groups. It never sends names, emails or employee ids. There is a test that checks the payload contains no emails or employee ids.

**Cost control.** The AI endpoint is rate-limited per user (10 per minute) and the default model is a small, fast one.

> Interview: *How do you use an LLM safely in a backend?* Structured output with a schema, validation of everything it returns, human confirmation before side effects, no personal data in prompts, rate limits.

## 8. Security

- Passwords: bcrypt. Sessions: JWT (HS256, 1 hour). The user id comes only from the verified token.
- Every job and schedule read checks ownership and returns 404 for "not yours" (the same answer as "missing", so ids cannot be probed).
- The S3 bucket blocks all public access; downloads use presigned URLs that expire in 15 minutes and are issued only after the ownership check.
- Each component's IAM role has only what it needs. For example, the worker can read `datasets/*` and write `reports/*`, and that's all.
- Secrets live in SSM Parameter Store and are read at startup; they never appear in the image, the code or Lambda settings.
- The EC2 instance has no SSH port. You get a shell through SSM Session Manager.

## 9. Observability

Every log line is JSON (pino) with `service`, `event`, `jobId`, `traceId`, and `durationMs` where relevant:

```
{"service":"api","event":"job.queued","jobId":"job_01...","traceId":"67c1..."}
{"service":"api","event":"job.started","jobId":"job_01...","traceId":"67c1...","receiveCount":1}
{"service":"api","event":"job.done","jobId":"job_01...","traceId":"67c1...","durationMs":2354,"rowCount":100000}
```

Locally, Docker's GELF driver ships these lines to Logstash, which parses them into `app.*` fields in Elasticsearch, and Kibana searches them. On AWS the same lines land in CloudWatch Logs, where Logs Insights can query them (for example `filter event = "job.done" | stats avg(durationMs)`).

> Interview: *How would you debug a slow report in production?* Search by traceId to see each step's timing, then check `durationMs` by report type, and queue depth (`ApproximateNumberOfMessagesVisible`) for backlog.

## 10. Docker

**One image, every role.** The same image runs the API (default command), the report worker, the insights worker, the scheduler and the bootstrap step; the command and `ROLE` pick which. One build to test, one to ship, no drift between roles.

**Why the image is small and rebuilds fast** (`Dockerfile`):

| Stage | Does | Why |
| --- | --- | --- |
| manifests | copies only `package.json` files and the lockfile | the install layers depend only on these, so editing code never reinstalls packages |
| build | `npm ci` with a BuildKit cache mount, compiles TypeScript, builds the dashboard | the npm cache survives between builds |
| prod-deps | `npm ci --omit=dev --workspace=@reportflow/api` | the runtime gets only the API's production packages: no React, Vite, CDK or TypeScript |
| runtime | Alpine, non-root `node` user, `tini` as PID 1, a health check | small attack surface; `tini` forwards SIGTERM so Node can shut down cleanly |

**Local AWS with emulators** (`docker-compose.yml`). The containers run with `MODE=aws`, the real AWS adapters, and the standard AWS SDK settings `AWS_ENDPOINT_URL_DYNAMODB` and `AWS_ENDPOINT_URL_SQS` point them at DynamoDB Local and ElasticMQ. No code knows it is talking to an emulator. Files use a shared volume, because the popular S3 emulators stopped being reliably available, and the `FileStore` port makes that a one-line choice.

**Workers as containers** (`apps/api/src/worker.ts`, `sqsRunner.ts`). Lambda's SQS integration does polling for you. In a container, the runner does it: long-poll for up to 20 seconds, handle, delete on success, leave on failure (SQS retries it after the visibility timeout and dead-letters it after 5 receives). That is the same contract as Lambda, so `processJob` is unchanged.

**Scaling.** `docker compose up --scale worker=3` starts three workers on one queue. SQS gives each message to one worker; if a message is delivered twice, the conditional claim in DynamoDB lets only one worker run it. CI runs exactly this and prints how many reports each container handled.

**Graceful shutdown.** On SIGTERM the runner stops taking new messages, cancels an idle long-poll at once, and finishes the report in hand before exiting. `stop_grace_period: 2m` gives it time. Tested: a worker stopped in the middle of a 100,000-row report finished it, then exited.

**Ordering.** A one-shot `bootstrap` container creates the tables and dataset; every other app container waits for it with `condition: service_completed_successfully`. Bootstrap retries while the emulators start, and is safe to run on every `up`.

> Interview: *How do you test cloud code locally?* Emulators behind the SDK's endpoint settings, plus ports and adapters so the parts with no good emulator (here, S3) swap to a local implementation. *How do your workers scale?* Horizontally on one queue: more consumers, and idempotent processing makes duplicates harmless. *What happens when a container is stopped mid-job?* It finishes the job first (graceful shutdown); if it is killed anyway, the lease expires and another worker takes over.

## 11. What I would add next

- Redis for caching the report catalog and for rate limits shared across several API instances.
- WebSocket or SSE push instead of polling for job status.
- An Application Load Balancer with HTTPS and two API instances across availability zones.
- Splitting very large reports into chunks processed in parallel, then merged.
