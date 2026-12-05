import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { toCents, type Cents } from "@/lib/money";

/**
 * Next order number. Must run inside the order-creating transaction: the row
 * lock taken by UPDATE serializes concurrent creators, and a rollback also
 * rolls the counter back, so numbers stay unique AND gapless.
 */
export async function nextOrderNumber(tx: DbTransaction): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    UPDATE counters SET value = value + 1 WHERE key = 'order_number' RETURNING value`;
  const value = rows[0]?.value;
  if (value === undefined) throw new Error("order_number counter is missing (run migrations)");
  return value;
}

/** Locks the order row until the transaction ends (payments, edits, production, costs, work). Archived orders count as missing: nothing can be recorded on them. */
export async function lockOrder(tx: DbTransaction, orderId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM orders WHERE id = ${orderId}::uuid AND archived_at IS NULL FOR UPDATE`;
  return rows.length > 0;
}

/**
 * What the customer has paid toward one order and that still sits on it:
 * valid payments (cash, or settled from customer credit) − any excess that was
 * explicitly refunded or moved to customer credit (Phase 3). Never cached.
 */
export async function sumValidPayments(db: DbClient, orderId: string): Promise<Cents> {
  return (await paidByOrderIds(db, [orderId])).get(orderId) ?? 0n;
}

/** Net collected per order (see sumValidPayments), for list pages. */
export async function paidByOrderIds(db: DbClient, orderIds: string[]): Promise<Map<string, Cents>> {
  if (orderIds.length === 0) return new Map();
  const [rows, resolved] = await Promise.all([
    db.orderPayment.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds }, voidedAt: null },
      _sum: { amount: true },
    }),
    db.customerCreditEntry.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds }, voidedAt: null, kind: { in: ["FROM_ORDER", "REFUND"] } },
      _sum: { amount: true },
    }),
  ]);
  const out = new Map(rows.map((row) => [row.orderId, toCents(row._sum.amount)]));
  for (const r of resolved) if (r.orderId) out.set(r.orderId, (out.get(r.orderId) ?? 0n) - toCents(r._sum.amount));
  return out;
}
