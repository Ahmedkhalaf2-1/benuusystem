import { monthRange, previousMonthRange, todayDateString } from "@/lib/dates";

/**
 * Shared monthly period («الفترة الشهرية»): a whole calendar month (leap years
 * included) on Africa/Cairo business dates. Movements are filtered by their
 * business date inside [from, to]; current balances are never "per month".
 */
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export type MonthPeriod = { key: string; from: string; to: string; label: string };

const AR_MONTH = new Intl.DateTimeFormat("ar-EG-u-nu-latn", { month: "long", year: "numeric", timeZone: "UTC" });

export function monthLabelAr(ym: string): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  return AR_MONTH.format(new Date(Date.UTC(y, m - 1, 15)));
}

export function currentMonthKey(today = todayDateString()): string {
  return today.slice(0, 7);
}

export function previousMonthKey(today = todayDateString()): string {
  return previousMonthRange(today).from.slice(0, 7);
}

/** "current" | "previous" | "YYYY-MM" → the month (defaults to the current month; future months are refused). */
export function resolveMonth(raw: string | null | undefined, today = todayDateString()): MonthPeriod {
  const cur = currentMonthKey(today);
  let key = raw === "previous" ? previousMonthKey(today) : raw && MONTH_RE.test(raw) ? raw : cur;
  if (key > cur) key = cur;
  const { from, to } = monthRange(`${key}-01`);
  return { key, from, to, label: monthLabelAr(key) };
}
