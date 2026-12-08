import type { Metadata } from "next";
import Link from "next/link";
import { MovementList } from "@/components/inventory/movement-list";
import { PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { MOVEMENT_LABELS, MOVEMENT_TYPES } from "@/lib/inventory/config";
import { cn } from "@/lib/utils";
import { MonthPicker } from "@/components/period/month-picker";
import { currentMonthKey, MONTH_RE, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { listMovements } from "@/server/services/inventory-service";

export const metadata: Metadata = { title: "حركات المخزن" };

/** The stock ledger: every movement, newest first, filterable. */
export default async function MovementsPage(props: PageProps<"/inventory/movements">) {
  const user = await requirePermission("inventory:view");
  const sp = await props.searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  // Shared month selector: ?month=YYYY-MM is the whole calendar month (movement business date).
  const month = MONTH_RE.test(str("month")) ? resolveMonth(str("month")) : null;
  const filters = { productId: str("productId"), type: str("type"), orderId: str("orderId"), from: month ? "" : str("from"), to: month ? "" : str("to"), month: month?.key ?? "" };
  const page = Math.max(1, Number(str("page") || "1") || 1);
  const result = await listMovements(prisma, user, { ...filters, ...(month ? { from: month.from, to: month.to } : {}), page });
  const link = (patch: Record<string, string>) => `/inventory/movements?${new URLSearchParams(Object.fromEntries(Object.entries({ ...filters, ...patch }).filter(([, v]) => v)))}`;
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="حركات المخزن" subtitle={`${result.total} حركة`} backHref="/inventory" backLabel="المخزن" />
      <MonthPicker value={month?.key ?? ""} current={currentMonthKey()} previous={previousMonthKey()} allowAll />
      <p className="text-xs text-graphite">الحركات حسب تاريخها في الفترة — الرصيد الحالي في صفحة المخزن.</p>
      <form action="/inventory/movements" className="flex flex-wrap items-end gap-2">
        {filters.productId && <input type="hidden" name="productId" value={filters.productId} />}
        {filters.type && <input type="hidden" name="type" value={filters.type} />}
        <label className="text-sm">
          من <input type="date" name="from" defaultValue={filters.from} className="h-10 rounded-xl border border-input bg-surface px-2" />
        </label>
        <label className="text-sm">
          لحد <input type="date" name="to" defaultValue={filters.to} className="h-10 rounded-xl border border-input bg-surface px-2" />
        </label>
        <button className="h-10 rounded-xl bg-panel px-4 text-sm font-semibold text-on-panel">عرض</button>
      </form>
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
        {[{ value: "", label: "الكل" }, ...MOVEMENT_TYPES.map((t) => ({ value: t, label: MOVEMENT_LABELS[t] }))].map((t) => (
          <Link key={t.value || "all"} href={link({ type: t.value, page: "" })} className={cn("inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-sm font-semibold", filters.type === t.value ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
            {t.label}
          </Link>
        ))}
      </div>
      <MovementList items={result.items} canReverse={hasPermission(user, "inventory:adjust")} />
      <Pagination page={result.page} pageCount={result.pageCount} basePath="/inventory/movements" params={Object.fromEntries(Object.entries(filters).filter(([, v]) => v))} />
    </div>
  );
}
