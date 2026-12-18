/**
 * Streaming file writers. Rows are written one at a time and flow straight out to
 * the file store, so a 100,000-row report never sits in memory as a whole file.
 */
import { once } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import { stringify } from 'csv-stringify';
import ExcelJS from 'exceljs';
import type { ReportFormat } from '../domain/schemas.js';

export type Cell = string | number | null;

export interface RowWriter {
  /** The file bytes, to be piped to the file store while rows are being written. */
  readonly stream: Readable;
  readonly contentType: string;
  write(row: Cell[]): Promise<void>;
  end(): Promise<void>;
  abort(error: Error): void;
}

export const CONTENT_TYPES: Record<ReportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function csvWriter(columns: string[]): RowWriter {
  const csv = stringify({ header: true, columns });
  return {
    stream: csv,
    contentType: CONTENT_TYPES.csv,
    async write(row) {
      // Respect backpressure: wait when the consumer (S3 upload) is slower than we produce.
      if (!csv.write(row)) await once(csv, 'drain');
    },
    async end() {
      csv.end();
    },
    abort(error) {
      csv.destroy(error);
    },
  };
}

function xlsxWriter(columns: string[], sheetName: string): RowWriter {
  const out = new PassThrough();
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false });
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31));
  sheet.columns = columns.map((header) => ({ header, key: header, width: Math.max(12, header.length + 2) }));
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).commit();
  let written = 0;
  return {
    stream: out,
    contentType: CONTENT_TYPES.xlsx,
    async write(row) {
      sheet.addRow(row).commit();
      // Yield to the event loop now and then so the upload can drain the stream.
      if (++written % 2000 === 0) await new Promise((resolve) => setImmediate(resolve));
    },
    async end() {
      sheet.commit();
      await workbook.commit();
    },
    abort(error) {
      out.destroy(error);
    },
  };
}

export function createRowWriter(format: ReportFormat, columns: string[], sheetName: string): RowWriter {
  return format === 'csv' ? csvWriter(columns) : xlsxWriter(columns, sheetName);
}
