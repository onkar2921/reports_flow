/**
 * Report builder: pick the report, its columns (and their order), its filters and the file format.
 * Controlled: the parent owns the ReportRequest. Used by "New report" and "New schedule".
 */
import type { ReactNode } from 'react';
import { BANDS, DEPARTMENTS, LOCATIONS, type FieldDef, type FilterKey, type Filters, type Format, type ReportRequest, type ReportTypeDef, type Status } from './api';
import { defaultFields } from './catalog';
import { IconCheck, IconChevronLeft, IconChevronRight, IconColumns, IconFile, IconFilter, IconX, REPORT_ICONS } from './icons';

interface Props {
  types: ReportTypeDef[];
  value: ReportRequest;
  onChange: (next: ReportRequest) => void;
}

/** Status used by the server when the request does not set one. */
const DEFAULT_STATUS: Record<ReportRequest['reportType'], Status> = {
  employee_roster: 'ALL',
  headcount_by_department: 'ACTIVE',
  attrition_summary: 'ALL',
  salary_bands: 'ACTIVE',
};

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Why the request cannot be run yet, or null when it is fine. */
export function builderProblem(def: ReportTypeDef | undefined, request: ReportRequest): string | null {
  if (!def) return 'Pick a report.';
  const keys = request.fields ?? defaultFields(def);
  if (keys.length === 0) return 'Choose at least one column.';
  const chosen = def.fields.filter((f) => keys.includes(f.key));
  if (chosen.some((f) => f.kind === 'dimension') && !chosen.some((f) => f.kind === 'metric')) return 'Choose at least one metric.';
  const f = request.filters;
  if (f.minSalary !== undefined && f.maxSalary !== undefined && f.minSalary > f.maxSalary) return 'Minimum salary is above the maximum.';
  if (f.joinedFrom && f.joinedTo && f.joinedFrom > f.joinedTo) return 'The join dates are the wrong way round.';
  if (f.from && f.to && f.from > f.to) return 'The attrition period is the wrong way round.';
  return null;
}

export const activeFilterCount = (f: Filters) =>
  [f.departments?.length, f.locations?.length, f.bands?.length, f.status, f.from || f.to, f.joinedFrom || f.joinedTo, f.minSalary !== undefined || f.maxSalary !== undefined].filter(Boolean).length;

export function ReportBuilder({ types, value, onChange }: Props) {
  const def = types.find((t) => t.reportType === value.reportType);
  const selected = value.fields ?? defaultFields(def);

  const setFields = (keys: string[]) => {
    const { fields: _drop, ...rest } = value;
    onChange(sameList(keys, defaultFields(def)) ? rest : { ...rest, fields: keys });
  };

  const pickType = (t: ReportTypeDef) => {
    if (t.reportType === value.reportType) return;
    // Keep only the filters the new report understands; fields go back to its defaults.
    const filters = Object.fromEntries(Object.entries(value.filters).filter(([k]) => t.filters.includes(k as keyof Filters)));
    onChange({ reportType: t.reportType, format: value.format, filters });
  };

  const toggleField = (key: string) => setFields(selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]);
  const move = (index: number, by: -1 | 1) => {
    const next = [...selected];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setFields(next);
  };

  const groups: { title: string; hint: string; fields: FieldDef[] }[] = def
    ? def.fields.some((f) => f.kind === 'column')
      ? [{ title: 'Columns', hint: 'One row per employee', fields: def.fields }]
      : [
          { title: 'Group by', hint: 'One row per combination', fields: def.fields.filter((f) => f.kind === 'dimension') },
          { title: 'Metrics', hint: 'Calculated for each group', fields: def.fields.filter((f) => f.kind === 'metric') },
        ]
    : [];

  const filterCount = activeFilterCount(value.filters);
  const labelOf = (key: string) => def?.fields.find((x) => x.key === key)?.label ?? key;

  return (
    <div className="builder">
      <div className="type-grid" role="radiogroup" aria-label="Report">
        {types.map((t) => {
          const Icon = REPORT_ICONS[t.reportType];
          const active = t.reportType === value.reportType;
          return (
            <button type="button" key={t.reportType} role="radio" aria-checked={active} className={`type-card${active ? ' active' : ''}`} onClick={() => pickType(t)}>
              <span className="type-icon">
                <Icon size={20} />
              </span>
              <span className="type-text">
                <strong>{t.title}</strong>
                <small>{t.description}</small>
              </span>
              {active && (
                <span className="type-check">
                  <IconCheck size={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="builder-panels">
        <section className="panel">
          <header className="panel-head">
            <span className="panel-title">
              <IconColumns /> Fields <span className="count">{selected.length}</span>
            </span>
            <span className="panel-actions">
              <button type="button" className="ghost" onClick={() => setFields(def?.fields.map((x) => x.key) ?? [])}>
                All
              </button>
              <button type="button" className="ghost" onClick={() => setFields(defaultFields(def))} disabled={!value.fields}>
                Reset
              </button>
            </span>
          </header>

          {groups.map((g) => (
            <div className="field-group" key={g.title}>
              <div className="group-label">
                {g.title} <span>{g.hint}</span>
              </div>
              <div className="chips">
                {g.fields.map((fd) => {
                  const on = selected.includes(fd.key);
                  return (
                    <button type="button" key={fd.key} className={`chip ${fd.kind}${on ? ' on' : ''}`} aria-pressed={on} onClick={() => toggleField(fd.key)}>
                      {on && <IconCheck size={13} />}
                      {fd.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="field-group">
            <div className="group-label">
              Column order <span>As they appear in the file</span>
            </div>
            {selected.length === 0 ? (
              <p className="empty-line">No columns selected.</p>
            ) : (
              <ol className="order">
                {selected.map((key, i) => (
                  <li key={key}>
                    <span className="order-n">{i + 1}</span>
                    <span className="order-label">{labelOf(key)}</span>
                    <span className="order-tools">
                      <button type="button" aria-label={`Move ${labelOf(key)} left`} disabled={i === 0} onClick={() => move(i, -1)}>
                        <IconChevronLeft size={13} />
                      </button>
                      <button type="button" aria-label={`Move ${labelOf(key)} right`} disabled={i === selected.length - 1} onClick={() => move(i, 1)}>
                        <IconChevronRight size={13} />
                      </button>
                      <button type="button" aria-label={`Remove ${labelOf(key)}`} onClick={() => toggleField(key)}>
                        <IconX size={13} />
                      </button>
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>

        <section className="panel">
          <header className="panel-head">
            <span className="panel-title">
              <IconFilter /> Filters {filterCount > 0 && <span className="count">{filterCount}</span>}
            </span>
            <span className="panel-actions">
              <button type="button" className="ghost" onClick={() => onChange({ ...value, filters: {} })} disabled={filterCount === 0}>
                Clear
              </button>
            </span>
          </header>

          <FilterFields keys={def?.filters ?? []} filters={value.filters} defaultStatus={DEFAULT_STATUS[value.reportType]} onChange={(filters) => onChange({ ...value, filters })} />
        </section>
      </div>

      <div className="format-row">
        <span className="panel-title">
          <IconFile /> File format
        </span>
        <Segmented<Format>
          value={value.format}
          options={[
            ['xlsx', 'Excel (.xlsx)'],
            ['csv', 'CSV (.csv)'],
          ]}
          onChange={(format) => onChange({ ...value, format })}
        />
      </div>
    </div>
  );
}

/** The filter controls, for the filter keys given. Shared by the report builder and flow sources. */
export function FilterFields({ keys, filters, onChange, defaultStatus }: { keys: readonly FilterKey[]; filters: Filters; onChange: (f: Filters) => void; defaultStatus: Status }) {
  const has = (k: FilterKey) => keys.includes(k);
  const f = filters;
  const set = (patch: Partial<Filters>) => {
    const next: Filters = { ...filters, ...patch };
    for (const k of Object.keys(next) as FilterKey[]) {
      const v = next[k];
      if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) delete next[k];
    }
    onChange(next);
  };
  return (
    <>
        {has('departments') && <ChipFilter label="Departments" options={DEPARTMENTS} value={f.departments} onChange={(departments) => set({ departments })} />}
        {has('locations') && <ChipFilter label="Locations" options={LOCATIONS} value={f.locations} onChange={(locations) => set({ locations })} />}
        {has('bands') && <ChipFilter label="Bands" options={BANDS} value={f.bands} onChange={(bands) => set({ bands })} />}

        {has('status') && (
          <Field label="Employee status">
            <Segmented<Status>
              value={f.status ?? defaultStatus}
              options={[
                ['ALL', 'All'],
                ['ACTIVE', 'Active'],
                ['EXITED', 'Exited'],
              ]}
              onChange={(s) => set({ status: s === defaultStatus ? undefined : s })}
            />
          </Field>
        )}

        <div className="filter-row">
          {(has('from') || has('to')) && (
            <Field label="Attrition period" hint="Default: last 12 months">
              <div className="range">
                <input type="date" value={f.from ?? ''} onChange={(e) => set({ from: e.target.value || undefined })} aria-label="Period start" />
                <span>→</span>
                <input type="date" value={f.to ?? ''} onChange={(e) => set({ to: e.target.value || undefined })} aria-label="Period end" />
              </div>
            </Field>
          )}
          {(has('joinedFrom') || has('joinedTo')) && (
            <Field label="Joined between">
              <div className="range">
                <input type="date" value={f.joinedFrom ?? ''} onChange={(e) => set({ joinedFrom: e.target.value || undefined })} aria-label="Joined on or after" />
                <span>→</span>
                <input type="date" value={f.joinedTo ?? ''} onChange={(e) => set({ joinedTo: e.target.value || undefined })} aria-label="Joined on or before" />
              </div>
            </Field>
          )}
          {(has('minSalary') || has('maxSalary')) && (
            <Field label="Salary (₹ lakh / year)">
              <div className="range">
                <LakhInput value={f.minSalary} onChange={(minSalary) => set({ minSalary })} placeholder="Min" />
                <span>→</span>
                <LakhInput value={f.maxSalary} onChange={(maxSalary) => set({ maxSalary })} placeholder="Max" />
              </div>
            </Field>
          )}
        </div>
    </>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="filter">
      <div className="group-label">
        {label} {hint && <span>{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function ChipFilter({ label, options, value = [], onChange }: { label: string; options: string[]; value?: string[]; onChange: (v: string[] | undefined) => void }) {
  return (
    <Field label={label} hint={value.length ? `${value.length} selected` : 'All'}>
      <div className="chips">
        {options.map((o) => {
          const on = value.includes(o);
          return (
            <button type="button" key={o} className={`chip small${on ? ' on' : ''}`} aria-pressed={on} onClick={() => onChange(on ? value.filter((x) => x !== o) : [...value, o])}>
              {o}
            </button>
          );
        })}
      </div>
    </Field>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map(([v, label]) => (
        <button type="button" key={v} role="radio" aria-checked={v === value} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function LakhInput({ value, onChange, placeholder }: { value?: number; onChange: (v: number | undefined) => void; placeholder: string }) {
  return (
    <input
      type="number"
      min={0}
      step={0.5}
      inputMode="decimal"
      placeholder={placeholder}
      value={value === undefined ? '' : value / 100_000}
      onChange={(e) => onChange(e.target.value === '' ? undefined : Math.round(Number(e.target.value) * 100_000))}
    />
  );
}
