// End-to-end check against a running stack (Docker Compose locally or in CI, or a deployed URL).
//
//   node scripts/e2e.mjs [http://localhost:3000]
//
// Signs up, queues several reports, waits for all of them, downloads every file, creates a schedule.
// Exits non-zero on any failure.
const BASE = process.argv[2] ?? 'http://localhost:3000';
const fail = (msg) => {
  console.error(`E2E FAILED: ${msg}`);
  process.exit(1);
};

async function call(method, path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

// 1. Wait for the API (the stack may still be starting).
for (let i = 0; ; i++) {
  const ok = await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false);
  if (ok) break;
  if (i > 90) fail('API did not become healthy within 3 minutes');
  await new Promise((r) => setTimeout(r, 2000));
}

// 2. Queue a mix of reports.
const { token } = await call('POST', '/api/auth/signup', null, { email: `e2e-${Date.now()}@example.com`, password: 'e2e-password-123' });
const requests = [
  { reportType: 'employee_roster', format: 'xlsx' },
  { reportType: 'employee_roster', format: 'csv', filters: { departments: ['Sales'] } },
  { reportType: 'headcount_by_department', format: 'xlsx' },
  { reportType: 'attrition_summary', format: 'csv', filters: { from: '2025-01-01', to: '2025-12-31' } },
  { reportType: 'salary_bands', format: 'xlsx', filters: { locations: ['Pune', 'Bengaluru'] } },
  { reportType: 'employee_roster', format: 'xlsx', filters: { status: 'EXITED' } },
];
const started = Date.now();
const jobIds = [];
for (const r of requests) jobIds.push((await call('POST', '/api/reports', token, r)).jobId);
console.log(`Queued ${jobIds.length} reports`);

// 3. Wait for all of them.
const results = new Map();
for (let i = 0; results.size < jobIds.length; i++) {
  if (i > 120) fail(`only ${results.size}/${jobIds.length} reports finished within 4 minutes`);
  await new Promise((r) => setTimeout(r, 2000));
  for (const id of jobIds) {
    if (results.has(id)) continue;
    const out = await call('GET', `/api/reports/${id}`, token);
    if (out.job.status === 'FAILED') fail(`report ${id} failed: ${out.job.error}`);
    if (out.job.status === 'DONE') results.set(id, out);
  }
}

// 4. Download every file through its signed link.
for (const [id, out] of results) {
  const res = await fetch(out.downloadUrl);
  const bytes = (await res.arrayBuffer()).byteLength;
  if (res.status !== 200 || bytes === 0) fail(`download for ${id} -> ${res.status}, ${bytes} bytes`);
  console.log(`  ${out.job.request.reportType.padEnd(24)} ${out.job.request.format.padEnd(4)} ${String(out.job.rowCount).padStart(7)} rows  ${(out.job.durationMs / 1000).toFixed(2)} s  ${bytes} bytes`);
}

// 5. Schedules.
const schedule = await call('POST', '/api/schedules', token, {
  name: 'E2E weekly headcount',
  request: { reportType: 'headcount_by_department', format: 'xlsx' },
  rule: { kind: 'weekly', everyNWeeks: 2, weekday: 1, timeOfDay: '09:00', timezone: 'Asia/Kolkata' },
});
if (!schedule.nextRunAt) fail('schedule has no next run');

console.log(`E2E PASSED: ${results.size} reports in ${((Date.now() - started) / 1000).toFixed(1)} s, schedule "${schedule.ruleText}"`);
