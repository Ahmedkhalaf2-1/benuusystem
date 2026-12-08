import type { Prisma } from "@/generated/prisma/client";
import { hasPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, todayDateString } from "@/lib/dates";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import { centsToDecimalString } from "@/lib/money";
import { itemLabel, OPEN_ORDER_STATUSES } from "@/lib/orders/labels";
import type { Actor } from "./actor";
import { requirementNumbers } from "./inventory-service";
import { orderScope } from "./order-access";
import { listOverdueReceivables } from "./receivables-alert-service";
import { supplierTotals } from "./supplier-account-service";

/**
 * «التنبيهات»: computed from the live records on every read — never stored —
 * so an alert disappears the moment its cause is fixed (no stale or duplicate
 * notifications). Each kind needs its own permission, order alerts only cover
 * orders the viewer may see, and every alert links to the screen that fixes it
 * (the target route checks access again).
 */

export type NotificationKind = "PRODUCTION_DELAY" | "DELIVERY_DELAY" | "STOCK_SHORTAGE" | "SUPPLIER_DUE" | "CUSTOMER_OVERDUE" | "COSTS_UNCLOSED";
export type Notification = {
  key: string;
  kind: NotificationKind;
  level: "danger" | "warning" | "info";
  title: string;
  href: string;
  details: { label: string; value: string }[];
};

export const NOTIFICATION_LABELS: Record<NotificationKind, string> = {
  PRODUCTION_DELAY: "إنتاج متأخر",
  DELIVERY_DELAY: "تسليم متأخر",
  STOCK_SHORTAGE: "نقص في المخزن",
  SUPPLIER_DUE: "مستحقات موردين",
  CUSTOMER_OVERDUE: "فلوس عملاء متأخرة",
  COSTS_UNCLOSED: "تكاليف مش مقفولة",
};

export async function listNotifications(db: DbClient, actor: Actor, today = todayDateString()): Promise<Notification[]> {
  const out: Notification[] = [];
  const seeOrders = hasPermission(actor, "orders:view");

  if (seeOrders) {
    const where: Prisma.OrderWhereInput = { AND: [{ status: { in: [...OPEN_ORDER_STATUSES] }, archivedAt: null, deliveryDate: { lt: dateFromString(today) } }, orderScope(actor)] };
    const late = await db.order.findMany({
      where,
      orderBy: { deliveryDate: "asc" },
      take: 50,
      select: {
        id: true, number: true, title: true, receivedDate: true, deliveryDate: true, customer: { select: { name: true } },
        groups: { select: { quantity: true, dependsOn: { select: { id: true } }, ready: { where: { voidedAt: null }, select: { quantity: true } }, deliveries: { where: { voidedAt: null }, select: { quantity: true } } } },
      },
    });
    for (const o of late) {
      // Physical garments: decoration items work on another item's garments and are not counted again.
      const own = o.groups.filter((g) => !g.dependsOn);
      const required = own.reduce((s, g) => s + g.quantity, 0);
      const produced = own.reduce((s, g) => s + Math.min(g.quantity, g.ready.reduce((a, r) => a + r.quantity, 0)), 0);
      const delivered = own.reduce((s, g) => s + g.deliveries.reduce((a, r) => a + r.quantity, 0), 0);
      const productionDone = produced >= required;
      out.push({
        key: `${productionDone ? "delivery" : "production"}:${o.id}`,
        kind: productionDone ? "DELIVERY_DELAY" : "PRODUCTION_DELAY",
        level: "danger",
        title: `${o.customer.name} — ${o.title}`,
        href: `/orders/${o.id}`,
        details: [
          { label: "استلام الأوردر", value: dateToString(o.receivedDate) },
          { label: "ميعاد التسليم", value: dateToString(o.deliveryDate) },
          { label: "حالة الإنتاج", value: productionDone ? "الإنتاج خلص" : produced > 0 ? "الإنتاج شغال" : "الإنتاج لسه مبدأش" },
          { label: "اتعمل", value: `${produced} من ${required}` },
          { label: "اتسلم", value: `${delivered}` },
          { label: "الباقي", value: `${Math.max(0, required - delivered)}` },
        ],
      });
    }
  }

  if (hasPermission(actor, "inventory:view")) {
    const reqs = await db.materialRequirement.findMany({
      where: { status: "OPEN", order: { archivedAt: null, status: { in: [...OPEN_ORDER_STATUSES] } } },
      select: { id: true, productId: true, sizeLabel: true, orderId: true, product: { select: { name: true, unit: true } }, orderGroup: { select: { position: true, name: true, department: { select: { name: true } } } }, order: { select: { number: true } } },
    });
    const nums = await requirementNumbers(db, reqs.map((r) => r.id));
    const balances = await db.stockBalance.findMany({ where: { productId: { in: [...new Set(reqs.map((r) => r.productId))] } } });
    for (const r of reqs) {
      const n = nums.get(r.id)!;
      const need = n.required - n.consumed - n.reserved;
      if (need <= 0n) continue;
      const b = balances.find((x) => x.productId === r.productId && x.sizeLabel === r.sizeLabel);
      const free = b ? decimalToMilli(b.onHand) - decimalToMilli(b.reserved) : 0n;
      const short = need - (free > 0n ? free : 0n) - n.onOrder;
      if (short <= 0n) continue;
      out.push({
        key: `stock:${r.id}`,
        kind: "STOCK_SHORTAGE",
        level: "warning",
        title: `${r.product.name}${r.sizeLabel ? ` مقاس ${r.sizeLabel}` : ""} — ناقص لأوردر ${r.order.number}`,
        href: `/inventory/${r.productId}`,
        details: [
          { label: "المطلوب", value: `${milliToString(need)} ${r.product.unit}` },
          { label: "المتاح", value: milliToString(free > 0n ? free : 0n) },
          { label: "الناقص", value: milliToString(short) },
          { label: "القسم", value: r.orderGroup.department?.name ?? "—" },
          { label: "البند", value: itemLabel(r.orderGroup.position, r.orderGroup.name) },
        ],
      });
    }
  }

  if (hasPermission(actor, "suppliers:view-balances")) {
    const totals = await supplierTotals(db);
    const owing = [...totals.entries()].filter(([, t]) => t.balance > 0n);
    if (owing.length > 0) {
      const names = new Map((await db.supplier.findMany({ where: { id: { in: owing.map(([id]) => id) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      for (const [id, t] of owing) {
        out.push({ key: `supplier:${id}`, kind: "SUPPLIER_DUE", level: "info", title: `${names.get(id) ?? "مورد"} — مستحق ${centsToDecimalString(t.balance)}`, href: `/suppliers/${id}`, details: [{ label: "إجمالي المستحق", value: centsToDecimalString(t.obligations) }, { label: "اتدفع", value: centsToDecimalString(t.paid) }, { label: "الباقي", value: centsToDecimalString(t.balance) }] });
      }
    }
  }

  // The existing rule: fully delivered and still unpaid ≥ 10 days after delivery.
  if (hasPermission(actor, "payments:view") && hasPermission(actor, "orders:view-prices") && seeOrders) {
    for (const r of await listOverdueReceivables(db, actor)) {
      out.push({
        key: `receivable:${r.orderId}`,
        kind: "CUSTOMER_OVERDUE",
        level: "danger",
        title: `${r.customerName} — ${r.title}`,
        href: `/orders/${r.orderId}`,
        details: [
          { label: "الإجمالي", value: r.total },
          { label: "اتحصّل", value: r.collected },
          { label: "الباقي", value: r.remaining },
          { label: "اتسلم بالكامل", value: r.fullDeliveryDate },
          { label: "أيام من التسليم", value: String(r.daysSinceDelivery) },
        ],
      });
    }
  }

  if (hasPermission(actor, "costs:view") && seeOrders) {
    const unclosed = await db.order.findMany({
      where: { AND: [{ status: "COMPLETED", archivedAt: null, OR: [{ costStatus: null }, { costStatus: { not: "CLOSED" } }] }, orderScope(actor)] },
      orderBy: { deliveredOn: "asc" },
      take: 50,
      select: { id: true, number: true, title: true, deliveredOn: true, costStatus: true, customer: { select: { name: true } } },
    });
    for (const o of unclosed) {
      out.push({ key: `costs:${o.id}`, kind: "COSTS_UNCLOSED", level: "warning", title: `${o.customer.name} — ${o.title}`, href: `/costs/orders/${o.id}`, details: [{ label: "اتسلم بالكامل", value: o.deliveredOn ? dateToString(o.deliveredOn) : "—" }, { label: "حالة التكاليف", value: o.costStatus === "NEEDS_REVIEW" ? "محتاجة مراجعة" : "مش مقفولة" }] });
    }
  }
  return out;
}
