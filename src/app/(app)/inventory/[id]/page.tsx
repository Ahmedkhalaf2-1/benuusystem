import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { MovementList } from "@/components/inventory/movement-list";
import { ProductForm } from "@/components/inventory/product-form";
import { StockActions } from "@/components/inventory/stock-actions";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { listWarehouses } from "@/server/services/operations-inventory-service";
import { AVAILABILITY_LABELS, CLASSIFICATION_LABELS, decimalToMilli, formatStock, unitLabel, type Availability, type Classification } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { formatOrderNumber } from "@/lib/orders/labels";
import { getProduct, listMovements, listProcurements } from "@/server/services/inventory-service";

export const metadata: Metadata = { title: "منتج المخزن" };

export default async function ProductPage(props: PageProps<"/inventory/[id]">) {
  const user = await requirePermission("inventory:view");
  const { id } = await props.params;
  const product = await getProduct(prisma, user, id);
  if (!product) notFound();
  const [movements, purchases, suppliers, sizeOptions] = await Promise.all([
    listMovements(prisma, user, { productId: id }),
    listProcurements(prisma, user, {}),
    prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.optionValue.findMany({ where: { category: "SIZE", isActive: true }, orderBy: { sortOrder: "asc" }, select: { labelAr: true } }),
  ]);
  const mine = purchases.filter((p) => p.product.id === id && p.status !== "CANCELLED");
  const costs = hasPermission(user, "inventory:view-costs");
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title={product.name} subtitle={`${CLASSIFICATION_LABELS[product.classification as Classification]} · ${AVAILABILITY_LABELS[product.availability as Availability]} · بالـ${unitLabel(product.unit)}`} backHref="/inventory" backLabel="المخزن" />
      <section className="rounded-2xl border border-line bg-surface p-4" aria-labelledby="bal">
        <h2 id="bal" className="mb-3 font-display font-semibold">الرصيد{product.sizes.length > 0 ? " بالمقاس" : ""}</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="balances">
            <thead className="text-xs text-graphite">
              <tr className="[&>th]:px-2 [&>th]:py-1.5 [&>th]:text-start">
                {product.sizes.length > 0 && <th>المقاس</th>}
                <th>في المخزن</th>
                <th>محجوز لأوردرات</th>
                <th>متاح</th>
                {costs && <th>متوسط التكلفة</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {product.balances.map((b) => (
                <tr key={b.size || "all"} className="[&>td]:px-2 [&>td]:py-2">
                  {product.sizes.length > 0 && <td dir="ltr" className="text-start font-semibold">{b.size}</td>}
                  <td className="tabular">{formatStock(decimalToMilli(b.onHand), product.unit)}</td>
                  <td className="tabular">{formatStock(decimalToMilli(b.reserved), product.unit)}</td>
                  <td className="tabular font-semibold">{formatStock(decimalToMilli(b.available), product.unit)}</td>
                  {costs && <td className="tabular">{"avgCost" in b && b.avgCost ? formatMoneyString(b.avgCost) : "غير معروفة"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {product.minStock && <p className="mt-2 text-xs text-graphite">الحد الأدنى: {formatStock(decimalToMilli(product.minStock), product.unit)}</p>}
      </section>

      {product.requirements.length > 0 && (
        <section className="rounded-2xl border border-line bg-surface p-4">
          <h2 className="mb-3 font-display font-semibold">مطلوب لأوردرات مفتوحة</h2>
          <ul className="space-y-2 text-sm">
            {product.requirements.map((r) => (
              <li key={r.id} className="rounded-xl bg-well p-2.5">
                <Link href={`/orders/${r.order.id}`} className="font-semibold text-violet hover:underline">
                  {formatOrderNumber(r.order.number)} {r.order.code ? `(${r.order.code})` : ""} — {r.order.title}
                </Link>
                {r.size && <span dir="ltr"> · {r.size}</span>}
                <p className="tabular text-xs text-graphite">
                  مطلوب {r.required} · محجوز {r.reserved} · اتصرف {r.consumed} · في الطريق {r.onOrder} · لسه يتشرى {r.toProcure}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

      <StockActions
        productId={product.id}
        unitLabel={unitLabel(product.unit)}
        sizes={product.sizes}
        suppliers={suppliers}
        openPurchases={mine.map((p) => ({ id: p.id, label: `${p.supplier?.name ?? "مورد"} — طلب ${p.ordered}، استلم ${p.received}${p.size ? ` (${p.size})` : ""}` }))}
        can={{ receive: hasPermission(user, "inventory:receive"), adjust: hasPermission(user, "inventory:adjust"), procure: hasPermission(user, "procurement:manage"), opening: hasPermission(user, "inventory:adjust") }}
      />

      <section>
        <h2 className="mb-2 font-display font-semibold">آخر الحركات</h2>
        <MovementList items={movements.items} canReverse={hasPermission(user, "inventory:adjust")} showProduct={false} />
        {movements.total > movements.items.length && (
          <Link href={`/inventory/movements?productId=${id}`} className="mt-2 inline-block text-sm font-semibold text-violet">
            كل الحركات ({movements.total})
          </Link>
        )}
      </section>

      {hasPermission(user, "inventory:manage") && (
        <details className="rounded-2xl border border-line bg-surface">
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold [&::-webkit-details-marker]:hidden">تعديل بيانات المنتج</summary>
          <div className="p-2">
            <ProductForm initial={{ ...product, id: product.id, defaultSupplierId: product.defaultSupplier?.id ?? null }} sizeOptions={sizeOptions.map((s) => s.labelAr)} suppliers={suppliers} warehouses={await listWarehouses(prisma)} departments={await prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } })} canAddSize={hasPermission(user, "options:add")} />
          </div>
        </details>
      )}
    </div>
  );
}
