import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { SearchBox } from "@/components/search-box";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { isAppError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { searchInventory, type InventoryRow } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "رصيد المخزن" };

/**
 * Read-only stock search in the viewer's scope: inventory users see every
 * product; department members only their departments' products — no costs,
 * no inventory operations.
 */
export default async function StockSearchPage(props: PageProps<"/inventory/stock">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const q = typeof sp.q === "string" ? sp.q : "";
  let rows: InventoryRow[];
  try {
    rows = await searchInventory(prisma, user, { q });
  } catch (error) {
    if (isAppError(error) && error.code === "FORBIDDEN") redirect("/no-access");
    throw error;
  }
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="رصيد المخزن" subtitle="المسجل والمحجوز والمتاح — حسب الأقسام المسموحة لك" />
      <SearchBox action="/inventory/stock" defaultValue={q} placeholder="دوّر باسم المنتج أو اللون" />
      <ul className="grid gap-3 sm:grid-cols-2" data-testid="scoped-stock">
        {rows.map((r) => (
          <li key={r.id} className={cn("rounded-2xl border bg-surface p-4", r.low ? "border-warning" : "border-line")}>
            <p className="font-display font-semibold">
              {r.name}
              {r.variant && <span className="text-graphite"> · {r.variant}</span>}
            </p>
            <p className="text-xs text-graphite">
              {r.department?.name ?? "من غير قسم"}
              {r.warehouse && ` · ${r.warehouse.name}`}
            </p>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
              {[
                ["المسجل", r.onHand],
                ["محجوز", r.reserved],
                ["متاح", r.available],
              ].map(([k, v]) => (
                <div key={k} className="rounded-xl bg-well p-2">
                  <dt className="text-graphite">{k}</dt>
                  <dd className="tabular font-display text-sm font-semibold">{formatStock(decimalToMilli(v!), r.unit)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
        {rows.length === 0 && <p className="text-sm text-graphite">مفيش منتجات بالبحث ده.</p>}
      </ul>
    </div>
  );
}
