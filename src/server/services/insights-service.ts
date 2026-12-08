import type { Prisma } from "@/generated/prisma/client";
import { hasPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import { centsToDecimalString, toCents, type Cents } from "@/lib/money";
import { paidByOrderIds } from "@/server/repositories/order-repository";
import type { Actor } from "./actor";
import { orderScope } from "./order-access";
import { supplierTotals } from "./supplier-account-service";

/**
 * Lifetime statistics (never filtered by a reporting month) for customers and
 * suppliers. Quantities are kept per unit — pieces, meters, kilograms … are
 * never added together — and produced garments are counted once (the item's
 * «جاهز» count, not a sum of placements).
 */

export type UnitTotals = Record<string, string>;

function addUnit(map: Map<string, bigint>, unit: string, milli: bigint) {
  if (milli === 0n) return;
  map.set(unit, (map.get(unit) ?? 0n) + milli);
}
const toUnitTotals = (m: Map<string, bigint> | undefined): UnitTotals => Object.fromEntries([...(m ?? new Map())].map(([u, q]) => [u, milliToString(q)]));

export type CustomerStats = {
  orders: number;
  /** Money only for viewers who may see order prices. */
  lifetimeValue: string | null;
  paid: string | null;
  outstanding: string | null;
  /** Produced (ready) quantities per unit: PIECE, LINEAR_METER, SET, DOZEN, METER, or a sale unit (KG …). */
  produced: UnitTotals;
};

/**
 * Per customer: number of orders, lifetime invoice value, collected, current
 * outstanding and produced quantities by unit — only over the orders the
 * viewer may see (department-scoped staff never see other departments' orders).
 */
export async function customerStats(db: DbClient, actor: Actor, customerIds: string[]): Promise<Map<string, CustomerStats>> {
  const out = new Map<string, CustomerStats>();
  if (customerIds.length === 0 || !hasPermission(actor, "orders:view")) return out;
  const money = hasPermission(actor, "orders:view-prices");
  const where: Prisma.OrderWhereInput = { AND: [{ customerId: { in: customerIds }, archivedAt: null, status: { not: "CANCELLED" } }, orderScope(actor)] };
  const orders = await db.order.findMany({
    where,
    select: {
      id: true,
      customerId: true,
      unit: true,
      totalPrice: true,
      groups: { select: { id: true, quantity: true, pricingBasis: true, billableLengthMm: true, saleUnit: true, measuredQuantity: true, ready: { where: { voidedAt: null }, select: { quantity: true } } } },
    },
  });
  const paid = money ? await paidByOrderIds(db, orders.map((o) => o.id)) : new Map<string, Cents>();
  const acc = new Map<string, { n: number; value: Cents; paid: Cents; units: Map<string, bigint> }>();
  for (const o of orders) {
    const a = acc.get(o.customerId) ?? { n: 0, value: 0n, paid: 0n, units: new Map() };
    a.n += 1;
    a.value += toCents(o.totalPrice);
    a.paid += paid.get(o.id) ?? 0n;
    for (const g of o.groups) {
      const ready = g.ready.reduce((s, r) => s + r.quantity, 0);
      if (ready <= 0) continue;
      if (g.pricingBasis === "LINEAR_METER" && g.billableLengthMm && g.quantity > 0) {
        // Paper printing: meters printed = billable length × finished copies / copies.
        addUnit(a.units, "LINEAR_METER", (BigInt(g.billableLengthMm) * BigInt(Math.min(ready, g.quantity))) / BigInt(g.quantity));
      } else if (g.saleUnit && g.measuredQuantity !== null) {
        addUnit(a.units, g.saleUnit, ready > 0 ? decimalToMilli(g.measuredQuantity) : 0n);
      } else {
        addUnit(a.units, o.unit, BigInt(ready) * 1000n);
      }
    }
    acc.set(o.customerId, a);
  }
  for (const id of customerIds) {
    const a = acc.get(id);
    out.set(id, {
      orders: a?.n ?? 0,
      lifetimeValue: money ? centsToDecimalString(a?.value ?? 0n) : null,
      paid: money ? centsToDecimalString(a?.paid ?? 0n) : null,
      outstanding: money ? centsToDecimalString((a?.value ?? 0n) - (a?.paid ?? 0n) > 0n ? (a?.value ?? 0n) - (a?.paid ?? 0n) : 0n) : null,
      produced: toUnitTotals(a?.units),
    });
  }
  return out;
}

export type SupplierStats = {
  obligations: string;
  paid: string;
  outstanding: string;
  /** Settled share of all obligations, 0–100 (null when there are no obligations). */
  settledPercent: number | null;
  /** Lifetime supplied quantities per unit (stock receipts net of returns + manual order materials). */
  supplied: UnitTotals;
};

/** Per supplier: lifetime obligations / paid / outstanding, settled %, supplied quantities by unit. */
export async function supplierStats(db: DbClient, supplierIds: string[]): Promise<Map<string, SupplierStats>> {
  const out = new Map<string, SupplierStats>();
  if (supplierIds.length === 0) return out;
  const [totals, receipts, manual] = await Promise.all([
    supplierTotals(db, supplierIds),
    db.stockMovement.groupBy({ by: ["supplierId", "unit"], where: { supplierId: { in: supplierIds }, procurementId: { not: null }, type: { in: ["PURCHASE_RECEIPT", "RETURN"] } }, _sum: { quantity: true } }),
    db.orderCost.groupBy({ by: ["supplierId", "usageUnit"], where: { supplierId: { in: supplierIds }, voidedAt: null, isDraft: false, sourceType: null, usageQuantity: { not: null }, usageUnit: { not: null } }, _sum: { usageQuantity: true } }),
  ]);
  const units = new Map<string, Map<string, bigint>>();
  for (const r of receipts) if (r.supplierId) addUnit(units.get(r.supplierId) ?? units.set(r.supplierId, new Map()).get(r.supplierId)!, r.unit, decimalToMilli(r._sum.quantity ?? 0));
  for (const r of manual) if (r.supplierId && r.usageUnit) addUnit(units.get(r.supplierId) ?? units.set(r.supplierId, new Map()).get(r.supplierId)!, r.usageUnit, decimalToMilli(r._sum.usageQuantity ?? 0));
  for (const id of supplierIds) {
    const t = totals.get(id) ?? { obligations: 0n, paid: 0n, balance: 0n, credit: 0n };
    const settled = t.obligations - (t.balance > 0n ? t.balance : 0n);
    out.set(id, {
      obligations: centsToDecimalString(t.obligations),
      paid: centsToDecimalString(t.paid),
      outstanding: centsToDecimalString(t.balance > 0n ? t.balance : 0n),
      settledPercent: t.obligations > 0n ? Math.min(100, Number((settled * 10000n) / t.obligations) / 100) : null,
      supplied: toUnitTotals(units.get(id)),
    });
  }
  return out;
}
