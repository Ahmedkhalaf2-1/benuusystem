import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission } from "@/lib/auth/permissions";
import { centsToDecimalString, toCents, type Cents } from "@/lib/money";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";

/**
 * Inventory → order cost posting (Phase 3).
 *
 * Every costed stock movement that changes what an ORDER consumed is posted
 * once into `order_costs` with source = ("INVENTORY_MOVEMENT", movement id):
 *
 *   CONSUMPTION / POS_SALE of an order          +  the movement's own total cost
 *   REVERSAL of one of those                    −  exactly what the original posted
 *   RETURN from the customer into stock         −  the return's total cost
 *
 * The unique (source_type, source_id) pair makes a second posting impossible,
 * even when two requests race. Costs use the cost stored on the movement (the
 * moving average of THAT day): later purchases never change them. These rows
 * have no supplier: what is owed to the supplier is the purchase RECEIPT
 * (see supplier-account-service), so the cost is never a second payable.
 */
export const INVENTORY_SOURCE = "INVENTORY_MOVEMENT";

type MovementForPosting = {
  id: string;
  type: string;
  quantity: { toString(): string };
  unit: string;
  movementDate: Date;
  totalCost: { toString(): string } | null;
  orderId: string | null;
  orderGroupId: string | null;
  procurementId: string | null;
  reversalOfId: string | null;
  createdAt: Date;
  product: { name: string };
  orderGroup: { departmentId: string | null } | null;
  reversalOf: { type: string } | null;
};

const SELECT = {
  id: true, type: true, quantity: true, unit: true, movementDate: true, totalCost: true, orderId: true, orderGroupId: true,
  procurementId: true, reversalOfId: true, createdAt: true, product: { select: { name: true } }, orderGroup: { select: { departmentId: true } }, reversalOf: { select: { type: true } },
} as const;

/** Does this movement change an order's material cost at all (costed or not)? */
export function affectsOrderCost(m: Pick<MovementForPosting, "type" | "orderId" | "quantity" | "procurementId" | "reversalOf">): boolean {
  if (!m.orderId) return false;
  if (m.type === "CONSUMPTION" || m.type === "POS_SALE") return true;
  if (m.type === "REVERSAL") return m.reversalOf?.type === "CONSUMPTION" || m.reversalOf?.type === "POS_SALE";
  // A customer return into stock (not a return to the supplier, which belongs to a purchase).
  if (m.type === "RETURN") return !m.procurementId && !m.quantity.toString().startsWith("-");
  return false;
}

/** The signed cost to post, or null when it cannot be known (flagged for review, never guessed). */
async function amountFor(db: DbClient, m: MovementForPosting): Promise<Cents | null> {
  if (m.type === "REVERSAL") {
    // Exactly cancel what the original posted (not today's average).
    const original = await db.orderCost.findUnique({ where: { sourceType_sourceId: { sourceType: INVENTORY_SOURCE, sourceId: m.reversalOfId! } }, select: { amount: true } });
    return original ? -toCents(original.amount) : null;
  }
  if (m.totalCost === null) return null;
  const total = toCents(m.totalCost);
  return m.type === "RETURN" ? -total : total;
}

/**
 * Posts one movement's cost (inside the caller's transaction). Safe to call
 * any number of times: a movement already posted is left alone.
 */
export async function postInventoryCost(tx: DbTransaction, actorId: string, movementId: string): Promise<{ posted: boolean; reason?: "not-order-cost" | "unknown-cost" | "already-posted" | "zero" }> {
  const m = await tx.stockMovement.findUnique({ where: { id: movementId }, select: SELECT });
  if (!m || !affectsOrderCost(m)) return { posted: false, reason: "not-order-cost" };
  const exists = await tx.orderCost.findUnique({ where: { sourceType_sourceId: { sourceType: INVENTORY_SOURCE, sourceId: m.id } }, select: { id: true } });
  if (exists) return { posted: false, reason: "already-posted" };
  const amount = await amountFor(tx, m);
  if (amount === null) return { posted: false, reason: "unknown-cost" };
  if (amount === 0n) return { posted: false, reason: "zero" };
  const qty = decimalToMilli(m.quantity);
  const created = await tx.orderCost.createMany({
    data: [{
      orderId: m.orderId!,
      orderGroupId: m.orderGroupId,
      departmentId: m.orderGroup?.departmentId ?? null,
      category: "MATERIALS",
      description: `من المخزن: ${m.product.name}`,
      materialName: m.product.name,
      usageQuantity: milliToString(qty < 0n ? -qty : qty),
      usageUnit: m.unit,
      amount: centsToDecimalString(amount),
      costDate: m.movementDate,
      isDraft: false,
      postedAt: new Date(),
      sourceType: INVENTORY_SOURCE,
      sourceId: m.id,
      notes: `تكلفة مخزن (${m.type})`,
      idempotencyKey: crypto.randomUUID(),
      recordedById: actorId,
    }],
    // ON CONFLICT DO NOTHING: a concurrent twin posting can never duplicate it (nor abort the transaction).
    skipDuplicates: true,
  });
  if (created.count === 0) return { posted: false, reason: "already-posted" };
  // Something was recorded on the order's costs.
  await tx.order.updateMany({ where: { id: m.orderId!, OR: [{ costStatus: "PENDING" }, { costStatus: null }] }, data: { costStatus: "IN_PROGRESS", costVersion: { increment: 1 } } });
  await recordAudit(tx, {
    userId: actorId,
    action: AUDIT_ACTIONS.INVENTORY_COST_POSTED,
    entityType: "StockMovement",
    entityId: m.id,
    metadata: { orderId: m.orderId, orderGroupId: m.orderGroupId, type: m.type, amount: centsToDecimalString(amount) },
  });
  return { posted: true };
}

export type UnpostedSource = { movementId: string; orderId: string; orderNumber: number; type: string; product: string; date: string; reason: "unknown-cost" | "missing" };

/** Movements that change an order's cost but have no posted cost (unknown cost, or never posted). */
export async function listUnpostedInventorySources(db: DbClient, opts: { orderId?: string } = {}): Promise<UnpostedSource[]> {
  const moves = await db.stockMovement.findMany({
    where: {
      orderId: opts.orderId ?? { not: null },
      OR: [{ type: { in: ["CONSUMPTION", "POS_SALE", "RETURN"] } }, { type: "REVERSAL", reversalOf: { type: { in: ["CONSUMPTION", "POS_SALE"] } } }],
    },
    select: { ...SELECT, order: { select: { number: true } } },
  });
  const relevant = moves.filter(affectsOrderCost);
  if (relevant.length === 0) return [];
  const posted = new Set(
    (await db.orderCost.findMany({ where: { sourceType: INVENTORY_SOURCE, sourceId: { in: relevant.map((m) => m.id) } }, select: { sourceId: true } })).map((c) => c.sourceId),
  );
  return relevant
    .filter((m) => !posted.has(m.id))
    .map((m) => ({ movementId: m.id, orderId: m.orderId!, orderNumber: m.order?.number ?? 0, type: m.type, product: m.product.name, date: m.movementDate.toISOString().slice(0, 10), reason: m.totalCost === null && m.type !== "REVERSAL" ? "unknown-cost" : "missing" }));
}

/**
 * Reconciliation / backfill: posts every valid unposted inventory cost (owner).
 * Idempotent — running it again posts nothing. Movements with an unknown cost
 * are returned for review instead of being guessed.
 */
export async function backfillInventoryCosts(db: PrismaClient, actor: Actor): Promise<{ posted: number; needsReview: UnpostedSource[] }> {
  assertPermission(actor, "costs:close");
  const pending = await listUnpostedInventorySources(db);
  let posted = 0;
  // Originals before their reversals (a reversal posts the negative of its original).
  const order = (t: string) => (t === "REVERSAL" ? 1 : 0);
  for (const p of [...pending].sort((a, b) => order(a.type) - order(b.type))) {
    const r = await db.$transaction((tx) => postInventoryCost(tx, actor.id, p.movementId));
    if (r.posted) posted += 1;
  }
  return { posted, needsReview: await listUnpostedInventorySources(db) };
}

export type DuplicateSuspect = { costId: string; orderId: string; orderGroupId: string | null; materialName: string | null; amount: string };

/**
 * Manual material costs that may describe material ALREADY costed from
 * inventory on the same order item (or with the same material name), and that
 * nobody confirmed as a separate purchase. They block closing the order's costs.
 */
export async function listDuplicateSuspects(db: DbClient, orderId: string): Promise<DuplicateSuspect[]> {
  const costs = await db.orderCost.findMany({
    where: { orderId, voidedAt: null, category: { in: ["MATERIALS", "PACKAGING"] } },
    select: { id: true, orderGroupId: true, materialName: true, sourceType: true, duplicateConfirmedAt: true, amount: true },
  });
  const inventory = costs.filter((c) => c.sourceType === INVENTORY_SOURCE);
  if (inventory.length === 0) return [];
  const norm = (s: string | null) => (s ?? "").trim().toLowerCase();
  return costs
    .filter((c) => c.sourceType === null && c.duplicateConfirmedAt === null)
    .filter((c) => inventory.some((i) => (c.orderGroupId && i.orderGroupId === c.orderGroupId) || (c.materialName && norm(i.materialName) === norm(c.materialName))))
    .map((c) => ({ costId: c.id, orderId, orderGroupId: c.orderGroupId, materialName: c.materialName, amount: centsToDecimalString(toCents(c.amount)) }));
}
