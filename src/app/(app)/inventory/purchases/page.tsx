import type { Metadata } from "next";
import Link from "next/link";
import { CancelPurchase, ReceivePurchase } from "@/components/inventory/purchase-actions";
import { PageHeader } from "@/components/page-header";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr } from "@/lib/dates";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { formatOrderNumber } from "@/lib/orders/labels";
import { cn } from "@/lib/utils";
import { listProcurements, supplierObligations } from "@/server/services/inventory-service";
import { listPurchases } from "@/server/services/operations-inventory-service";
import { MonthPicker } from "@/components/period/month-picker";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { Plus } from "lucide-react";
import { MoneyText } from "@/components/ds/money-text";

export const metadata: Metadata = { title: "المشتريات" };

const STATUS: Record<string, string> = { ORDERED: "مطلوب", PARTIAL: "استلام جزئي", RECEIVED: "اتستلم", CANCELLED: "ملغي" };

/**
 * Purchases and what we owe suppliers for RECEIVED goods (received × unit
 * price). Paying these through the treasury is part of the financial phase:
 * here the obligation is visible with its exact source.
 */
export default async function PurchasesPage(props: PageProps<"/inventory/purchases">) {
  const user = await requirePermission("inventory:view");
  const sp = await props.searchParams;
  const open = sp.open === "1";
  const costs = hasPermission(user, "inventory:view-costs");
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const departmentId = typeof sp.department === "string" ? sp.department : "";
  const [rows, obligations, history, departments, months] = await Promise.all([
    listProcurements(prisma, user, { open }),
    costs ? supplierObligations(prisma, user) : Promise.resolve(null),
    listPurchases(prisma, user, { from: month.from, to: month.to, departmentId }),
    prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
    prisma.$queryRaw<{ m: string }[]>`SELECT DISTINCT to_char(movement_date, 'YYYY-MM') AS m FROM stock_movements WHERE type = 'PURCHASE_RECEIPT' ORDER BY 1 DESC LIMIT 24`,
  ]);
  const monthTotal = history.reduce((s, h) => s + (h.total ? Number(h.total) : 0), 0);
  const canReceive = hasPermission(user, "inventory:receive");
  const canManage = hasPermission(user, "procurement:manage");
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader
        title="المشتريات"
        backHref="/inventory"
        backLabel="المخزن"
        action={
          canReceive && (
            <Link href="/inventory/purchases/new" className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-brand-solid px-4 font-semibold text-white">
              <Plus className="size-4" aria-hidden="true" />
              تسجيل شراء
            </Link>
          )
        }
      />
      <section className="space-y-3 rounded-2xl border border-line bg-surface p-4" data-testid="purchase-history">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display font-semibold">سجل المشتريات — {month.label}</h2>
          {costs && <span className="tabular text-sm font-semibold"><MoneyText>{formatMoneyString(monthTotal.toFixed(2))}</MoneyText></span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} recorded={months.map((m) => m.m)} />
          <form className="flex items-center gap-2">
            {typeof sp.month === "string" && <input type="hidden" name="month" value={sp.month} />}
            <select name="department" defaultValue={departmentId} aria-label="القسم" className="h-10 rounded-xl border border-line bg-surface px-3 text-sm">
              <option value="">كل الأقسام</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <button className="h-10 rounded-xl bg-well px-3 text-sm font-semibold">عرض</button>
          </form>
        </div>
        {history.length === 0 ? (
          <p className="text-sm text-graphite">مفيش مشتريات في الشهر ده.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-sm">
              <thead className="text-xs text-graphite">
                <tr className="[&>th]:px-2 [&>th]:py-1 [&>th]:text-start">
                  <th>التاريخ</th>
                  <th>المنتج</th>
                  <th>القسم</th>
                  <th>الكمية</th>
                  {costs && <th>سعر الوحدة</th>}
                  {costs && <th>الإجمالي</th>}
                  <th>المورد</th>
                  <th>الدفع</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {history.map((h) => (
                  <tr key={h.id} className="[&>td]:px-2 [&>td]:py-1.5">
                    <td className="tabular whitespace-nowrap">{formatDateAr(h.date)}</td>
                    <td className="font-semibold">
                      <Link href={`/inventory/${h.product.id}`}>{h.product.name}</Link>
                      {h.size && <span dir="ltr"> {h.size}</span>}
                    </td>
                    <td>{h.department?.name ?? "—"}</td>
                    <td className="tabular">{formatStock(decimalToMilli(h.quantity), h.unit)}</td>
                    {costs && <td className="tabular">{h.unitCost ? formatMoneyString(h.unitCost) : "—"}</td>}
                    {costs && <td className="tabular">{h.total ? formatMoneyString(h.total) : "—"}</td>}
                    <td>{h.supplier?.name ?? "—"}</td>
                    <td>{h.status === "PAID" ? "مدفوع" : h.status === "PARTIAL" ? "مدفوع جزئيًا" : "آجل"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {obligations && obligations.length > 0 && (
        <section className="rounded-2xl border border-line bg-surface p-4" data-testid="obligations">
          <h2 className="font-display font-semibold">مستحق للموردين عن مشتريات مخزن اتستلمت</h2>
          <p className="mb-2 text-xs text-graphite">الكمية المستلمة × سعر الطلب. تسجيل الدفع للمورد من الخزنة جاي في مرحلة الحسابات.</p>
          <ul className="divide-y divide-hairline text-sm">
            {obligations.map((o) => (
              <li key={o.supplier.id} className="flex justify-between py-2">
                <Link href={`/suppliers/${o.supplier.id}`} className="font-semibold hover:underline">
                  {o.supplier.name}
                </Link>
                <span className="tabular font-semibold">{formatMoneyString(o.amount)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex gap-2">
        <Link href="/inventory/purchases" className={cn("inline-flex h-9 items-center rounded-full px-3.5 text-sm font-semibold", !open ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
          الكل
        </Link>
        <Link href="/inventory/purchases?open=1" className={cn("inline-flex h-9 items-center rounded-full px-3.5 text-sm font-semibold", open ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
          لسه مستلمش
        </Link>
      </div>
      <ul className="space-y-3" data-testid="purchases">
        {rows.map((p) => {
          const f = (v: string) => formatStock(decimalToMilli(v), p.product.unit);
          return (
            <li key={p.id} className="rounded-2xl border border-line bg-surface p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-semibold">
                    {p.product.name}
                    {p.size && <span dir="ltr"> · {p.size}</span>} — {p.supplier?.name ?? "مورد"}
                  </p>
                  <p className="text-xs text-graphite">
                    {formatDateAr(p.createdAt)}
                    {p.order && (
                      <>
                        {" · "}
                        <Link href={`/orders/${p.order.id}`} className="font-semibold text-violet hover:underline">
                          {formatOrderNumber(p.order.number)}
                        </Link>
                      </>
                    )}
                  </p>
                </div>
                <span className="rounded-full bg-well px-2.5 py-0.5 text-xs font-semibold">{STATUS[p.status]}</span>
              </div>
              <p className="tabular mt-2 text-sm">
                مطلوب {f(p.ordered)} · اتستلم {f(p.received)} · باقي {f(p.remaining)}
                {"unitCost" in p && p.unitCost && (
                  <>
                    {" · "}سعر الوحدة {formatMoneyString(p.unitCost)} · مستحق <b>{formatMoneyString(p.obligation!)}</b>
                  </>
                )}
              </p>
              {(p.status === "ORDERED" || p.status === "PARTIAL") && (canReceive || canManage) && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm font-semibold text-violet">استلام / إلغاء</summary>
                  <div className="mt-2 space-y-3">
                    {canReceive && <ReceivePurchase procurementId={p.id} productId={p.product.id} remaining={p.remaining} />}
                    {canManage && <CancelPurchase procurementId={p.id} />}
                  </div>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
