import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { dueText } from "@/components/ds/date-stamp";
import { ProductIcon } from "@/components/ds/order-cards";
import { ProductionTrack } from "@/components/ds/production-track";
import { formatDateAr } from "@/lib/dates";
import { formatMoneyString } from "@/lib/money";
import { formatNumber } from "@/lib/numbers";
import { formatOrderNumber, UNIT_LABELS } from "@/lib/orders/labels";
import { cn } from "@/lib/utils";
import type { OrderSummary } from "@/server/services/order-dto";
import { StatusBadge } from "./status-badge";
import { MoneyText } from "@/components/ds/money-text";

/**
 * An order on a list: product, who and what, status, deadline, production, and
 * money for those allowed — `order.money` is null (never sent) otherwise.
 */
export function OrderCard({ order, hideCustomer, showMoney = true, items }: { order: OrderSummary; hideCustomer?: boolean; showMoney?: boolean; items?: { label: string; quantity: number; department: string | null }[] }) {
  const money = showMoney ? order.money : null;
  const settled = money?.outstanding === "0.00";
  const prod = order.production ?? { ready: 0, delivered: 0 };
  const open = order.status === "NEW" || order.status === "IN_PROGRESS";
  const due = dueText(order.deliveryDate);
  return (
    <Link
      href={`/orders/${order.id}`}
      className={cn(
        "block rounded-2xl bg-surface p-4 border border-line transition-[transform,box-shadow] duration-200 hover:border-line-strong active:scale-[0.985]",
        order.overdue && "ring-1 ring-red/25",
      )}
    >
      <div className="flex items-start gap-3">
        <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-well text-violet">
          <ProductIcon productType={order.productType} className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          {/* The name owns the title line; status lives on its own row so long names never collide with it. */}
          <p className="truncate font-display text-[1.02rem] font-semibold">{hideCustomer ? order.title : order.customerName}</p>
          <p className="truncate text-sm text-graphite">
            {hideCustomer ? order.productType : order.title}{" "}
            <span dir="ltr" className="tabular text-xs text-graphite/80">
              {formatOrderNumber(order.number)}
            </span>
          </p>
          <div className="mt-2">
            <StatusBadge status={order.status} overdue={order.overdue} partlyDelivered={prod.delivered > 0 && order.status !== "COMPLETED"} />
          </div>
        </div>
      </div>

      {items && items.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="بنود الفاتورة">
          {items.map((it, i) => (
            <li key={i} className="inline-flex items-center gap-1 rounded-full bg-well px-2.5 py-1 text-xs">
              <b className="font-semibold">{it.label}</b>
              <span className="tabular text-graphite">× {formatNumber(it.quantity)}</span>
              {it.department && <span className="text-graphite">· {it.department}</span>}
            </li>
          ))}
        </ul>
      )}
      <ProductionTrack className="mt-3.5" required={order.quantity} ready={prod.ready} delivered={prod.delivered} />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
        <span className="text-graphite">
          <span className="block text-[0.7rem]">استلام {formatDateAr(order.receivedDate)}</span>
          جاهز <b className="tabular text-teal-ink">{formatNumber(prod.ready)}</b> · اتسلم <b className="tabular font-display text-sm text-ink">{formatNumber(prod.delivered)}</b> من{" "}
          {formatNumber(order.quantity)} {UNIT_LABELS[order.unit]}
        </span>
        <span
          className={cn(
            "inline-flex items-center gap-1 font-semibold",
            !open ? "text-graphite" : due.tone === "late" ? "text-red" : due.tone === "today" || due.tone === "soon" ? "text-amber-ink" : "text-graphite",
          )}
        >
          <CalendarDays className="size-3.5" aria-hidden="true" />
          {open ? due.text : formatDateAr(order.deliveryDate)}
        </span>
      </div>

      {money && (
        <dl className="mt-3 grid grid-cols-3 gap-1 rounded-2xl bg-well px-1 py-2 text-center">
          <div className="min-w-0">
            <dt className="text-[0.68rem] text-graphite">الإجمالي</dt>
            <dd className="tabular font-display text-sm leading-tight font-semibold"><MoneyText>{formatMoneyString(money.totalPrice)}</MoneyText></dd>
          </div>
          <div className="min-w-0 border-x border-hairline">
            <dt className="text-[0.68rem] text-graphite">المدفوع</dt>
            <dd className="tabular font-display text-sm leading-tight font-semibold text-green-ink"><MoneyText>{formatMoneyString(money.paid)}</MoneyText></dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.68rem] text-graphite">المتبقي</dt>
            <dd className={cn("tabular font-display text-sm leading-tight font-semibold", settled ? "text-graphite" : "text-violet")}><MoneyText>{formatMoneyString(money.outstanding)}</MoneyText></dd>
          </div>
        </dl>
      )}
    </Link>
  );
}
