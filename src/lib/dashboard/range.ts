import { daysBetween, isValidDateString, monthRange, previousMonthRange, todayDateString } from "@/lib/dates";

/**
 * Dashboard date filters («الفترة»). Every business date in the system is a
 * Cairo calendar DATE, so a period is an inclusive range of dates
 * (from ≤ date ≤ to), never timestamps. Safe for client and server.
 *
 *  - today     — today (Cairo).
 *  - week      — the working week containing today: Saturday → Friday
 *                (the Egyptian working week starts on Saturday).
 *  - month     — the calendar month containing today (default).
 *  - prev      — the previous calendar month.
 *  - custom    — from/to as typed (from ≤ to, at most 3 years).
 *
 * What each KPI filters by (never a creation timestamp):
 *  - new orders           → order receiving date (`received_date`)
 *  - production           → production registration date (`ready_date`, `work_date`)
 *  - customer deliveries  → actual delivery date (`delivered_at`)
 *  - full deliveries      → date of the delivery that completed the order (`delivered_on`)
 *  - cash in / out        → effective payment / movement date
 *  - recognised revenue   → delivery-based recognition (date of the last valid delivery)
 *  - expenses             → expense date
 * "Current state" KPIs (open, delayed, ready, balances, stock) are as of today
 * and are labelled as such: the period does not change them.
 */
export const RANGE_PRESETS = ["today", "week", "month", "prev", "custom"] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export const RANGE_LABELS: Record<RangePreset, string> = {
  today: "النهارده",
  week: "الأسبوع ده",
  month: "الشهر ده",
  prev: "الشهر اللي فات",
  custom: "فترة مخصوصة",
};

export type DashboardRange = { preset: RangePreset; from: string; to: string };

const MAX_CUSTOM_DAYS = 3 * 366;

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Saturday → Friday week containing `day`. */
export function weekRange(day: string): { from: string; to: string } {
  const dow = new Date(`${day}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday … 6 = Saturday
  const sinceSaturday = (dow + 1) % 7;
  const from = addDays(day, -sinceSaturday);
  return { from, to: addDays(from, 6) };
}

export function resolveRange(input: { range?: unknown; from?: unknown; to?: unknown }, today = todayDateString()): DashboardRange {
  const preset = typeof input.range === "string" && (RANGE_PRESETS as readonly string[]).includes(input.range) ? (input.range as RangePreset) : "month";
  switch (preset) {
    case "today":
      return { preset, from: today, to: today };
    case "week":
      return { preset, ...weekRange(today) };
    case "prev":
      return { preset, ...previousMonthRange(today) };
    case "custom": {
      const from = typeof input.from === "string" ? input.from : "";
      const to = typeof input.to === "string" ? input.to : "";
      if (isValidDateString(from) && isValidDateString(to) && from <= to && daysBetween(from, to) <= MAX_CUSTOM_DAYS) return { preset, from, to };
      return { preset: "month", ...monthRange(today) };
    }
    default:
      return { preset: "month", ...monthRange(today) };
  }
}

/** Query-string pairs that reproduce a range (the default month is omitted). */
export function rangeParams(r: DashboardRange): Record<string, string> {
  if (r.preset === "month") return {};
  if (r.preset === "custom") return { range: "custom", from: r.from, to: r.to };
  return { range: r.preset };
}

/** ["2026-07", …] — `count` months ending with the month containing `day`. */
export function monthsEndingAt(day: string, count: number): { month: string; from: string; to: string }[] {
  const [y, m] = day.split("-").map(Number) as [number, number];
  const out: { month: string; from: string; to: string }[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const first = d.toISOString().slice(0, 10);
    out.push({ month: first.slice(0, 7), ...monthRange(first) });
  }
  return out;
}

/** Cookie that keeps the last dashboard scope / period / work type (per device, 90 days). */
export const DASHBOARD_PREFS_COOKIE = "benuu_dash";
