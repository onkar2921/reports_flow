/**
 * Deterministic synthetic HR data. The same seed always produces the same employees,
 * so tests and load-test numbers are repeatable. No real people are involved.
 */
import { BANDS, DEPARTMENTS, LOCATIONS } from './catalog.js';
import type { Employee } from './types.js';

export const DATASET_KEY = 'datasets/employees.ndjson';

const FIRST = ['Aarav', 'Diya', 'Kabir', 'Ananya', 'Vihaan', 'Isha', 'Arjun', 'Meera', 'Rohan', 'Sara', 'Kunal', 'Nisha', 'Dev', 'Priya', 'Omar', 'Lina', 'Rahul', 'Tara', 'Aditya', 'Zoya'];
const LAST = ['Sharma', 'Patel', 'Iyer', 'Kulkarni', 'Reddy', 'Khan', 'Menon', 'Gupta', 'Das', 'Joshi', 'Nair', 'Singh', 'Rao', 'Bose', 'Pillai', 'Shah'];
const TITLES: Record<string, string[]> = {
  Engineering: ['Software Engineer', 'Senior Engineer', 'Staff Engineer', 'Engineering Manager'],
  Sales: ['Account Executive', 'Sales Manager', 'Regional Head'],
  Marketing: ['Marketing Associate', 'Content Lead', 'Growth Manager'],
  Finance: ['Accountant', 'Financial Analyst', 'Finance Manager'],
  HR: ['HR Associate', 'HR Business Partner', 'Talent Lead'],
  Operations: ['Operations Analyst', 'Operations Manager'],
  'Customer Support': ['Support Specialist', 'Support Lead'],
  Product: ['Product Analyst', 'Product Manager', 'Senior Product Manager'],
};

/** Small, fast, seedable PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function* generateEmployees(count: number, seed = 42): Generator<Employee> {
  const r = rng(seed);
  const start = Date.UTC(2016, 0, 1);
  const end = Date.UTC(2026, 11, 1);
  for (let i = 1; i <= count; i++) {
    const department = pick(r, DEPARTMENTS);
    const level = 1 + Math.floor(r() * BANDS.length);
    const band = BANDS[level - 1] as string;
    const joinMs = start + Math.floor(r() * (end - start));
    const exited = r() < 0.18;
    const exitMs = exited ? joinMs + Math.floor(r() * (end - joinMs)) : null;
    const first = pick(r, FIRST);
    const last = pick(r, LAST);
    const id = `E${String(i).padStart(6, '0')}`;
    yield {
      employeeId: id,
      name: `${first} ${last}`,
      email: `${first}.${last}.${i}@example.com`.toLowerCase(),
      department,
      location: pick(r, LOCATIONS),
      title: pick(r, TITLES[department] ?? ['Associate']),
      level,
      band,
      salary: Math.round((400_000 + level * 350_000 + r() * 300_000) / 1000) * 1000,
      joinDate: isoDay(joinMs),
      exitDate: exitMs === null ? null : isoDay(exitMs),
      status: exited ? 'EXITED' : 'ACTIVE',
    };
  }
}
