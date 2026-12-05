import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { splitExact } from "@/lib/finance/exact-split";
import { centsToDecimalString, formatMoney, parseMoney, toCents, type Cents } from "@/lib/money";
import { itemLineCents } from "@/lib/orders/work-kinds";
import { lockOrder } from "@/server/repositories/order-repository";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { listDuplicateSuspects, listUnpostedInventorySources, type DuplicateSuspect, type UnpostedSource } from "./inventory-cost-posting";
import { canAccessOrder } from "./order-access";
import { openOrderForCost } from "./cost-review-service";

/**
 * Cost-closing review (Phase 3). Before an order's costs are closed, the
 * owner sees — and the close refuses while any BLOCKER remains:
 *  • inventory consumption that is not posted as a cost (unknown cost / never posted);
 *  • manual material costs that look like the same material already costed from
 *    inventory, not confirmed as a separate purchase;
 *  • shared order costs (no item, no department) on a multi-department order
 *    without an explicit allocation method;
 *  • purchases for the order still waiting for goods (ordered, not received).
 * WARNINGS (shown, not blocking): material requirements not fully consumed, drafts.
 */

export type ClosingReview = {
  blockers: {
    unposted: UnpostedSource[];
    duplicates: DuplicateSuspect[];
    unallocatedShared: { costId: string; description: string | null; amount: string }[];
    openPurchases: { procurementId: string; product: string; ordered: string; received: string }[];
  };
  warnings: { requirements: { product: string; required: string; consumed: string }[]; drafts: number };
  totals: { inventory: string; manual: string; draft: string; all: string };
  ok: boolean;
};

/** The order's items in more than one department → shared costs need an explicit split. */
async function departmentsOf(db: DbClient, orderId: string) {
  const items = await db.orderGroup.findMany({ where: { orderId }, select: { departmentId: true } });
  return new Set(items.map((i) => i.departmentId ?? "none"));
}

export async function getClosingReview(db: DbClient, actor: Actor, orderId: string): Promise<ClosingReview> {
  assertPermission(actor, "costs:view");
  if (!(await canAccessOrder(db, actor, orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const [unposted, duplicates, costs, depts, procurements, requirements] = await Promise.all([
    listUnpostedInventorySources(db, { orderId }),
    listDuplicateSuspects(db, orderId),
    db.orderCost.findMany({ where: { orderId, voidedAt: null }, select: { id: true, amount: true, isDraft: true, sourceType: true, orderGroupId: true, departmentId: true, allocationMethod: true, description: true } }),
    departmentsOf(db, orderId),
    db.procurement.findMany({ where: { orderId, status: "ORDERED" }, select: { id: true, orderedQty: true, product: { select: { name: true } }, receipts: { select: { quantity: true } } } }),
    db.materialRequirement.findMany({ where: { orderId, status: "OPEN" }, select: { id: true, required: true, product: { select: { name: true } }, movements: { where: { type: { in: ["CONSUMPTION", "POS_SALE", "REVERSAL", "RETURN"] } }, select: { quantity: true } } } }),
  ]);
  const shared = costs.filter((c) => !c.sourceType && !c.isDraft && !c.orderGroupId && !c.departmentId);
  const unallocatedShared = depts.size > 1 ? shared.filter((c) => !c.allocationMethod) : [];
  const openPurchases = procurements
    .map((p) => {
      const received = p.receipts.reduce((s, r) => s + Number(r.quantity.toString()), 0);
      return { procurementId: p.id, product: p.product.name, ordered: p.orderedQty.toString(), received: String(received) };
    })
    .filter((p) => Number(p.received) < Number(p.ordered));
  const reqWarnings = requirements
    .map((r) => ({ product: r.product.name, required: r.required.toString(), consumed: String(-r.movements.reduce((s, m) => s + Number(m.quantity.toString()), 0)) }))
    .filter((r) => Number(r.consumed) < Number(r.required));
  const sum = (f: (c: (typeof costs)[number]) => boolean) => costs.filter(f).reduce((s, c) => s + toCents(c.amount), 0n);
  const review: ClosingReview = {
    blockers: {
      unposted,
      duplicates,
      unallocatedShared: unallocatedShared.map((c) => ({ costId: c.id, description: c.description, amount: centsToDecimalString(toCents(c.amount)) })),
      openPurchases,
    },
    warnings: { requirements: reqWarnings, drafts: costs.filter((c) => c.isDraft).length },
    totals: {
      inventory: centsToDecimalString(sum((c) => c.sourceType !== null)),
      manual: centsToDecimalString(sum((c) => c.sourceType === null && !c.isDraft)),
      draft: centsToDecimalString(sum((c) => c.isDraft)),
      all: centsToDecimalString(sum(() => true)),
    },
    ok: false,
  };
  review.ok = unposted.length === 0 && duplicates.length === 0 && review.blockers.unallocatedShared.length === 0 && openPurchases.length === 0;
  return review;
}

/** Throws with every blocker (used by closeOrderCosts inside its transaction). */
export async function assertClosable(db: DbClient, actor: Actor, orderId: string) {
  const r = await getClosingReview(db, actor, orderId);
  if (r.ok) return;
  const lines: string[] = [];
  if (r.blockers.unposted.length) lines.push(`${r.blockers.unposted.length} حركة مخزن من غير تكلفة متسجلة (راجعها أو اعمل «ترحيل تكاليف المخزن»)`);
  if (r.blockers.duplicates.length) lines.push(`${r.blockers.duplicates.length} تكلفة خامة يدوي شبه تكلفة مخزن — أكّد إنها شراء منفصل أو ألغها`);
  if (r.blockers.unallocatedShared.length) lines.push(`${r.blockers.unallocatedShared.length} تكلفة مشتركة على الأوردر من غير طريقة توزيع على البنود`);
  if (r.blockers.openPurchases.length) lines.push(`${r.blockers.openPurchases.length} طلب شراء للأوردر لسه متستلمش`);
  throw new AppError("CONFLICT", `مينفعش تقفل التكاليف: ${lines.join(" — ")}`, { fieldErrors: { _form: lines } });
}

// ───────────────────────────── Shared costs & duplicates ─────────────────────────────

const allocationSchema = z.object({
  costId: z.uuid(),
  method: z.enum(["ITEM_VALUE", "EQUAL_ITEMS", "MANUAL"], { error: "اختار طريقة التوزيع" }),
  /** MANUAL: amount per order item (must add up to the cost exactly). */
  manual: z.record(z.string(), z.string()).optional(),
});

/**
 * Sets how a SHARED order cost (transport…) is split over the order's items,
 * for department results. Stored as an exact snapshot (Σ = the cost); a new
 * split replaces the previous one, which is kept for history. Only while the
 * order's costs are open.
 */
export async function setSharedCostAllocation(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "costs:record");
  const parsed = allocationSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "راجع التوزيع", { fieldErrors: { method: [parsed.error.issues[0]?.message ?? "اختار طريقة التوزيع"] } });
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const cost = await tx.orderCost.findUnique({ where: { id: input.costId }, select: { id: true, orderId: true, amount: true, sourceType: true, orderGroupId: true, departmentId: true, voidedAt: true } });
    if (!cost || cost.voidedAt) throw new AppError("NOT_FOUND", "التكلفة مش موجودة");
    await openOrderForCost(tx, actor, cost.orderId);
    if (cost.sourceType || cost.orderGroupId || cost.departmentId) throw new AppError("CONFLICT", "التكلفة دي مش مشتركة — متسجلة على بند أو قسم بعينه");
    const items = await tx.orderGroup.findMany({ where: { orderId: cost.orderId }, orderBy: { position: "asc" }, select: { id: true, position: true, departmentId: true, quantity: true, unitPrice: true, pricingBasis: true, billableLengthMm: true, measuredQuantity: true } });
    const amount = toCents(cost.amount);
    let parts: Cents[] | null;
    if (input.method === "MANUAL") {
      parts = items.map((i) => {
        const v = parseMoney(input.manual?.[i.id] ?? "0");
        if (v === null || v < 0n) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`manual.${i.id}`]: ["اكتب مبلغ صحيح"] } });
        return v;
      });
      const total = parts.reduce((s, p) => s + p, 0n);
      if (total !== amount) throw new AppError("VALIDATION_ERROR", `مجموع التوزيع (${formatMoney(total)}) لازم يساوي التكلفة (${formatMoney(amount)})`, { fieldErrors: { manual: ["المجموع لازم يساوي التكلفة"] } });
    } else if (input.method === "EQUAL_ITEMS") {
      parts = splitExact(amount, items.map(() => 1n));
    } else {
      parts = splitExact(amount, items.map((i) => itemLineCents({ quantity: i.quantity, unitPriceCents: i.unitPrice === null ? null : toCents(i.unitPrice), pricingBasis: i.pricingBasis, billableLengthMm: i.billableLengthMm, measuredQuantity: i.measuredQuantity }) ?? 0n));
      if (!parts) throw new AppError("VALIDATION_ERROR", "البنود مالهاش أسعار — اختار «بالتساوي» أو «يدوي»", { fieldErrors: { method: ["مفيش أسعار بنود"] } });
    }
    await tx.orderCostAllocation.updateMany({ where: { orderCostId: cost.id, voidedAt: null }, data: { voidedAt: new Date() } });
    const rows = items.map((i, k) => ({ orderCostId: cost.id, orderGroupId: i.id, departmentId: i.departmentId, amount: centsToDecimalString(parts![k]!), method: input.method, setById: actor.id })).filter((r) => r.amount !== "0.00");
    await tx.orderCostAllocation.createMany({ data: rows });
    await tx.orderCost.update({ where: { id: cost.id }, data: { allocationMethod: input.method } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.COST_ALLOCATION_SET, entityType: "OrderCost", entityId: cost.id, metadata: { orderId: cost.orderId, method: input.method, parts: rows.map((r) => ({ orderGroupId: r.orderGroupId, amount: r.amount })) } });
    return { orderId: cost.orderId };
  });
}

/**
 * «دي شراء منفصل»: confirms a manual material cost that looks like inventory
 * material of the same item is a real, separate cost (audited with the reason).
 */
export async function confirmNotDuplicate(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "costs:record");
  const input = z.object({ costId: z.uuid(), reason: z.string().trim().min(3, "اكتب ليه دي تكلفة منفصلة").max(300) }).safeParse(payload);
  if (!input.success) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { reason: ["اكتب ليه دي تكلفة منفصلة"] } });
  return db.$transaction(async (tx) => {
    const cost = await tx.orderCost.findUnique({ where: { id: input.data.costId }, select: { orderId: true, sourceType: true } });
    if (!cost || cost.sourceType) throw new AppError("NOT_FOUND", "التكلفة مش موجودة");
    if (!(await lockOrder(tx, cost.orderId))) throw new AppError("NOT_FOUND");
    await openOrderForCost(tx, actor, cost.orderId);
    await tx.orderCost.update({ where: { id: input.data.costId }, data: { duplicateConfirmedAt: new Date() } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.COST_DUPLICATE_CONFIRMED, entityType: "OrderCost", entityId: input.data.costId, metadata: { orderId: cost.orderId, reason: input.data.reason } });
    return { orderId: cost.orderId };
  });
}
