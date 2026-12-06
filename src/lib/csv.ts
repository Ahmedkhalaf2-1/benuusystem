/**
 * CSV for Excel (UTF-8 with BOM, CRLF). ONE escaping rule for every export.
 *
 * Spreadsheet formula injection: a cell that starts with = + - @, a tab or a
 * carriage return is executed by Excel / LibreOffice as a formula (including
 * "-1+cmd|…" style DDE payloads). Such a cell is prefixed with an apostrophe
 * — unless it is a plain number ("-1500.00" stays a number). Values are never
 * dropped or altered otherwise, so totals still reconcile with the screen.
 */
export type CsvCell = string | number | null | undefined;

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
const DANGEROUS_START = /^[=+\-@\t\r]/;

export function csvCell(value: CsvCell): string {
  const text = value === null || value === undefined ? "" : String(value);
  const safe = DANGEROUS_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(header: string[], rows: CsvCell[][]): string {
  return "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
}

export function csvResponse(name: string, body: string): Response {
  const safeName = name.replace(/[^a-z0-9._-]/gi, "-").slice(0, 80);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="benuuprint-${safeName}.csv"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
