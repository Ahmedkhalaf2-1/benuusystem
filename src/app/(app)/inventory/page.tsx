import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, Boxes, ClipboardCheck, ClipboardList, History, Plus, Printer, ShoppingCart, Warehouse } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { SearchBox } from "@/components/search-box";
import { buttonVariants } from "@/components/ui/button";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { AVAILABILITY_LABELS, CLASSIFICATION_LABELS, CLASSIFICATIONS, formatStock, decimalToMilli, type Availability, type Classification } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { cn } from "@/lib/utils";
import { listProducts } from "@/server/services/inventory-service";
import { listWarehouses } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "المخزن" };

/** «المخزن»: products, balances (on hand / reserved / available), low stock, open needs. */
export default async function InventoryPage(props: PageProps<"/inventory">) {
  const user = await requirePermission("inventory:view");
  const sp = await props.searchParams;
  const q = typeof sp.q === "string" ? sp.q : "";
  const classification = typeof sp.classification === "string" ? sp.classification : "";
  const low = sp.low === "1";
  const warehouseId = typeof sp.warehouse === "string" ? sp.warehouse : "";
  const [rows, warehouses] = await Promise.all([listProducts(prisma, user, { q, classification, low, inactive: sp.inactive === "1", warehouseId }), listWarehouses(prisma)]);
  const warehouse = warehouses.find((w) => w.id === warehouseId);
  const costs = hasPermission(user, "inventory:view-costs");
  const link = (patch: Record<string, string>) => `/inventory?${new URLSearchParams(Object.entries({ ...(q ? { q } : {}), ...(classification ? { classification } : {}), ...(low ? { low: "1" } : {}), ...(warehouseId ? { warehouse: warehouseId } : {}), ...patch }).filter(([, v]) => v))}`;
  const tabs = [
    ...(hasPermission(user, "inventory:receive") ? [{ href: "/inventory/purchases/new", label: "تسجيل شراء", icon: Plus }] : []),
    { href: "/inventory/equipment", label: "مخزون الطباعة", icon: Printer },
    { href: "/inventory/counts", label: "الجرد الشهري", icon: ClipboardCheck },
    { href: "/inventory/requirements", label: "الاحتياجات والطلبات", icon: ClipboardList },
    { href: "/inventory/purchases", label: "المشتريات والالتزامات", icon: ShoppingCart },
    { href: "/inventory/movements", label: "حركات المخزن", icon: History },
  ];
  return (
    <div className="space-y-4">
      <PageHeader
        title={warehouse?.name ?? "المخزن"}
        subtitle={`${rows.length} منتج`}
        action={
          hasPermission(user, "inventory:manage") && (
            <Link href={warehouseId ? `/inventory/new?warehouse=${warehouseId}` : "/inventory/new"} className={buttonVariants()}>
              <Plus className="size-5" aria-hidden="true" />
              منتج جديد
            </Link>
          )
        }
      />
      <nav className="flex flex-wrap gap-2">
        {tabs.map((t) => (
          <Link key={t.href} href={t.href} className="inline-flex h-10 items-center gap-2 rounded-full border border-line bg-surface px-4 text-sm font-semibold hover:bg-well">
            <t.icon className="size-4" aria-hidden="true" />
            {t.label}
          </Link>
        ))}
      </nav>
      <nav aria-label="المخازن" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0" data-testid="warehouse-tabs">
        {[{ id: "", name: "كل المخازن" }, ...warehouses].map((w) => (
          <Link key={w.id || "all"} href={link({ warehouse: w.id })} aria-current={warehouseId === w.id ? "true" : undefined} className={cn("inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl px-3.5 text-sm font-semibold", warehouseId === w.id ? "bg-violet-soft text-violet ring-2 ring-violet" : "border border-line bg-surface")}>
            <Warehouse className="size-4" aria-hidden="true" />
            {w.name}
          </Link>
        ))}
      </nav>
      <SearchBox action="/inventory" defaultValue={q} placeholder="دوّر باسم المنتج أو اللون أو القسم" hidden={{ classification: classification || undefined, low: low ? "1" : undefined, warehouse: warehouseId || undefined }} />
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
        {[{ value: "", label: "الكل" }, ...CLASSIFICATIONS.map((c) => ({ value: c, label: CLASSIFICATION_LABELS[c] }))].map((c) => (
          <Link key={c.value || "all"} href={link({ classification: c.value })} aria-current={classification === c.value ? "true" : undefined} className={cn("inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-sm font-semibold", classification === c.value ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
            {c.label}
          </Link>
        ))}
        <Link href={link({ low: low ? "" : "1" })} aria-current={low ? "true" : undefined} className={cn("inline-flex h-9 shrink-0 items-center gap-1 rounded-full px-3.5 text-sm font-semibold", low ? "bg-warning-soft text-warning-ink" : "border border-line bg-surface")}>
          <AlertTriangle className="size-4" aria-hidden="true" />
          أقل من الحد الأدنى
        </Link>
      </div>
      {rows.length === 0 ? (
        <div className="flex flex-col items-center rounded-2xl border-2 border-dashed border-line-strong bg-surface px-6 py-12 text-center">
          <Boxes className="size-8 text-violet" aria-hidden="true" />
          <p className="mt-3 font-semibold">مفيش منتجات بالبحث ده</p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="inventory-list">
          {rows.map((r) => (
            <li key={r.id}>
              <Link href={`/inventory/${r.id}`} className={cn("block rounded-2xl border bg-surface p-4 hover:bg-well", r.low ? "border-warning" : "border-line")}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-display font-semibold">{r.name}</p>
                    <p className="text-xs text-graphite">
                      {r.variant ? `${r.variant} · ` : ""}
                      {CLASSIFICATION_LABELS[r.classification as Classification]} · {AVAILABILITY_LABELS[r.availability as Availability]}
                      {r.category ? ` · ${r.category}` : ""}
                    </p>
                    <p className="text-xs text-graphite">
                      {r.department ?? "من غير قسم"}
                      {!warehouseId && r.warehouse ? ` · ${r.warehouse}` : ""}
                    </p>
                  </div>
                  {r.low && <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-semibold text-warning-ink">ناقص</span>}
                </div>
                <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
                  <div className="rounded-xl bg-well p-2">
                    <dt className="text-graphite">في المخزن</dt>
                    <dd className="tabular font-display text-sm font-semibold">{formatStock(decimalToMilli(r.onHand), r.unit)}</dd>
                  </div>
                  <div className="rounded-xl bg-well p-2">
                    <dt className="text-graphite">محجوز</dt>
                    <dd className="tabular font-display text-sm font-semibold">{formatStock(decimalToMilli(r.reserved), r.unit)}</dd>
                  </div>
                  <div className="rounded-xl bg-well p-2">
                    <dt className="text-graphite">متاح</dt>
                    <dd className="tabular font-display text-sm font-semibold">{formatStock(decimalToMilli(r.available), r.unit)}</dd>
                  </div>
                </dl>
                <p className="mt-2 text-xs text-graphite">
                  مطلوب لأوردرات مفتوحة: <b className="tabular text-ink">{formatStock(decimalToMilli(r.requiredOpen), r.unit)}</b>
                  {r.sizes.length > 0 && <> · مقاسات: <span dir="ltr">{r.sizes.join(" ")}</span></>}
                  {costs && r.value && <> · القيمة {formatMoneyString(r.value)}</>}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
