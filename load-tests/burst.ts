/**
 * Queue a burst of reports, wait for all of them, and print throughput and timing.
 *
 *   npx tsx load-tests/burst.ts --url http://localhost:3000 --jobs 200 --type employee_roster --format xlsx
 *
 * Use the numbers it prints (jobs per minute, median and p95 worker time) on your resume.
 */
const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const BASE = arg('url', 'http://localhost:3000');
const JOBS = Number(arg('jobs', '200'));
const TYPE = arg('type', 'employee_roster');
const FORMAT = arg('format', 'xlsx');

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

const { token } = await call('POST', '/api/auth/signup', undefined, { email: `burst-${Date.now()}@example.com`, password: 'burst-test-password' });
const started = Date.now();
const ids: string[] = [];
for (let i = 0; i < JOBS; i++) ids.push((await call('POST', '/api/reports', token, { reportType: TYPE, format: FORMAT })).jobId);
console.log(`Queued ${JOBS} ${TYPE} (${FORMAT}) jobs in ${((Date.now() - started) / 1000).toFixed(1)} s`);

const durations = new Map<string, number>();
let failed = 0;
while (durations.size + failed < JOBS) {
  await new Promise((r) => setTimeout(r, 2000));
  durations.clear();
  failed = 0;
  let cursor: string | undefined;
  do {
    const page = await call('GET', `/api/reports?limit=50${cursor ? `&cursor=${cursor}` : ''}`, token);
    for (const job of page.items) {
      if (job.status === 'DONE') durations.set(job.jobId, job.durationMs);
      if (job.status === 'FAILED') failed++;
    }
    cursor = page.cursor;
  } while (cursor);
  process.stdout.write(`\r${durations.size}/${JOBS} done, ${failed} failed`);
}
const elapsedMin = (Date.now() - started) / 60_000;
const sorted = [...durations.values()].sort((a, b) => a - b);
console.log(`\n\nAll ${JOBS} finished in ${(elapsedMin * 60).toFixed(1)} s`);
console.log(`Throughput: ${(durations.size / elapsedMin).toFixed(1)} jobs/min`);
console.log(`Worker time per job: median ${(pct(sorted, 50) / 1000).toFixed(2)} s, p95 ${(pct(sorted, 95) / 1000).toFixed(2)} s`);
console.log(`Failed: ${failed}`);
