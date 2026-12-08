import type { Metadata } from "next";
import Link from "next/link";
import { openCountAction } from "@/app/(app)/inventory/actions";
import { inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { MonthPicker } from "@/components/period/month-picker";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { todayDateString } from "@/lib/dates";
import { currentMonthKey, monthLabelAr, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { listInventoryCounts, listWarehouses } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "الجرد الشهري" };

/** «الجرد الشهري»: one saved report per month and warehouse; old reports stay for comparison. */
export default async function CountsPage(props: PageProps<"/inventory/counts">) {
  const user = await requirePermission("inventory:view");
  const sp = await props.searchParams;
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const [counts, warehouses] = await Promise.all([listInventoryCounts(prisma, user), listWarehouses(prisma)]);
  const canCount = hasPermission(user, "inventory:adjust");
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="الجرد الشهري" subtitle="الفرق مش بيغيّر المخزن لوحده — التسوية بتتسجل حركة واحدة بعد الموافقة" backHref="/inventory" backLabel="المخزن" />
      {typeof sp.error === "string" && sp.error && <p className="rounded-xl bg-danger-soft p-3 text-sm text-danger-ink">{sp.error}</p>}
      {canCount && (
        <section className="space-y-3 rounded-2xl border border-line bg-surface p-4">
          <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} recorded={counts.map((c) => c.month)} />
          <form action={openCountAction} className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="month" value={month.key} />
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-semibold">المخزن</span>
              <select name="warehouseId" className={inputClass}>
                <option value="">كل المخازن</option>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-semibold">تاريخ الجرد الفعلي</span>
              <input type="date" name="countDate" defaultValue={todayDateString()} max={todayDateString()} className={inputClass} />
            </label>
            <button className="h-11 rounded-xl bg-brand-solid px-4 font-semibold text-white">ابدأ / افتح جرد {month.label}</button>
          </form>
        </section>
      )}
      <ul className="space-y-2" data-testid="count-history">
        {counts.map((c) => (
          <li key={c.id}>
            <Link href={`/inventory/counts/${c.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface p-4 hover:bg-well">
              <span>
                <b className="font-display">{monthLabelAr(c.month)}</b> — {c.warehouse}
                <span className="ms-2 rounded-full bg-well px-2 py-0.5 text-xs">{c.status === "OPEN" ? "مفتوح" : "مقفول"}</span>
              </span>
              <span className="tabular text-sm text-graphite">
                اتعد {c.checked}/{c.total} · فروق {c.differences} · اتسوّى {c.adjusted}
              </span>
            </Link>
          </li>
        ))}
        {counts.length === 0 && <p className="text-sm text-graphite">مفيش جرد متسجل لسه.</p>}
      </ul>
    </div>
  );
}
