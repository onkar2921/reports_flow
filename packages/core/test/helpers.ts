import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pino } from 'pino';
import { DATASET_KEY, generateEmployees } from '../src/domain/dataset.js';
import { localDeps, type LocalDeps } from '../src/deps.js';
import type { Llm } from '../src/ports.js';

export async function testDeps(opts: { employees?: number; llm?: Llm; now?: Date } = {}): Promise<LocalDeps & { setNow(d: Date): void }> {
  const dir = await mkdtemp(join(tmpdir(), 'reportflow-'));
  const deps = localDeps(pino({ level: 'silent' }), { dataDir: dir, publicBaseUrl: 'http://localhost:3000', secret: 'test-secret', ...(opts.llm ? { llm: opts.llm } : {}) });
  let now = opts.now ?? new Date('2026-12-18T10:00:00Z');
  deps.clock = { now: () => now };
  const lines = function* () {
    for (const e of generateEmployees(opts.employees ?? 2000)) yield `${JSON.stringify(e)}\n`;
  };
  await deps.files.putStream(DATASET_KEY, Readable.from(lines()), 'application/x-ndjson');
  return Object.assign(deps, { setNow: (d: Date) => (now = d) });
}
