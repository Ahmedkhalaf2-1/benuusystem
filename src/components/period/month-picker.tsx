"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CalendarRange } from "lucide-react";
import { monthLabelAr } from "@/lib/period/month";

/**
 * Shared monthly period selector («الشهر الحالي / السابق / شهور مسجلة / شهر
 * مخصوص»). Writes `?month=YYYY-MM` (or current / previous); the server
 * resolves it with resolveMonth() — full calendar month, Cairo business dates.
 */
export function MonthPicker({ value, current, previous, recorded = [], param = "month", allowAll = false }: { value: string; current: string; previous: string; recorded?: string[]; param?: string; allowAll?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const go = (month: string) => {
    const p = new URLSearchParams(search.toString());
    // With «كل الفترات» the default is no month at all, so the current month is written explicitly.
    if (month === "" || (!allowAll && month === current)) p.delete(param);
    else p.set(param, month);
    p.delete("page");
    router.push(`${pathname}?${p.toString()}`);
  };
  const others = [...new Set(recorded)].filter((m) => m !== current && m !== previous).sort().reverse();
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="month-picker">
      <CalendarRange className="size-4 shrink-0 text-graphite" aria-hidden="true" />
      <select aria-label="الشهر" value={allowAll && value === "" ? "" : [current, previous, ...others].includes(value) ? value : "custom"} onChange={(e) => e.target.value !== "custom" && go(e.target.value)} className="h-10 rounded-xl border border-line bg-surface px-3 text-sm font-semibold">
        {allowAll && <option value="">كل الفترات</option>}
        <option value={current}>الشهر الحالي ({monthLabelAr(current)})</option>
        <option value={previous}>الشهر السابق ({monthLabelAr(previous)})</option>
        {others.map((m) => (
          <option key={m} value={m}>
            {monthLabelAr(m)}
          </option>
        ))}
        <option value="custom">شهر مخصوص…</option>
      </select>
      <input type="month" aria-label="شهر وسنة" value={value || current} max={current} onChange={(e) => e.target.value && go(e.target.value)} className="h-10 rounded-xl border border-line bg-surface px-2 text-sm" dir="ltr" />
    </div>
  );
}
