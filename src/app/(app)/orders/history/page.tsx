import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { MonthPicker } from "@/components/period/month-picker";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { formatDateAr } from "@/lib/dates";
import { prisma } from "@/lib/db/prisma";
import { formatNumber } from "@/lib/numbers";
import { formatOrderNumber } from "@/lib/orders/labels";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { cn } from "@/lib/utils";
import { listHistory } from "@/server/services/history-service";

export const metadata: Metadata = { title: "سجل الإنتاج والتسليم" };

/** Month history of finished garments («جاهز») or customer deliveries, per the viewer's permissions. */
export default async function OrdersHistoryPage(props: PageProps<"/orders/history">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const canProduction = hasPermission(user, "production:view");
  const canDelivery = hasPermission(user, "deliveries:view");
  if (!canProduction && !canDelivery) redirect("/no-access");
  const kind = sp.kind === "delivery" && canDelivery ? "delivery" : canProduction ? "production" : "delivery";
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const { rows, total } = await listHistory(prisma, user, kind, month);
  const tab = (k: "production" | "delivery", label: string, allowed: boolean) =>
    allowed && (
      <Link href={`/orders/history?kind=${k}&month=${month.key}`} aria-current={kind === k ? "true" : undefined} className={cn("inline-flex h-10 items-center rounded-full px-4 text-sm font-semibold", kind === k ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
        {label}
      </Link>
    );
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="سجل الإنتاج والتسليم" subtitle={`${month.label} — ${formatNumber(total)} قطعة ${kind === "production" ? "اتنتجت (جاهز)" : "اتسلمت للعميل"}`} backHref="/orders" backLabel="الأوردرات" />
      <div className="flex flex-wrap items-center gap-2">
        {tab("production", "الإنتاج", canProduction)}
        {tab("delivery", "التسليم", canDelivery)}
        <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} />
      </div>
      <ul className="divide-y divide-hairline overflow-hidden rounded-2xl border border-line bg-surface" data-testid="history-list">
        {rows.map((r) => (
          <li key={r.id} className={cn("flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm", r.voided && "opacity-50 line-through")}>
            <span className="min-w-0">
              <Link href={`/orders/${r.orderId}`} className="font-semibold hover:underline">{r.customer} — {r.title}</Link>
              <span dir="ltr" className="tabular ms-1 text-xs text-graphite">{formatOrderNumber(r.number)}</span>
              <span className="block text-xs text-graphite">{r.item}{r.size && ` · مقاس ${r.size}`} · {r.by}</span>
            </span>
            <span className="text-end">
              <b className="tabular">{formatNumber(r.quantity)}</b>
              <span className="block text-xs text-graphite">{formatDateAr(r.date)}</span>
            </span>
          </li>
        ))}
        {rows.length === 0 && <li className="px-4 py-6 text-center text-sm text-graphite">مفيش سجلات في الشهر ده.</li>}
      </ul>
    </div>
  );
}
