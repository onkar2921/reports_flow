# Results

Fill this in after deploying. Every number on the resume comes from this file.

## Local (2 vCPU, one in-process worker)

| Measurement | Result | How |
| --- | --- | --- |
| 100,000-row Excel report | 2.77 s median, 3.19 s p95 | `npm run burst -- --jobs 40 --type employee_roster --format xlsx` |
| Burst of 40 Excel reports | 21.3 jobs/min, 0 failed | same run |
| Tests | 47 passing | `npm test` |
| 9 reports, 3 container-style workers (AWS mode, emulated DynamoDB/SQS) | split 3 / 3 / 3 across workers | multi-process local run |
| Graceful shutdown mid-report | report finished, then the worker exited | SIGTERM during a 100,000-row Excel |

## AWS

| Measurement | Result | How |
| --- | --- | --- |
| `POST /api/reports` p95 latency, 50 virtual users | | `k6 run load-tests/api.js` |
| Throughput, 200 Excel reports | | `npm run burst -- --jobs 200` |
| Worker time per 100,000-row Excel, 1024 MB | | burst output |
| Worker time at 512 MB / 2048 MB | | change memory, redeploy, re-run |
| Worker peak memory | | CloudWatch "Max Memory Used" |
| Recovery after a forced failure | | stop a job mid-run, time until done |
| Monthly cost at demo load | | Cost Explorer |
