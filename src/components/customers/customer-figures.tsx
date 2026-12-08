import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import type { CustomerStats } from "@/server/services/insights-service";

/** Lifetime value and produced quantities per unit (pieces and meters never added together). */
export function CustomerFigures({ s }: { s: CustomerStats }) {
  const produced = Object.entries(s.produced);
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-graphite" data-testid="customer-figures">
      {s.lifetimeValue !== null && (
        <span>
          إجمالي التعامل <b className="tabular text-ink">{formatMoneyString(s.lifetimeValue)}</b>
        </span>
      )}
      {produced.length > 0 ? (
        produced.map(([u, q]) => (
          <span key={u}>
            اتنتج <b className="tabular text-ink">{formatStock(decimalToMilli(q), u)}</b>
          </span>
        ))
      ) : (
        <span>لسه متنتجش حاجة</span>
      )}
    </p>
  );
}
