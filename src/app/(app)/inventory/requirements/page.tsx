import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardCheck } from "lucide-react";
import { RequirementPurchase } from "@/components/inventory/requirement-actions";
import { PageHeader } from "@/components/page-header";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatOrderNumber } from "@/lib/orders/labels";
import { listOpenRequirements } from "@/server/services/inventory-service";

export const metadata: Metadata = { title: "احتياجات الخامات" };

/**
 * «الاحتياجات»: what open orders still need from inventory — required,
 * reserved from stock, consumed, on order from suppliers, still to buy.
 * Nothing here is hidden or netted against other orders.
 */
export default async function RequirementsPage() {
  const user = await requirePermission("inventory:view");
  const [rows, suppliers] = await Promise.all([listOpenRequirements(prisma, user), prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } })]);
  const canBuy = hasPermission(user, "procurement:manage");
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="احتياجات الأوردرات من المخزن" subtitle={`${rows.length} احتياج مفتوح`} backHref="/inventory" backLabel="المخزن" />
      {rows.length === 0 ? (
        <div className="flex flex-col items-center rounded-2xl border-2 border-dashed border-line-strong bg-surface px-6 py-12 text-center">
          <ClipboardCheck className="size-8 text-violet" aria-hidden="true" />
          <p className="mt-3 font-semibold">كل احتياجات الأوردرات متغطية</p>
        </div>
      ) : (
        <ul className="space-y-3" data-testid="requirements">
          {rows.map((r) => {
            const f = (v: string) => formatStock(decimalToMilli(v), r.product.unit);
            const short = decimalToMilli(r.toProcure) > 0n;
            return (
              <li key={r.id} className="rounded-2xl border border-line bg-surface p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">
                      <Link href={`/inventory/${r.product.id}`} className="hover:underline">
                        {r.product.name}
                      </Link>
                      {r.size && <span dir="ltr"> · {r.size}</span>}
                    </p>
                    <p className="text-sm text-graphite">
                      <Link href={`/orders/${r.order.id}`} className="font-semibold text-violet hover:underline">
                        {formatOrderNumber(r.order.number)}
                      </Link>{" "}
                      {r.order.customer.name} — {r.item} · {r.purpose === "MATERIAL" ? "خامة تشغيل" : "منتج للبيع"}
                    </p>
                  </div>
                  {short ? <span className="rounded-full bg-warning-soft px-2.5 py-0.5 text-xs font-semibold text-warning-ink">لسه يتشرى {f(r.toProcure)}</span> : <span className="rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-semibold text-success-ink">متغطي</span>}
                </div>
                <dl className="tabular mt-3 grid grid-cols-3 gap-2 text-center text-xs sm:grid-cols-6">
                  {[
                    ["مطلوب", r.required],
                    ["محجوز", r.reserved],
                    ["اتصرف", r.consumed],
                    ["في الطريق", r.onOrder],
                    ["اتستلم", r.received],
                    ["متاح دلوقتي", r.availableNow],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-xl bg-well p-2">
                      <dt className="text-graphite">{k}</dt>
                      <dd className="font-semibold">{f(v!)}</dd>
                    </div>
                  ))}
                </dl>
                {short && canBuy && (
                  <details className="mt-3">
                    <summary className="cursor-pointer text-sm font-semibold text-violet">اطلب شراء</summary>
                    <div className="mt-2">
                      <RequirementPurchase requirementId={r.id} productId={r.product.id} size={r.size} toProcure={r.toProcure} suppliers={suppliers} defaultSupplierId={r.product.defaultSupplierId} />
                    </div>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
