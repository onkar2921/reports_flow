// k6 load test for the API. Measures how fast POST /api/reports answers (it only queues work).
//
//   k6 run -e BASE_URL=http://localhost:3000 load-tests/api.js
//
// Record p95 of http_req_duration for the "POST /api/reports" metric in docs/results.md.
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';

export const options = {
  scenarios: {
    queue_reports: { executor: 'constant-vus', vus: 50, duration: '2m' },
  },
  thresholds: {
    'http_req_duration{name:POST /api/reports}': ['p(95)<300'],
    http_req_failed: ['rate<0.01'],
  },
};

export function setup() {
  const email = `load-${Date.now()}@example.com`;
  const res = http.post(`${BASE}/api/auth/signup`, JSON.stringify({ email, password: 'load-test-password' }), { headers: { 'Content-Type': 'application/json' } });
  return { token: res.json('token') };
}

const TYPES = ['headcount_by_department', 'attrition_summary', 'salary_bands'];

export default function (data) {
  const body = JSON.stringify({ reportType: TYPES[Math.floor(Math.random() * TYPES.length)], format: 'csv' });
  const res = http.post(`${BASE}/api/reports`, body, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.token}` },
    tags: { name: 'POST /api/reports' },
  });
  check(res, { 'queued (202)': (r) => r.status === 202 });
}
