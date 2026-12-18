/** Report catalog from the API (fields and filters per report), loaded once and shared. */
import { useEffect, useState } from 'react';
import { REPORT_TITLES, api, type FieldDef, type ReportRequest, type ReportType, type ReportTypeDef } from './api';

export interface Catalog {
  types: ReportTypeDef[];
  ai: boolean;
}

let cached: Promise<Catalog> | null = null;

export function loadCatalog(): Promise<Catalog> {
  cached ??= api
    .reportTypes()
    .then((r) => ({ types: r.reportTypes, ai: r.ai }))
    .catch((error) => {
      cached = null; // try again next time
      throw error;
    });
  return cached;
}

export function useCatalog(): Catalog | null {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  useEffect(() => {
    let live = true;
    loadCatalog().then((c) => live && setCatalog(c), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  return catalog;
}

export const defaultFields = (def: ReportTypeDef | undefined) => def?.fields.filter((f) => f.default).map((f) => f.key) ?? [];

export function fieldsOf(def: ReportTypeDef | undefined, request: Pick<ReportRequest, 'fields'>): FieldDef[] {
  if (!def) return [];
  const keys = request.fields?.length ? request.fields : defaultFields(def);
  return keys.map((k) => def.fields.find((f) => f.key === k)).filter((f): f is FieldDef => Boolean(f));
}

const lakh = (n: number) => (n >= 100_000 ? `₹${(n / 100_000).toLocaleString('en-IN', { maximumFractionDigits: 1 })}L` : `₹${n.toLocaleString('en-IN')}`);

const listText = (items: string[], max = 3) => (items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} +${items.length - max}`);

/** Short human labels for the filters of a request, for chips in lists and summaries. */
export function describeFilters(f: ReportRequest['filters']): string[] {
  const out: string[] = [];
  if (f.departments?.length) out.push(listText(f.departments));
  if (f.locations?.length) out.push(listText(f.locations));
  if (f.bands?.length) out.push(`Bands ${f.bands.join(', ')}`);
  if (f.status && f.status !== 'ALL') out.push(f.status === 'ACTIVE' ? 'Active only' : 'Exited only');
  if (f.status === 'ALL') out.push('Active + exited');
  if (f.minSalary !== undefined || f.maxSalary !== undefined) {
    out.push(f.minSalary !== undefined && f.maxSalary !== undefined ? `${lakh(f.minSalary)}–${lakh(f.maxSalary)}` : f.minSalary !== undefined ? `≥ ${lakh(f.minSalary)}` : `≤ ${lakh(f.maxSalary!)}`);
  }
  if (f.joinedFrom || f.joinedTo) out.push(`Joined ${f.joinedFrom ?? '…'} → ${f.joinedTo ?? 'now'}`);
  if (f.from || f.to) out.push(`Period ${f.from ?? '12 mo. ago'} → ${f.to ?? 'today'}`);
  return out;
}

export const reportTitle = (t: ReportType) => REPORT_TITLES[t];
