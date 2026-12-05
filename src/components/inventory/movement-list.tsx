import Link from "next/link";
import { formatDateAr } from "@/lib/dates";
import { decimalToMilli, formatStock, MOVEMENT_LABELS } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { formatOrderNumber } from "@/lib/orders/labels";
import { cn } from "@/lib/utils";
import type { listMovements } from "@/server/services/inventory-service";
import { ReverseMovement } from "./reverse-button";

type Item = Awaited<ReturnType<typeof listMovements>>["items"][number];

/** Ledger rows (newest first). Costs appear only when the server included them. */
export function MovementList({ items, canReverse, showProduct = true }: { items: Item[]; canReverse: boolean; showProduct?: boolean }) {
  if (items.length === 0) return <p className="rounded-2xl bg-well p-4 text-sm text-graphite">مفيش حركات.</p>;
  return (
    <ul className="divide-y divide-hairline rounded-2xl border border-line bg-surface" data-testid="movement-list">
      {items.map((m) => {
        const q = decimalToMilli(m.quantity);
        return (
          <li key={m.id} className="flex flex-wrap items-start justify-between gap-3 p-3.5">
            <div className="min-w-0 space-y-0.5">
              <p className="font-semibold">
                {MOVEMENT_LABELS[m.type]}
                {showProduct && (
                  <>
                    {" · "}
                    <Link href={`/inventory/${m.product.id}`} className="hover:underline">
                      {m.product.name}
                    </Link>
                  </>
                )}
                {m.size && <span dir="ltr"> · {m.size}</span>}
              </p>
              <p className="text-xs text-graphite">
                {formatDateAr(m.date)} · {m.by}
                {m.order && (
                  <>
                    {" · "}
                    <Link href={`/orders/${m.order.id}`} className="font-semibold text-violet hover:underline">
                      {formatOrderNumber(m.order.number)}
                    </Link>
                  </>
                )}
                {m.supplier && <> · {m.supplier.name}</>}
                {m.fromDelivery && <> · من تسليم</>}
              </p>
              {m.notes && <p className="text-xs">{m.notes}</p>}
              {m.reversed && <p className="text-xs font-semibold text-red">اتلغت بحركة عكسية</p>}
              {canReverse && !m.reversed && m.type !== "REVERSAL" && !m.fromDelivery && <ReverseMovement movementId={m.id} />}
            </div>
            <div className="text-end">
              <p className={cn("tabular font-display font-semibold", q < 0n ? "text-red" : "text-success-ink")} dir="ltr">
                {q > 0n ? "+" : ""}
                {formatStock(q, m.unit)}
              </p>
              {"totalCost" in m && m.totalCost && <p className="tabular text-xs text-graphite">{formatMoneyString(m.totalCost)}</p>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
