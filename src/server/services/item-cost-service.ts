import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { CostCategory } from "@/generated/prisma/enums";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, isValidDateString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { COST_CATEGORIES } from "@/lib/finance/labels";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import { centsToDecimalString, MAX_CENTS, parseMoney, toCents, type Cents } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { itemLabel } from "@/lib/orders/labels";
import { itemLineCents } from "@/lib/orders/work-kinds";
import { lockOrder } from "@/server/repositories/order-repository";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { costFrom, insertProcurement, postMovement, qtyFor } from "./inventory-service";
import { INVENTORY_SOURCE } from "./inventory-cost-posting";
import { laborCostByOrderItems } from "./labor-service";
import { canAccessOrder } from "./order-access";
import { assertOrderPeriodOpen, assertPeriodOpen } from "./period-lock";

/**
 * Phase 2 — independent cost closing per invoice item («قفل تكاليف البند»).
 *
 *  - Every item shows its own materials (from the stock ledger and manual
 *    material costs), labour, direct expenses, selling price, gross profit and
 *    margin. Costs are always READ from the one cost ledger (order_costs +
 *    allocated labour): nothing is counted twice.
 *  - An item closes on its own (drafts of that item are posted once). When
 *    every item is closed and no shared draft is left, the order's cost status
 *    becomes CLOSED, exactly as the order-level close did — old closed orders
 *    count as closed per item (migration backfill).
 *  - After closing, extra costs are ADJUSTMENT rows (posted, audited, dated in
 *    an open period); booked rows are never changed.
 */

export const ADJUSTMENT_SOURCE = "ITEM_ADJUSTMENT";
const LABOR_CATEGORIES: CostCategory[] = ["OUTSOURCED_LABOR", "EMBROIDERY", "PRINTING"];

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

function derivedKey(key: string, salt: string): string {
  const h = createHash("sha256").update(`${key}:${salt}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const pct = (profit: Cents, price: Cents | null) => (price === null || price <= 0n ? null : (Number((profit * 10000n) / price) / 100).toFixed(2));

export type ItemMaterialLine = { costId: string; name: string; quantity: string | null; unit: string | null; unitCost: string | null; total: string; fromInventory: boolean; draft: boolean };
export type ItemCost = {
  id: string;
  label: string;
  quantity: number;
  department: string | null;
  closed: boolean;
  closedAt: Date | null;
  closedBy: string | null;
  zeroConfirmed: boolean;
  materials: ItemMaterialLine[];
  materialTotal: string;
  labor: string;
  directExpenses: string;
  adjustments: string;
  drafts: number;
  totalCost: string;
  price: string | null;
  grossProfit: string | null;
  margin: string | null;
};
export type OrderItemCosts = {
  order: { id: string; number: number; title: string; customerName: string; costStatus: string | null; costVersion: number };
  items: ItemCost[];
  /** Costs not tied to an item (shared order costs, order-level labour). */
  shared: { total: string; drafts: number };
  totals: { price: string; cost: string; grossProfit: string; margin: string | null; closedItems: number; items: number };
  /** «مقفولة» / «مقفولة جزئيًا» / «مفتوحة» — derived from the items. */
  overall: "CLOSED" | "PARTIAL" | "OPEN";
};

/** The cost-closing view of one order, item by item. */
export async function getOrderItemCosts(db: DbClient, actor: Actor, orderId: string): Promise<OrderItemCosts | null> {
  assertPermission(actor, "costs:view");
  if (!(await canAccessOrder(db, actor, orderId))) return null;
  const o = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true, number: true, title: true, costStatus: true, costVersion: true, totalPrice: true,
      customer: { select: { name: true } },
      groups: {
        orderBy: { position: "asc" },
        select: {
          id: true, position: true, name: true, quantity: true, unitPrice: true, pricingBasis: true, billableLengthMm: true, measuredQuantity: true,
          costClosedAt: true, costZeroConfirmed: true, costClosedBy: { select: { name: true } }, department: { select: { name: true } },
        },
      },
      costs: { where: { voidedAt: null }, select: { id: true, orderGroupId: true, category: true, amount: true, isDraft: true, sourceType: true, materialName: true, description: true, usageQuantity: true, usageUnit: true } },
    },
  });
  if (!o) return null;
  const labor = (await laborCostByOrderItems(db, [orderId])).get(orderId)!;
  const orderClosed = o.costStatus === "CLOSED";
  let priceSum = 0n;
  let costSum = 0n;
  let anyPrice = false;
  const items = o.groups.map((g): ItemCost => {
    const mine = o.costs.filter((c) => c.orderGroupId === g.id);
    const materials = mine
      .filter((c) => c.category === "MATERIALS")
      .map((c) => {
        const amount = toCents(c.amount);
        const q = c.usageQuantity === null ? null : decimalToMilli(c.usageQuantity);
        return {
          costId: c.id,
          name: c.materialName ?? c.description ?? "خامة",
          quantity: q === null ? null : milliToString(q),
          unit: c.usageUnit,
          unitCost: q && q > 0n ? centsToDecimalString((amount * 1000n + q / 2n) / q) : null,
          total: centsToDecimalString(amount),
          fromInventory: c.sourceType === INVENTORY_SOURCE,
          draft: c.isDraft,
        };
      });
    const sum = (rows: typeof mine) => rows.reduce((s, c) => s + toCents(c.amount), 0n);
    const materialTotal = sum(mine.filter((c) => c.category === "MATERIALS"));
    const outsourced = sum(mine.filter((c) => LABOR_CATEGORIES.includes(c.category)));
    const workers = labor.byItem.get(g.id) ?? 0n;
    const adjustments = sum(mine.filter((c) => c.sourceType === ADJUSTMENT_SOURCE));
    const direct = sum(mine.filter((c) => c.category !== "MATERIALS" && !LABOR_CATEGORIES.includes(c.category)));
    const total = materialTotal + outsourced + workers + direct;
    const price = itemLineCents({ quantity: g.quantity, unitPriceCents: g.unitPrice === null ? null : toCents(g.unitPrice), pricingBasis: g.pricingBasis, billableLengthMm: g.billableLengthMm, measuredQuantity: g.measuredQuantity });
    if (price !== null) {
      anyPrice = true;
      priceSum += price;
    }
    costSum += total;
    return {
      id: g.id,
      label: itemLabel(g.position, g.name),
      quantity: g.quantity,
      department: g.department?.name ?? null,
      closed: orderClosed || g.costClosedAt !== null,
      closedAt: g.costClosedAt,
      closedBy: g.costClosedBy?.name ?? null,
      zeroConfirmed: g.costZeroConfirmed,
      materials,
      materialTotal: centsToDecimalString(materialTotal),
      labor: centsToDecimalString(outsourced + workers),
      directExpenses: centsToDecimalString(direct),
      adjustments: centsToDecimalString(adjustments),
      drafts: mine.filter((c) => c.isDraft).length,
      totalCost: centsToDecimalString(total),
      price: price === null ? null : centsToDecimalString(price),
      grossProfit: price === null ? null : centsToDecimalString(price - total),
      margin: pct(price === null ? 0n : price - total, price),
    };
  });
  const sharedRows = o.costs.filter((c) => c.orderGroupId === null);
  const sharedTotal = sharedRows.reduce((s, c) => s + toCents(c.amount), 0n) + labor.orderLevel;
  costSum += sharedTotal;
  // Orders priced as a whole (no per-item prices): the invoice total is the selling price.
  const price = anyPrice ? priceSum : toCents(o.totalPrice);
  const closedItems = items.filter((i) => i.closed).length;
  return {
    order: { id: o.id, number: o.number, title: o.title, customerName: o.customer.name, costStatus: o.costStatus, costVersion: o.costVersion },
    items,
    shared: { total: centsToDecimalString(sharedTotal), drafts: sharedRows.filter((c) => c.isDraft).length },
    totals: { price: centsToDecimalString(price), cost: centsToDecimalString(costSum), grossProfit: centsToDecimalString(price - costSum), margin: pct(price - costSum, price), closedItems, items: items.length },
    overall: items.length > 0 && closedItems === items.length && (orderClosed || sharedRows.every((c) => !c.isDraft)) ? "CLOSED" : closedItems > 0 ? "PARTIAL" : "OPEN",
  };
}

async function openItem(tx: DbTransaction, actor: Actor, orderId: string, orderGroupId: string) {
  if (!(await lockOrder(tx, orderId)) || !(await canAccessOrder(tx, actor, orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const g = await tx.orderGroup.findUnique({ where: { id: orderGroupId }, select: { id: true, orderId: true, position: true, name: true, departmentId: true, costClosedAt: true, order: { select: { number: true, costStatus: true, status: true } } } });
  if (!g || g.orderId !== orderId) throw new AppError("NOT_FOUND", "البند مش موجود");
  return g;
}

const closeSchema = z.object({
  orderId: z.uuid(),
  orderGroupId: z.uuid(),
  confirmZero: z.boolean().default(false),
  /** costId → supplier id, or "none" — for this item's drafts without a supplier. */
  suppliers: z.record(z.string(), z.string()).default({}),
});

/**
 * Closes ONE item's costs. Its drafts are posted once (a concurrent close can
 * never post twice: only rows still draft flip). Zero cost needs an explicit
 * confirmation. Repeating it on a closed item changes nothing.
 */
export async function closeItemCosts(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "costs:close");
  const parsed = closeSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "البيانات المرسلة غير صحيحة");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const g = await openItem(tx, actor, input.orderId, input.orderGroupId);
    if (g.costClosedAt || g.order.costStatus === "CLOSED") return { changed: false, orderClosed: g.order.costStatus === "CLOSED" };
    await assertOrderPeriodOpen(tx, input.orderId);
    const costs = await tx.orderCost.findMany({ where: { orderGroupId: g.id, voidedAt: null }, select: { id: true, isDraft: true, supplierId: true, amount: true } });
    const labor = (await laborCostByOrderItems(tx, [input.orderId])).get(input.orderId)!.byItem.get(g.id) ?? 0n;
    if (costs.length === 0 && labor === 0n && !input.confirmZero) bad("confirmZero", "البند ده مفيهوش ولا تكلفة. أكّد إن تكلفته فعلًا صفر");
    const drafts = costs.filter((c) => c.isDraft);
    const missing: string[] = [];
    const chosen = new Map<string, string | null>();
    for (const d of drafts) {
      if (d.supplierId) continue;
      const pick = input.suppliers[d.id];
      if (!pick) missing.push(d.id);
      else if (pick === "none") chosen.set(d.id, null);
      else {
        if (!z.uuid().safeParse(pick).success || !(await tx.supplier.findUnique({ where: { id: pick }, select: { id: true } }))) bad(`suppliers.${d.id}`, "المورد ده مش موجود");
        chosen.set(d.id, pick);
      }
    }
    if (missing.length > 0) throw new AppError("VALIDATION_ERROR", "حدد المورد لكل تكلفة (أو «من غير مورد»)", { fieldErrors: Object.fromEntries(missing.map((id) => [`suppliers.${id}`, ["اختار المورد"]])) });
    const now = new Date();
    for (const d of drafts) await tx.orderCost.updateMany({ where: { id: d.id, isDraft: true }, data: { isDraft: false, postedAt: now, ...(chosen.has(d.id) ? { supplierId: chosen.get(d.id) } : {}) } });
    await tx.orderGroup.update({ where: { id: g.id }, data: { costClosedAt: now, costClosedById: actor.id, costZeroConfirmed: costs.length === 0 && labor === 0n } });
    const total = costs.reduce((s, c) => s + toCents(c.amount), 0n) + labor;
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.COST_REVIEW_CLOSED, entityType: "OrderGroup", entityId: g.id, metadata: { orderId: input.orderId, number: g.order.number, item: itemLabel(g.position, g.name), departmentId: g.departmentId, posted: drafts.map((d) => d.id), totalCost: centsToDecimalString(total), zeroConfirmed: costs.length === 0 && labor === 0n } });
    // Every item closed and nothing shared left in draft → the order is closed, as before.
    const openItems = await tx.orderGroup.count({ where: { orderId: input.orderId, costClosedAt: null } });
    const sharedDrafts = await tx.orderCost.count({ where: { orderId: input.orderId, orderGroupId: null, voidedAt: null, isDraft: true } });
    let orderClosed = false;
    if (openItems === 0 && sharedDrafts === 0) {
      await tx.order.update({ where: { id: input.orderId }, data: { costStatus: "CLOSED", costReviewedAt: now, costReviewedById: actor.id, costVersion: { increment: 1 } } });
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.COST_REVIEW_CLOSED, entityType: "Order", entityId: input.orderId, metadata: { number: g.order.number, from: g.order.costStatus, via: "items" } });
      orderClosed = true;
    } else {
      await tx.order.updateMany({ where: { id: input.orderId, OR: [{ costStatus: null }, { costStatus: "PENDING" }] }, data: { costStatus: "IN_PROGRESS", costVersion: { increment: 1 } } });
    }
    return { changed: true, orderClosed };
  });
}

/** Reopens one item (costs:close, with a reason). Posted costs stay posted; the order goes back to «جاري». */
export async function reopenItemCosts(db: PrismaClient, actor: Actor, payload: { orderId: unknown; orderGroupId: unknown; reason: unknown }) {
  assertPermission(actor, "costs:close");
  const input = z.object({ orderId: z.uuid(), orderGroupId: z.uuid(), reason: z.string().trim().min(3, "اكتب السبب").max(300) }).safeParse(payload);
  if (!input.success) bad("reason", input.error.issues[0]?.message ?? "اكتب السبب");
  const { orderId, orderGroupId, reason } = input.data;
  return db.$transaction(async (tx) => {
    const g = await openItem(tx, actor, orderId, orderGroupId);
    if (!g.costClosedAt && g.order.costStatus !== "CLOSED") return { changed: false };
    await tx.orderGroup.update({ where: { id: g.id }, data: { costClosedAt: null, costClosedById: null, costZeroConfirmed: false } });
    if (g.order.costStatus === "CLOSED") {
      // The other items of an order closed as a whole stay closed (each keeps its own close).
      const now = new Date();
      await tx.orderGroup.updateMany({ where: { orderId, id: { not: g.id }, costClosedAt: null }, data: { costClosedAt: now, costClosedById: actor.id } });
      await tx.order.update({ where: { id: orderId }, data: { costStatus: "IN_PROGRESS", costVersion: { increment: 1 } } });
    }
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.COST_REVIEW_REOPENED, entityType: "OrderGroup", entityId: g.id, metadata: { orderId, number: g.order.number, reason, departmentId: g.departmentId } });
    return { changed: true };
  });
}

const adjustmentSchema = z.object({
  idempotencyKey: z.uuid(),
  orderId: z.uuid(),
  orderGroupId: z.uuid(),
  category: z.enum(COST_CATEGORIES as [string, ...string[]]).default("OTHER"),
  amount: z.union([z.string(), z.number()]),
  date: z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل"),
  description: z.string().trim().min(2, "اكتب وصف التكلفة").max(200),
  supplierId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
});

/**
 * «تكلفة إضافية بعد القفل»: a new posted cost on ONE closed item (e.g. 50 EGP
 * transport). It changes only that item's cost / profit (and the order totals
 * derived from items). Dated in an open period; with a supplier it is owed to
 * that supplier. Idempotent per request key.
 */
export async function addItemCostAdjustment(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "costs:close");
  const parsed = adjustmentSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "amount"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  const cents = parseMoney(normalizeDigits(String(input.amount)).trim());
  if (cents === null || cents <= 0n || cents > MAX_CENTS) bad("amount", "اكتب مبلغ صحيح أكبر من صفر");
  const prior = await db.orderCost.findUnique({ where: { sourceType_sourceId: { sourceType: ADJUSTMENT_SOURCE, sourceId: input.idempotencyKey } }, select: { id: true } });
  if (prior) return { costId: prior.id, created: false };
  return db.$transaction(async (tx) => {
    const g = await openItem(tx, actor, input.orderId, input.orderGroupId);
    if (!g.costClosedAt && g.order.costStatus !== "CLOSED") bad("orderGroupId", "البند لسه مفتوح — سجّل التكلفة عادي من «إضافة تكلفة»");
    await assertPeriodOpen(tx, input.date, "التكلفة الإضافية");
    if (input.supplierId && !(await tx.supplier.findUnique({ where: { id: input.supplierId }, select: { id: true } }))) bad("supplierId", "المورد مش موجود");
    const row = await tx.orderCost.create({
      data: {
        orderId: input.orderId,
        orderGroupId: g.id,
        departmentId: g.departmentId,
        category: input.category as CostCategory,
        description: input.description,
        amount: centsToDecimalString(cents),
        costDate: dateFromString(input.date),
        supplierId: input.supplierId ?? null,
        isDraft: false,
        postedAt: new Date(),
        sourceType: ADJUSTMENT_SOURCE,
        sourceId: input.idempotencyKey,
        notes: "تكلفة إضافية بعد قفل البند",
        idempotencyKey: derivedKey(input.idempotencyKey, "adjustment"),
        recordedById: actor.id,
      },
      select: { id: true },
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ORDER_COST_RECORDED, entityType: "OrderCost", entityId: row.id, metadata: { adjustment: true, orderId: input.orderId, orderGroupId: g.id, departmentId: g.departmentId, category: input.category, amount: centsToDecimalString(cents), date: input.date, supplierId: input.supplierId ?? null, description: input.description } });
    return { costId: row.id, created: true };
  });
}

const unpurchasedSchema = z.object({
  idempotencyKey: z.uuid(),
  orderGroupId: z.uuid(),
  productId: z.uuid({ error: "اختار الخامة" }),
  size: z.string().max(24).optional().default(""),
  quantity: z.union([z.string(), z.number()]),
  unitCost: z.string({ error: "اكتب سعر الوحدة" }),
  supplierId: z.uuid({ error: "اختار المورد" }),
  date: z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل"),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
});

/**
 * Case B — material used on an item that was never bought into stock: the
 * supplier delivered it straight to the job. In ONE transaction: a purchase
 * from that supplier (owed: quantity × price), its receipt into stock, and
 * the item's consumption of the same quantity (costed by the ledger, posted
 * once). Net stock change is zero — nothing fictitious, never negative.
 * Retrying the same request returns the first result.
 */
export async function consumeUnpurchasedMaterial(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:consume");
  assertPermission(actor, "inventory:receive");
  const parsed = unpurchasedSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "quantity"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  const prior = await db.stockMovement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, procurementId: true } });
  if (prior) return { movementId: prior.id, created: false };
  const qty = await qtyFor(db, input.productId, input.quantity);
  const cost = costFrom(input.unitCost);
  if (cost === null) bad("unitCost", "اكتب سعر الوحدة");
  return db.$transaction(async (tx) => {
    const head = await tx.orderGroup.findUnique({ where: { id: input.orderGroupId }, select: { orderId: true } });
    if (!head) throw new AppError("NOT_FOUND", "البند مش موجود");
    const g = await openItem(tx, actor, head.orderId, input.orderGroupId);
    if (g.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
    if (g.costClosedAt || g.order.costStatus === "CLOSED") throw new AppError("CONFLICT", "تكاليف البند ده مقفولة — افتحها للمراجعة أو سجّل تكلفة إضافية");
    const proc = await insertProcurement(tx, actor, { productId: input.productId, size: input.size, supplierId: input.supplierId, quantity: qty, unitCost4: cost, idempotencyKey: derivedKey(input.idempotencyKey, "procurement"), notes: input.notes ?? "خامة اتوردت مباشرة للأوردر", departmentId: g.departmentId });
    await postMovement(tx, actor, { productId: input.productId, size: input.size, type: "PURCHASE_RECEIPT", quantity: qty, date: input.date, unitCost4: cost, procurementId: proc.id, supplierId: input.supplierId, idempotencyKey: derivedKey(input.idempotencyKey, "receipt"), notes: input.notes });
    const mv = await postMovement(tx, actor, { productId: input.productId, size: input.size, type: "CONSUMPTION", quantity: -qty, date: input.date, orderId: head.orderId, orderGroupId: g.id, idempotencyKey: input.idempotencyKey, sourceRef: `direct-purchase:${proc.id}`, notes: input.notes });
    return { movementId: mv.id, procurementId: proc.id, created: true };
  });
}

/** Who may add costs after closing (for the UI). */
export function canAdjustClosedCosts(actor: Actor) {
  return hasPermission(actor, "costs:close");
}

