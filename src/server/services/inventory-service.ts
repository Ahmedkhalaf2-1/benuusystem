import { assertPeriodOpen } from "./period-lock";
import { postInventoryCost } from "./inventory-cost-posting";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertPermission, hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { centsToDecimalString, parseMoney } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import {
  AVAILABILITY,
  CLASSIFICATIONS,
  decimalToMilli,
  formatStock,
  isKnownUnit,
  MATERIAL_KINDS,
  milliToString,
  MOVEMENT_TYPES,
  parseUnitQuantity,
  type MovementType,
} from "@/lib/inventory/config";
import { normalizeSizeLabel } from "@/lib/orders/sizes";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { requireDepartment, itemInGrant } from "./department-access";

/**
 * Inventory («المخزن»): ONE product catalog (product_presets, extended), a
 * signed stock-movement LEDGER and per product + size balances.
 *
 * Rules (all enforced here, inside one transaction per action):
 *  - Every stock change is a movement; balances are only ever changed together
 *    with the movement that explains them, under a row lock (SELECT … FOR
 *    UPDATE), so concurrent actions serialize and the balance always equals
 *    Σ movements. A CHECK constraint keeps on-hand ≥ 0 as the last line.
 *  - Nothing is edited or deleted: corrections are ADJUSTMENT / RETURN /
 *    REVERSAL movements with a reason and the user.
 *  - Idempotency: each action carries a client key (unique); business events
 *    carry a unique source reference (e.g. a delivery) so the same event can
 *    never move stock twice, even when retried.
 *  - Valuation: moving weighted average per product + size. Receipts bring
 *    their purchase price; issues are costed at the current average (null when
 *    no cost is known — never invented).
 *  - Requirements (what an order item needs) and procurements (purchases) are
 *    separate from stock: a requirement never creates a negative movement; a
 *    purchase becomes a supplier obligation only as goods are received.
 */

const SOURCE = "web:inventory";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ───────────────────────────── money with 4 decimals (unit costs) ─────────────────────────────

/** Unit costs are kept in 1/10000 EGP ("cost4") so averages stay exact enough. */
export function cost4FromDecimal(value: { toString(): string } | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  const m = /^(\d+)(?:\.(\d{1,4}))?$/.exec(value.toString().trim());
  if (!m) return null;
  return BigInt(m[1]!) * 10000n + BigInt((m[2] ?? "").padEnd(4, "0"));
}
export function cost4ToDecimal(c: bigint): string {
  return `${c / 10000n}.${(c % 10000n).toString().padStart(4, "0")}`;
}
/** |quantity| (thousandths) × unit cost (cost4) → piasters, half-up. */
export function lineCostCents(milli: bigint, cost4: bigint): bigint {
  const q = milli < 0n ? -milli : milli;
  return (q * cost4 * 2n + 100000n) / 200000n;
}

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

// ───────────────────────────── Products ─────────────────────────────

const productSchema = z.object({
  name: z.string({ error: "اكتب اسم المنتج" }).trim().min(1, "اكتب اسم المنتج").max(80, "الاسم طويل جدًا"),
  classification: z.enum(CLASSIFICATIONS, { error: "اختار التصنيف" }),
  category: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
  unit: z.string().refine(isKnownUnit, "اختار الوحدة"),
  availability: z.enum(AVAILABILITY, { error: "اختار طريقة التوفير" }),
  sizes: z.array(z.string().max(24)).max(30).default([]).transform((l) => [...new Set(l.map(normalizeSizeLabel).filter(Boolean))]),
  minStock: z.union([z.string(), z.number()]).optional().nullable(),
  defaultSupplierId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  materialKind: z.enum(MATERIAL_KINDS).optional().nullable().or(z.literal("").transform(() => null)),
  notes: z.string().trim().max(500).optional().nullable().transform((v) => v || null),
  isActive: z.boolean().default(true),
  // Phase 1: warehouse view, owning department and colour / type (left unchanged when not sent).
  warehouseId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  departmentId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  variant: z.string().trim().max(60).optional().nullable().transform((v) => (v === undefined ? undefined : v || null)),
});

function parseProduct(payload: unknown) {
  const parsed = productSchema.safeParse(payload);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    bad(String(i.path[0] ?? "name"), i.message);
  }
  const p = parsed.data;
  let minStock: string | null = null;
  if (p.minStock !== undefined && p.minStock !== null && String(p.minStock).trim() !== "") {
    const m = parseUnitQuantity(p.minStock, p.unit);
    if (m === null) bad("minStock", "اكتب الحد الأدنى بالأرقام");
    minStock = milliToString(m);
  }
  if (p.materialKind && !["LINEAR_METER", "METER"].includes(p.unit)) bad("unit", "ورق الطباعة بيتحسب بالمتر");
  return { ...p, minStock, defaultSupplierId: p.defaultSupplierId ?? null, materialKind: p.materialKind ?? null };
}

async function checkProductRefs(tx: DbClient, p: { sizes: string[]; defaultSupplierId: string | null; warehouseId?: string | null; departmentId?: string | null }) {
  if (p.sizes.length > 0) {
    const known = new Set((await tx.optionValue.findMany({ where: { category: "SIZE" }, select: { labelAr: true } })).map((o) => normalizeSizeLabel(o.labelAr)));
    const unknown = p.sizes.filter((s) => !known.has(s));
    if (unknown.length > 0) bad("sizes", `مقاس مش متسجل في الاختيارات: ${unknown.join("، ")} — ضيفه من «الاختيارات» الأول`);
  }
  if (p.defaultSupplierId && !(await tx.supplier.findUnique({ where: { id: p.defaultSupplierId }, select: { id: true } }))) bad("defaultSupplierId", "المورد مش موجود");
  if (p.warehouseId && !(await tx.warehouse.findUnique({ where: { id: p.warehouseId }, select: { id: true } }))) bad("warehouseId", "المخزن مش موجود");
  if (p.departmentId && !(await tx.department.findUnique({ where: { id: p.departmentId }, select: { id: true } }))) bad("departmentId", "القسم مش موجود");
}

export async function createProduct(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ productId: string }> {
  assertPermission(actor, "inventory:manage");
  const p = parseProduct(payload);
  return db.$transaction(async (tx) => {
    await checkProductRefs(tx, p);
    if (await tx.productPreset.findFirst({ where: { name: { equals: p.name, mode: "insensitive" } }, select: { id: true } })) bad("name", "في منتج بنفس الاسم");
    const last = await tx.productPreset.aggregate({ _max: { sortOrder: true } });
    const row = await tx.productPreset.create({
      data: { ...p, sortOrder: (last._max.sortOrder ?? 0) + 1, createdById: actor.id },
      select: { id: true },
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.INVENTORY_PRODUCT_CREATED, entityType: "ProductPreset", entityId: row.id, metadata: { ...p, source: SOURCE } });
    return { productId: row.id };
  });
}

/** Edit a product. Unit can't change once stock moved; a size with stock can't be removed. */
export async function updateProduct(db: PrismaClient, actor: Actor, productId: string, payload: unknown) {
  assertPermission(actor, "inventory:manage");
  if (!UUID.test(productId)) throw new AppError("NOT_FOUND", "المنتج مش موجود");
  const p = parseProduct(payload);
  return db.$transaction(async (tx) => {
    const before = await tx.productPreset.findUnique({ where: { id: productId } });
    if (!before) throw new AppError("NOT_FOUND", "المنتج مش موجود");
    await checkProductRefs(tx, p);
    if (p.name.toLowerCase() !== before.name.toLowerCase() && (await tx.productPreset.findFirst({ where: { id: { not: productId }, name: { equals: p.name, mode: "insensitive" } } }))) bad("name", "في منتج بنفس الاسم");
    const moved = await tx.stockMovement.count({ where: { productId } });
    if (p.unit !== before.unit && moved > 0) bad("unit", "مينفعش تغيّر الوحدة بعد ما المخزون اتحرك");
    const removed = before.sizes.filter((s) => !p.sizes.includes(s));
    if (removed.length > 0) {
      const held = await tx.stockBalance.findMany({ where: { productId, sizeLabel: { in: removed } }, select: { sizeLabel: true, onHand: true, reserved: true } });
      const busy = held.filter((h) => decimalToMilli(h.onHand) !== 0n || decimalToMilli(h.reserved) !== 0n);
      if (busy.length > 0) bad("sizes", `المقاس ${busy.map((b) => b.sizeLabel).join("، ")} عليه رصيد — مينفعش يتشال`);
    }
    if ((before.sizes.length === 0) !== (p.sizes.length === 0) && moved > 0) bad("sizes", "مينفعش تحوّل المنتج من/إلى مقاسات بعد ما المخزون اتحرك");
    await tx.productPreset.update({ where: { id: productId }, data: p });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.INVENTORY_PRODUCT_UPDATED, entityType: "ProductPreset", entityId: productId, metadata: { before: { name: before.name, unit: before.unit, availability: before.availability, sizes: before.sizes, isActive: before.isActive }, after: p, source: SOURCE } as Prisma.InputJsonValue });
    return { changed: true };
  });
}

// ───────────────────────────── Ledger core ─────────────────────────────

type Balance = { onHand: bigint; reserved: bigint; avg4: bigint | null };

/** Locks (creating if needed) one balance row. Every stock write goes through here. */
async function lockBalance(tx: DbTransaction, productId: string, size: string): Promise<Balance> {
  await tx.$executeRaw`INSERT INTO stock_balances (product_id, size_label, on_hand, reserved, updated_at) VALUES (${productId}::uuid, ${size}, 0, 0, now()) ON CONFLICT DO NOTHING`;
  const rows = await tx.$queryRaw<{ on_hand: string; reserved: string; avg_cost: string | null }[]>`
    SELECT on_hand::text, reserved::text, avg_cost::text FROM stock_balances WHERE product_id = ${productId}::uuid AND size_label = ${size} FOR UPDATE`;
  const r = rows[0]!;
  return { onHand: decimalToMilli(r.on_hand), reserved: decimalToMilli(r.reserved), avg4: cost4FromDecimal(r.avg_cost) };
}

async function writeBalance(tx: DbTransaction, productId: string, size: string, b: Balance) {
  await tx.stockBalance.update({
    where: { productId_sizeLabel: { productId, sizeLabel: size } },
    data: { onHand: milliToString(b.onHand), reserved: milliToString(b.reserved), avgCost: b.avg4 === null ? null : cost4ToDecimal(b.avg4) },
  });
}

type ProductRow = { id: string; name: string; unit: string; sizes: string[]; isActive: boolean; availability: string };

async function productFor(tx: DbClient, productId: string): Promise<ProductRow> {
  const p = UUID.test(productId) ? await tx.productPreset.findUnique({ where: { id: productId }, select: { id: true, name: true, unit: true, sizes: true, isActive: true, availability: true } }) : null;
  if (!p) bad("productId", "المنتج مش موجود");
  return p;
}

function checkSize(p: ProductRow, size: string): string {
  const label = normalizeSizeLabel(size ?? "");
  if (p.sizes.length === 0) {
    if (label) bad("size", `«${p.name}» من غير مقاسات`);
    return "";
  }
  if (!p.sizes.includes(label)) bad("size", `اختار مقاس من مقاسات «${p.name}»`);
  return label;
}

export type MovementInput = {
  productId: string;
  size: string;
  type: MovementType;
  /** Signed thousandths. */
  quantity: bigint;
  date: string;
  /** Receipts / opening: purchase price (cost4). Issues use the moving average. */
  unitCost4?: bigint | null;
  orderId?: string | null;
  orderGroupId?: string | null;
  requirementId?: string | null;
  procurementId?: string | null;
  supplierId?: string | null;
  deliveryId?: string | null;
  reversalOfId?: string | null;
  sourceRef?: string | null;
  idempotencyKey: string;
  notes?: string | null;
  /** Issues: part of THIS requirement's reservation the issue uses up. */
  releaseReserved?: bigint;
};

/** Posts one movement and its balance change (caller is inside a transaction). */
export async function postMovement(tx: DbTransaction, actor: Actor, m: MovementInput) {
  // Stock value, order costs and supplier obligations are dated by the movement: a closed month is final.
  await assertPeriodOpen(tx, m.date, "حركة المخزن");
  const product = await productFor(tx, m.productId);
  const size = checkSize(product, m.size);
  if (m.quantity === 0n) bad("quantity", "اكتب الكمية");
  const abs = m.quantity < 0n ? -m.quantity : m.quantity;
  if (parseUnitQuantity(milliToString(abs), product.unit) === null) bad("quantity", `«${product.name}» بيتعد بأرقام صحيحة`);
  const b = await lockBalance(tx, product.id, size);
  const release = m.releaseReserved ?? 0n;
  let unitCost4: bigint | null;
  if (m.quantity < 0n) {
    // Stock held for other orders is never taken (adjustments included): release it first.
    const free = b.onHand - (b.reserved - release);
    if (abs > free) {
      throw new AppError("VALIDATION_ERROR", `الرصيد المتاح من «${product.name}»${size ? ` مقاس ${size}` : ""} ${formatStock(free > 0n ? free : 0n, product.unit)} بس`, {
        fieldErrors: { quantity: [`المتاح ${formatStock(free > 0n ? free : 0n, product.unit)} بس`] },
      });
    }
    unitCost4 = b.avg4;
    b.onHand -= abs;
    b.reserved = b.reserved - release < 0n ? 0n : b.reserved - release;
  } else {
    unitCost4 = m.unitCost4 ?? b.avg4;
    if (m.unitCost4 !== undefined && m.unitCost4 !== null) {
      const prev = b.avg4 ?? m.unitCost4;
      b.avg4 = b.onHand + abs === 0n ? m.unitCost4 : (b.onHand * prev + abs * m.unitCost4 + (b.onHand + abs) / 2n) / (b.onHand + abs);
    }
    b.onHand += abs;
  }
  let row;
  try {
    row = await tx.stockMovement.create({
      data: {
        productId: product.id,
        sizeLabel: size,
        type: m.type,
        quantity: milliToString(m.quantity),
        unit: product.unit,
        movementDate: dateFromString(m.date),
        unitCost: unitCost4 === null ? null : cost4ToDecimal(unitCost4),
        totalCost: unitCost4 === null ? null : centsToDecimalString(lineCostCents(m.quantity, unitCost4)),
        orderId: m.orderId ?? null,
        orderGroupId: m.orderGroupId ?? null,
        requirementId: m.requirementId ?? null,
        procurementId: m.procurementId ?? null,
        supplierId: m.supplierId ?? null,
        deliveryId: m.deliveryId ?? null,
        reversalOfId: m.reversalOfId ?? null,
        sourceRef: m.sourceRef ?? null,
        idempotencyKey: m.idempotencyKey,
        notes: m.notes ?? null,
        recordedById: actor.id,
      },
      select: { id: true },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError("CONFLICT", "الحركة دي اتسجلت قبل كده");
    throw error;
  }
  await writeBalance(tx, product.id, size, b);
  // Phase 3: an order's material cost is posted with the movement, exactly once (source = movement id).
  if (m.orderId) await postInventoryCost(tx, actor.id, row.id);
  await recordAudit(tx, {
    userId: actor.id,
    action: AUDIT_ACTIONS.STOCK_MOVEMENT_RECORDED,
    entityType: "StockMovement",
    entityId: row.id,
    metadata: { productId: product.id, size, type: m.type, quantity: milliToString(m.quantity), orderId: m.orderId ?? null, orderGroupId: m.orderGroupId ?? null, procurementId: m.procurementId ?? null, sourceRef: m.sourceRef ?? null, reversalOfId: m.reversalOfId ?? null, notes: m.notes ?? null },
  });
  return { id: row.id, unitCost4 };
}

/**
 * Closed costs are an accounting lock: a stock movement that changes an
 * order's material cost (consumption, its reversal, an item return) is refused
 * until the owner reopens the order's costs («التكاليف»). Never reopened silently.
 */
export async function assertCostsOpen(tx: DbClient, orderId: string | null | undefined, orderGroupId?: string | null) {
  if (!orderId) return;
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { costStatus: true } });
  if (o?.costStatus === "CLOSED") {
    throw new AppError("CONFLICT", "تكاليف الأوردر ده مقفولة — الحركة دي بتغيّر تكلفته. المدير يفتح التكاليف للمراجعة الأول.");
  }
  // Phase 2: an item closed on its own is locked the same way.
  if (orderGroupId && (await tx.orderGroup.findUnique({ where: { id: orderGroupId }, select: { costClosedAt: true } }))?.costClosedAt) {
    throw new AppError("CONFLICT", "تكاليف البند ده مقفولة — افتحها للمراجعة الأول، أو سجّل تكلفة إضافية على البند.");
  }
}

/** Runs an idempotent stock action: a replay returns the first movement. */
async function idempotentMovement(db: PrismaClient, key: string, work: (tx: DbTransaction) => Promise<{ id: string }>): Promise<{ movementId: string; created: boolean }> {
  const prior = await db.stockMovement.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
  if (prior) return { movementId: prior.id, created: false };
  try {
    const r = await db.$transaction(work);
    return { movementId: r.id, created: true };
  } catch (error) {
    // The same request already succeeded (a twin raced us and committed first,
    // then our re-check failed on stock or uniqueness): return its movement.
    const again = await db.stockMovement.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
    if (again) return { movementId: again.id, created: false };
    throw error;
  }
}

const baseSchema = z.object({
  idempotencyKey: z.uuid(),
  productId: z.uuid({ error: "اختار المنتج" }),
  size: z.string().max(24).optional().default(""),
  quantity: z.union([z.string(), z.number()]),
  date: z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل"),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
});

function parseBase<T extends z.ZodTypeAny>(schema: T, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    bad(String(i.path[0] ?? "quantity"), i.message);
  }
  return parsed.data;
}

export async function qtyFor(db: DbClient, productId: string, raw: unknown, signed = false): Promise<bigint> {
  const p = await productFor(db, productId);
  const q = parseUnitQuantity(raw, p.unit, { signed });
  if (q === null) bad("quantity", p.unit && ["PIECE", "ROLL", "SHEET", "CONE", "BOX", "SET", "DOZEN"].includes(p.unit) ? "اكتب الكمية رقم صحيح" : "اكتب الكمية (لحد 3 أرقام عشرية)");
  return q;
}

export function costFrom(raw: unknown, field = "unitCost"): bigint | null {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const cents = parseMoney(normalizeDigits(String(raw)).trim());
  if (cents === null) bad(field, "اكتب السعر بالأرقام");
  return cents * 100n;
}

/** «رصيد افتتاحي»: the counted stock of a product + size, once (audited). */
export async function recordOpeningBalance(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:adjust");
  const input = parseBase(baseSchema.extend({ unitCost: z.string().optional() }), payload);
  const qty = await qtyFor(db, input.productId, input.quantity);
  const cost = costFrom(input.unitCost);
  return idempotentMovement(db, input.idempotencyKey, async (tx) => {
    const size = checkSize(await productFor(tx, input.productId), input.size);
    if ((await tx.stockMovement.count({ where: { productId: input.productId, sizeLabel: size } })) > 0) {
      throw new AppError("CONFLICT", "المنتج ده (المقاس ده) عليه حركات بالفعل — استخدم «تسوية جرد» بدل الرصيد الافتتاحي");
    }
    return postMovement(tx, actor, { productId: input.productId, size, type: "OPENING", quantity: qty, date: input.date, unitCost4: cost, idempotencyKey: input.idempotencyKey, sourceRef: `opening:${input.productId}:${size}`, notes: input.notes });
  });
}

/** «تسوية جرد»: + or − after a physical count, with a reason. Never below zero. */
export async function recordAdjustment(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:adjust");
  const input = parseBase(baseSchema.extend({ reason: z.string({ error: "اكتب سبب التسوية" }).trim().min(3, "اكتب سبب التسوية").max(300) }), payload);
  const qty = await qtyFor(db, input.productId, input.quantity, true);
  return idempotentMovement(db, input.idempotencyKey, (tx) =>
    postMovement(tx, actor, { productId: input.productId, size: input.size, type: "ADJUSTMENT", quantity: qty, date: input.date, idempotencyKey: input.idempotencyKey, notes: input.reason }),
  );
}

/**
 * «مرتجع»: from a customer back into stock (+), or back to the supplier of a
 * purchase (−, reduces what we owe that supplier). Reason required.
 */
export async function recordReturn(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:adjust");
  const input = parseBase(
    baseSchema.extend({
      direction: z.enum(["FROM_CUSTOMER", "TO_SUPPLIER"], { error: "اختار نوع المرتجع" }),
      procurementId: z.uuid().optional(),
      orderGroupId: z.uuid().optional(),
      reason: z.string({ error: "اكتب السبب" }).trim().min(3, "اكتب السبب").max(300),
    }),
    payload,
  );
  const qty = await qtyFor(db, input.productId, input.quantity);
  return idempotentMovement(db, input.idempotencyKey, async (tx) => {
    let procurement: { id: string; supplierId: string | null; productId: string; sizeLabel: string } | null = null;
    if (input.direction === "TO_SUPPLIER") {
      if (!input.procurementId) bad("procurementId", "اختار فاتورة الشراء اللي هيترجع عليها");
      procurement = await tx.procurement.findUnique({ where: { id: input.procurementId }, select: { id: true, supplierId: true, productId: true, sizeLabel: true } });
      if (!procurement || procurement.productId !== input.productId) bad("procurementId", "طلب الشراء مش لنفس المنتج");
      const received = await receivedQty(tx, procurement.id);
      if (qty > received) bad("quantity", `المستلم من الطلب ده ${milliToString(received)} بس`);
    }
    let orderRef: { orderId: string; orderGroupId: string } | null = null;
    if (input.orderGroupId) {
      const g = await tx.orderGroup.findUnique({ where: { id: input.orderGroupId }, select: { id: true, orderId: true } });
      if (!g) bad("orderGroupId", "البند مش موجود");
      await assertCostsOpen(tx, g.orderId);
      orderRef = { orderId: g.orderId, orderGroupId: g.id };
    }
    return postMovement(tx, actor, {
      productId: input.productId,
      size: procurement?.sizeLabel ?? input.size,
      type: "RETURN",
      quantity: input.direction === "TO_SUPPLIER" ? -qty : qty,
      date: input.date,
      procurementId: procurement?.id,
      supplierId: procurement?.supplierId,
      ...(orderRef ?? {}),
      idempotencyKey: input.idempotencyKey,
      notes: input.reason,
    });
  });
}

/**
 * «إلغاء حركة»: an exact opposite movement (same product, size, order,
 * requirement and purchase references), once per movement. A consumption
 * that physically happened should NOT be reversed — use a return instead.
 */
export async function reverseMovement(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:adjust");
  const input = parseBase(z.object({ idempotencyKey: z.uuid(), movementId: z.uuid(), reason: z.string({ error: "اكتب السبب" }).trim().min(3, "اكتب السبب").max(300) }), payload);
  return idempotentMovement(db, input.idempotencyKey, async (tx) => {
    const m = await tx.stockMovement.findUnique({ where: { id: input.movementId } });
    if (!m) throw new AppError("NOT_FOUND", "الحركة مش موجودة");
    if (m.type === "REVERSAL") throw new AppError("CONFLICT", "مينفعش تلغي حركة إلغاء");
    if (m.deliveryId) throw new AppError("CONFLICT", "الحركة دي جاية من تسليم — ألغِ التسليم نفسه وهي هتترجع لوحدها");
    if (await tx.stockMovement.findUnique({ where: { reversalOfId: m.id }, select: { id: true } })) throw new AppError("CONFLICT", "الحركة دي اتلغت قبل كده");
    await assertCostsOpen(tx, m.orderId);
    const qty = -decimalToMilli(m.quantity);
    const r = await postMovement(tx, actor, {
      productId: m.productId,
      size: m.sizeLabel,
      type: "REVERSAL",
      quantity: qty,
      date: todayDateString(),
      unitCost4: qty > 0n ? cost4FromDecimal(m.unitCost) : undefined,
      orderId: m.orderId,
      orderGroupId: m.orderGroupId,
      requirementId: m.requirementId,
      procurementId: m.procurementId,
      supplierId: m.supplierId,
      reversalOfId: m.id,
      idempotencyKey: input.idempotencyKey,
      notes: input.reason,
    });
    // A reversed issue of an open requirement: hold the stock for it again.
    if (qty > 0n && m.requirementId) await reserveRequirement(tx, m.requirementId);
    return r;
  });
}

// ───────────────────────────── Requirements & reservations ─────────────────────────────

/** Consumed (issued) quantity of a requirement: −Σ its issue movements and their reversals. */
async function consumedOf(tx: DbClient, requirementId: string): Promise<bigint> {
  const rows = await tx.stockMovement.findMany({ where: { requirementId, type: { in: ["CONSUMPTION", "POS_SALE", "REVERSAL", "RETURN"] } }, select: { quantity: true, type: true } });
  return -rows.reduce((s, r) => s + decimalToMilli(r.quantity), 0n);
}

/** Received quantity of a purchase (receipts − supplier returns − reversals). */
async function receivedQty(tx: DbClient, procurementId: string): Promise<bigint> {
  const rows = await tx.stockMovement.findMany({ where: { procurementId }, select: { quantity: true } });
  return rows.reduce((s, r) => s + decimalToMilli(r.quantity), 0n);
}

/**
 * Holds free stock for an OPEN requirement, up to what it still needs
 * (required − consumed − already reserved). Returns the still-missing part.
 */
export async function reserveRequirement(tx: DbTransaction, requirementId: string): Promise<bigint> {
  const req = await tx.materialRequirement.findUniqueOrThrow({ where: { id: requirementId } });
  if (req.status !== "OPEN") return 0n;
  const b = await lockBalance(tx, req.productId, req.sizeLabel);
  const consumed = await consumedOf(tx, req.id);
  const reserved = decimalToMilli(req.reserved);
  let need = decimalToMilli(req.required) - consumed;
  if (need < 0n) need = 0n;
  let target = reserved;
  if (reserved > need) target = need; // over-held (e.g. quantity reduced): release the excess
  const free = b.onHand - b.reserved;
  if (target < need && free > 0n) target += need - target < free ? need - target : free;
  if (target !== reserved) {
    b.reserved += target - reserved;
    if (b.reserved < 0n) b.reserved = 0n;
    await writeBalance(tx, req.productId, req.sizeLabel, b);
    await tx.materialRequirement.update({ where: { id: req.id }, data: { reserved: milliToString(target) } });
  }
  return need - target;
}

async function releaseRequirement(tx: DbTransaction, requirementId: string) {
  const req = await tx.materialRequirement.findUniqueOrThrow({ where: { id: requirementId } });
  const reserved = decimalToMilli(req.reserved);
  if (reserved > 0n) {
    const b = await lockBalance(tx, req.productId, req.sizeLabel);
    b.reserved = b.reserved - reserved < 0n ? 0n : b.reserved - reserved;
    await writeBalance(tx, req.productId, req.sizeLabel, b);
  }
  await tx.materialRequirement.update({ where: { id: req.id }, data: { reserved: "0", status: "CANCELLED" } });
}

export type DesiredRequirement = { orderGroupId: string; productId: string; sizeLabel: string; purpose: "PRODUCT" | "MATERIAL"; required: bigint; stockOnly: boolean; label: string };

/**
 * Brings an order's requirements in line with its items (create / edit /
 * cancel): new needs are created, changed ones updated, removed ones (and all,
 * when the order is cancelled) cancelled with their reservation released.
 * Consumed stock is never given back automatically. STOCK-only products must be
 * fully available (the order is refused otherwise). Returns the still-missing
 * quantity per requirement.
 */
export async function syncRequirements(tx: DbTransaction, orderId: string, desired: DesiredRequirement[], cancelled: boolean): Promise<Map<string, { requirementId: string; missing: bigint }>> {
  const existing = await tx.materialRequirement.findMany({ where: { orderId } });
  const key = (r: { orderGroupId: string; productId: string; sizeLabel: string }) => `${r.orderGroupId}|${r.productId}|${r.sizeLabel}`;
  const want = new Map((cancelled ? [] : desired).map((d) => [key(d), d]));
  for (const r of existing) if (!want.has(key(r)) && r.status === "OPEN") await releaseRequirement(tx, r.id);
  const out = new Map<string, { requirementId: string; missing: bigint }>();
  for (const d of want.values()) {
    const prior = existing.find((r) => key(r) === key(d));
    let id: string;
    if (prior) {
      id = prior.id;
      if (decimalToMilli(prior.required) !== d.required || prior.status !== "OPEN") {
        await tx.materialRequirement.update({ where: { id }, data: { required: milliToString(d.required), status: "OPEN" } });
      }
    } else {
      id = (await tx.materialRequirement.create({ data: { orderId, orderGroupId: d.orderGroupId, productId: d.productId, sizeLabel: d.sizeLabel, purpose: d.purpose, required: milliToString(d.required) }, select: { id: true } })).id;
    }
    const missing = await reserveRequirement(tx, id);
    if (missing > 0n && d.stockOnly) {
      const p = await tx.productPreset.findUniqueOrThrow({ where: { id: d.productId }, select: { name: true, unit: true } });
      throw new AppError("VALIDATION_ERROR", `«${p.name}»${d.sizeLabel ? ` مقاس ${d.sizeLabel}` : ""}: المخزون المتاح أقل من المطلوب بـ ${formatStock(missing, p.unit)} (منتج «من المخزون»)`, {
        fieldErrors: { [`item:${d.orderGroupId}`]: [`المتاح أقل من المطلوب بـ ${formatStock(missing, p.unit)}`] },
      });
    }
    out.set(key(d), { requirementId: id, missing });
  }
  return out;
}

// ───────────────────────────── Consumption (order items) ─────────────────────────────

const consumeSchema = baseSchema.extend({ orderGroupId: z.uuid({ error: "اختار البند" }) });

/**
 * «خامة مستهلكة»: material actually used by an order item. Linked to the
 * item's requirement for that product (its reservation is used first), costed
 * at the moving average, recorded once per idempotency key. `scope`: a
 * department member's write (membership + work type), like production.
 */
export async function consumeMaterial(db: PrismaClient, actor: Actor, payload: unknown, scope?: { departmentId: string }) {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "inventory:consume");
  const input = parseBase(consumeSchema, payload);
  const qty = await qtyFor(db, input.productId, input.quantity);
  return idempotentMovement(db, input.idempotencyKey, async (tx) => {
    const g = await tx.orderGroup.findUnique({ where: { id: input.orderGroupId }, select: { id: true, orderId: true, departmentId: true, serviceType: true, order: { select: { status: true, archivedAt: true, hiddenFromDepartments: true } } } });
    if (!g || g.order.archivedAt) throw new AppError("NOT_FOUND", "البند مش موجود");
    if (scope) {
      const grant = await requireDepartment(tx, actor, scope.departmentId, "record");
      if (!itemInGrant(g, grant) || (g.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "البند مش موجود");
    }
    if (g.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${g.orderId}::uuid FOR UPDATE`;
    await assertCostsOpen(tx, g.orderId, g.id);
    const size = checkSize(await productFor(tx, input.productId), input.size);
    const req = await tx.materialRequirement.findUnique({ where: { orderGroupId_productId_sizeLabel: { orderGroupId: g.id, productId: input.productId, sizeLabel: size } } });
    const reserved = req && req.status === "OPEN" ? decimalToMilli(req.reserved) : 0n;
    const release = reserved < qty ? reserved : qty;
    const r = await postMovement(tx, actor, {
      productId: input.productId,
      size,
      type: "CONSUMPTION",
      quantity: -qty,
      date: input.date,
      orderId: g.orderId,
      orderGroupId: g.id,
      requirementId: req?.id ?? null,
      idempotencyKey: input.idempotencyKey,
      notes: input.notes,
      releaseReserved: release,
    });
    if (req && release > 0n) await tx.materialRequirement.update({ where: { id: req.id }, data: { reserved: milliToString(reserved - release) } });
    return r;
  });
}

// ───────────────────────────── Procurement ─────────────────────────────

const procurementSchema = z.object({
  idempotencyKey: z.uuid(),
  productId: z.uuid({ error: "اختار المنتج" }),
  size: z.string().max(24).optional().default(""),
  supplierId: z.uuid({ error: "اختار المورد" }),
  requirementId: z.uuid().optional(),
  quantity: z.union([z.string(), z.number()]),
  unitCost: z.string({ error: "اكتب سعر الوحدة" }),
  notes: z.string().trim().max(500).optional(),
});

/** Inserts a purchase request (caller holds a transaction). */
export async function insertProcurement(
  tx: DbTransaction,
  actor: Actor,
  p: { productId: string; size: string; supplierId: string | null; requirementId?: string | null; quantity: bigint; unitCost4: bigint; idempotencyKey: string; notes?: string | null; departmentId?: string | null },
) {
  const product = await productFor(tx, p.productId);
  const size = checkSize(product, p.size);
  if (p.supplierId && !(await tx.supplier.findUnique({ where: { id: p.supplierId }, select: { id: true } }))) bad("supplierId", "المورد مش موجود");
  let orderRef: { orderId: string; orderGroupId: string } | null = null;
  if (p.requirementId) {
    const req = await tx.materialRequirement.findUnique({ where: { id: p.requirementId } });
    if (!req || req.productId !== product.id || req.sizeLabel !== size || req.status !== "OPEN") bad("requirementId", "الاحتياج مش مفتوح لنفس المنتج");
    const nums = (await requirementNumbers(tx, [req.id])).get(req.id)!;
    if (p.quantity > nums.toProcure) bad("quantity", `المطلوب شراؤه للاحتياج ده ${milliToString(nums.toProcure)} بس`);
    orderRef = { orderId: req.orderId, orderGroupId: req.orderGroupId };
  }
  const row = await tx.procurement.create({
    data: { productId: product.id, sizeLabel: size, supplierId: p.supplierId, departmentId: p.departmentId ?? null, requirementId: p.requirementId ?? null, ...(orderRef ?? {}), orderedQty: milliToString(p.quantity), unitCost: cost4ToDecimal(p.unitCost4), idempotencyKey: p.idempotencyKey, notes: p.notes ?? null, createdById: actor.id },
    select: { id: true },
  });
  await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PROCUREMENT_CREATED, entityType: "Procurement", entityId: row.id, metadata: { productId: product.id, size, supplierId: p.supplierId, requirementId: p.requirementId ?? null, quantity: milliToString(p.quantity), unitCost: cost4ToDecimal(p.unitCost4) } });
  return row;
}

/** «طلب شراء»: ordered from a supplier (no stock, no obligation until received). */
export async function createProcurement(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ procurementId: string; created: boolean }> {
  assertPermission(actor, "procurement:manage");
  const input = parseBase(procurementSchema, payload);
  const qty = await qtyFor(db, input.productId, input.quantity);
  const cost = costFrom(input.unitCost);
  if (cost === null) bad("unitCost", "اكتب سعر الوحدة");
  const prior = await db.procurement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { procurementId: prior.id, created: false };
  try {
    const row = await db.$transaction((tx) => insertProcurement(tx, actor, { ...input, quantity: qty, unitCost4: cost }));
    return { procurementId: row.id, created: true };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await db.procurement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (again) return { procurementId: again.id, created: false };
    }
    throw error;
  }
}

/** Cancels the not-yet-received part of a purchase. Received goods stay received (and owed). */
export async function cancelProcurement(db: PrismaClient, actor: Actor, payload: { procurementId: unknown; reason: unknown }) {
  assertPermission(actor, "procurement:manage");
  const id = z.uuid().safeParse(payload.procurementId);
  const reason = z.string().trim().min(3, "اكتب السبب").max(300).safeParse(payload.reason);
  if (!id.success) throw new AppError("NOT_FOUND", "طلب الشراء مش موجود");
  if (!reason.success) bad("reason", "اكتب السبب");
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM procurements WHERE id = ${id.data}::uuid FOR UPDATE`;
    if (!rows[0]) throw new AppError("NOT_FOUND", "طلب الشراء مش موجود");
    if (rows[0].status === "CANCELLED") throw new AppError("CONFLICT", "الطلب ملغي بالفعل");
    await tx.procurement.update({ where: { id: id.data }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: actor.id, cancelReason: reason.data } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PROCUREMENT_CANCELLED, entityType: "Procurement", entityId: id.data, metadata: { reason: reason.data, received: milliToString(await receivedQty(tx, id.data)) } });
    return { changed: true };
  });
}

const receiveSchema = z.object({
  idempotencyKey: z.uuid(),
  procurementId: z.uuid().optional(),
  // Direct purchase (no request): product, size, supplier and price here.
  productId: z.uuid().optional(),
  size: z.string().max(24).optional().default(""),
  supplierId: z.uuid().optional(),
  unitCost: z.string().optional(),
  quantity: z.union([z.string(), z.number()]),
  date: z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل"),
  notes: z.string().trim().max(500).optional(),
});

/**
 * «استلام مشتريات»: goods received from a supplier (partial receipts allowed).
 * The receipt is the moment the purchase becomes a supplier obligation
 * (received × unit cost, see supplierObligations). Goods bought for an order's
 * requirement are reserved for that order at once. A direct purchase without a
 * request creates the request automatically, so every receipt has one source.
 */
export async function receivePurchase(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:receive");
  const input = parseBase(receiveSchema, payload);
  return idempotentMovement(db, input.idempotencyKey, async (tx) => {
    let procurementId = input.procurementId;
    if (!procurementId) {
      if (!input.productId || !input.supplierId) bad("supplierId", "اختار المنتج والمورد");
      const cost = costFrom(input.unitCost);
      if (cost === null) bad("unitCost", "اكتب سعر الوحدة");
      const qty = await qtyFor(tx, input.productId, input.quantity);
      procurementId = (await insertProcurement(tx, actor, { productId: input.productId, size: input.size, supplierId: input.supplierId, quantity: qty, unitCost4: cost, idempotencyKey: randomUUID(), notes: input.notes })).id;
    }
    const rows = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM procurements WHERE id = ${procurementId}::uuid FOR UPDATE`;
    if (!rows[0]) throw new AppError("NOT_FOUND", "طلب الشراء مش موجود");
    if (rows[0].status === "CANCELLED") throw new AppError("CONFLICT", "طلب الشراء ملغي");
    const p = await tx.procurement.findUniqueOrThrow({ where: { id: procurementId } });
    const qty = await qtyFor(tx, p.productId, input.quantity);
    const remaining = decimalToMilli(p.orderedQty) - (await receivedQty(tx, p.id));
    if (qty > remaining) bad("quantity", `فاضل من الطلب ${milliToString(remaining > 0n ? remaining : 0n)} بس`);
    const r = await postMovement(tx, actor, {
      productId: p.productId,
      size: p.sizeLabel,
      type: "PURCHASE_RECEIPT",
      quantity: qty,
      date: input.date,
      unitCost4: cost4FromDecimal(p.unitCost),
      procurementId: p.id,
      supplierId: p.supplierId,
      orderId: p.orderId,
      orderGroupId: p.orderGroupId,
      idempotencyKey: input.idempotencyKey,
      notes: input.notes,
    });
    if (p.requirementId) await reserveRequirement(tx, p.requirementId);
    return r;
  });
}

// ───────────────────────────── Reads ─────────────────────────────

export type RequirementNumbers = {
  required: bigint;
  reserved: bigint;
  consumed: bigint;
  /** Ordered from suppliers and not received yet (open purchases). */
  onOrder: bigint;
  received: bigint;
  /** Still to buy: required − consumed − reserved − on order (never < 0). */
  toProcure: bigint;
};

export async function requirementNumbers(db: DbClient, ids: string[]): Promise<Map<string, RequirementNumbers>> {
  const out = new Map<string, RequirementNumbers>();
  if (ids.length === 0) return out;
  const [reqs, issues, procs] = await Promise.all([
    db.materialRequirement.findMany({ where: { id: { in: ids } } }),
    db.stockMovement.findMany({ where: { requirementId: { in: ids } }, select: { requirementId: true, quantity: true, type: true } }),
    db.procurement.findMany({ where: { requirementId: { in: ids } }, select: { id: true, requirementId: true, orderedQty: true, status: true, receipts: { select: { quantity: true } } } }),
  ]);
  for (const r of reqs) {
    const consumed = -issues.filter((m) => m.requirementId === r.id && ["CONSUMPTION", "POS_SALE", "REVERSAL", "RETURN"].includes(m.type)).reduce((s, m) => s + decimalToMilli(m.quantity), 0n);
    let onOrder = 0n;
    let received = 0n;
    for (const p of procs.filter((x) => x.requirementId === r.id)) {
      const got = p.receipts.reduce((s, m) => s + decimalToMilli(m.quantity), 0n);
      received += got;
      if (p.status !== "CANCELLED") {
        const left = decimalToMilli(p.orderedQty) - got;
        if (left > 0n) onOrder += left;
      }
    }
    const required = r.status === "OPEN" ? decimalToMilli(r.required) : 0n;
    const reserved = decimalToMilli(r.reserved);
    const toProcure = required - consumed - reserved - onOrder;
    out.set(r.id, { required: decimalToMilli(r.required), reserved, consumed, onOrder, received, toProcure: toProcure > 0n ? toProcure : 0n });
  }
  return out;
}

function canSeeCosts(actor: Actor) {
  return isOwner(actor) || hasPermission(actor, "inventory:view-costs");
}

export type ProductListRow = {
  id: string;
  name: string;
  classification: string;
  category: string | null;
  unit: string;
  availability: string;
  sizes: string[];
  isActive: boolean;
  materialKind: string | null;
  variant: string | null;
  warehouse: string | null;
  department: string | null;
  onHand: string;
  reserved: string;
  available: string;
  /** Open requirements still needed (required − consumed). */
  requiredOpen: string;
  minStock: string | null;
  low: boolean;
  /** inventory:view-costs only. */
  value?: string | null;
  avgCost?: string | null;
};

export async function listProducts(db: DbClient, actor: Actor, opts: { q?: string; classification?: string; category?: string; low?: boolean; inactive?: boolean; warehouseId?: string } = {}): Promise<ProductListRow[]> {
  assertPermission(actor, "inventory:view");
  const q = normalizeDigits(opts.q ?? "").trim().slice(0, 80);
  const rows = await db.productPreset.findMany({
    where: {
      ...(opts.inactive ? {} : { isActive: true }),
      ...((CLASSIFICATIONS as readonly string[]).includes(opts.classification ?? "") ? { classification: opts.classification } : {}),
      ...(opts.category ? { category: opts.category } : {}),
      ...(opts.warehouseId && UUID.test(opts.warehouseId) ? { warehouseId: opts.warehouseId } : {}),
      ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { category: { contains: q, mode: "insensitive" } }, { variant: { contains: q, mode: "insensitive" } }, { department: { name: { contains: q, mode: "insensitive" } } }] } : {}),
    },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true, classification: true, category: true, unit: true, availability: true, sizes: true, isActive: true, materialKind: true, minStock: true, variant: true, warehouse: { select: { name: true } }, department: { select: { name: true } }, balances: { select: { onHand: true, reserved: true, avgCost: true } }, requirements: { where: { status: "OPEN" }, select: { id: true } } },
  });
  const nums = await requirementNumbers(db, rows.flatMap((r) => r.requirements.map((x) => x.id)));
  const costs = canSeeCosts(actor);
  const out = rows.map((r) => {
    const onHand = r.balances.reduce((s, b) => s + decimalToMilli(b.onHand), 0n);
    const reserved = r.balances.reduce((s, b) => s + decimalToMilli(b.reserved), 0n);
    const value = r.balances.reduce((s, b) => s + (b.avgCost ? lineCostCents(decimalToMilli(b.onHand), cost4FromDecimal(b.avgCost)!) : 0n), 0n);
    const open = r.requirements.reduce((s, x) => {
      const n = nums.get(x.id);
      return s + (n ? (n.required - n.consumed > 0n ? n.required - n.consumed : 0n) : 0n);
    }, 0n);
    const min = r.minStock === null ? null : decimalToMilli(r.minStock);
    return {
      id: r.id,
      name: r.name,
      classification: r.classification,
      category: r.category,
      unit: r.unit,
      availability: r.availability,
      sizes: r.sizes,
      isActive: r.isActive,
      materialKind: r.materialKind,
      variant: r.variant,
      warehouse: r.warehouse?.name ?? null,
      department: r.department?.name ?? null,
      onHand: milliToString(onHand),
      reserved: milliToString(reserved),
      available: milliToString(onHand - reserved),
      requiredOpen: milliToString(open),
      minStock: min === null ? null : milliToString(min),
      low: min !== null && onHand - reserved < min,
      ...(costs ? { value: centsToDecimalString(value), avgCost: null } : {}),
    } satisfies ProductListRow;
  });
  return opts.low ? out.filter((r) => r.low) : out;
}

export async function getProduct(db: DbClient, actor: Actor, productId: string) {
  assertPermission(actor, "inventory:view");
  if (!UUID.test(productId)) return null;
  const p = await db.productPreset.findUnique({
    where: { id: productId },
    include: { defaultSupplier: { select: { id: true, name: true } }, balances: { orderBy: { sizeLabel: "asc" } }, requirements: { where: { status: "OPEN" }, include: { order: { select: { id: true, number: true, code: true, title: true } } } } },
  });
  if (!p) return null;
  const costs = canSeeCosts(actor);
  const nums = await requirementNumbers(db, p.requirements.map((r) => r.id));
  const sizes = p.sizes.length > 0 ? p.sizes : [""];
  return {
    id: p.id,
    name: p.name,
    classification: p.classification,
    category: p.category,
    unit: p.unit,
    availability: p.availability,
    sizes: p.sizes,
    isActive: p.isActive,
    materialKind: p.materialKind,
    warehouseId: p.warehouseId,
    departmentId: p.departmentId,
    variant: p.variant,
    minStock: p.minStock === null ? null : milliToString(decimalToMilli(p.minStock)),
    notes: p.notes,
    defaultSupplier: p.defaultSupplier,
    balances: sizes.map((s) => {
      const b = p.balances.find((x) => x.sizeLabel === s);
      const onHand = b ? decimalToMilli(b.onHand) : 0n;
      const reserved = b ? decimalToMilli(b.reserved) : 0n;
      return { size: s, onHand: milliToString(onHand), reserved: milliToString(reserved), available: milliToString(onHand - reserved), ...(costs ? { avgCost: b?.avgCost ? cost4ToDecimal(cost4FromDecimal(b.avgCost)!) : null } : {}) };
    }),
    requirements: p.requirements.map((r) => {
      const n = nums.get(r.id)!;
      return { id: r.id, size: r.sizeLabel, purpose: r.purpose, order: r.order, orderGroupId: r.orderGroupId, required: milliToString(n.required), reserved: milliToString(n.reserved), consumed: milliToString(n.consumed), onOrder: milliToString(n.onOrder), received: milliToString(n.received), toProcure: milliToString(n.toProcure) };
    }),
  };
}

export const MOVEMENTS_PAGE_SIZE = 40;

export async function listMovements(db: DbClient, actor: Actor, opts: { productId?: string; type?: string; orderId?: string; from?: string; to?: string; page?: number } = {}) {
  assertPermission(actor, "inventory:view");
  const where: Prisma.StockMovementWhereInput = {
    ...(opts.productId && UUID.test(opts.productId) ? { productId: opts.productId } : {}),
    ...(opts.orderId && UUID.test(opts.orderId) ? { orderId: opts.orderId } : {}),
    ...((MOVEMENT_TYPES as readonly string[]).includes(opts.type ?? "") ? { type: opts.type } : {}),
    ...(opts.from || opts.to ? { movementDate: { ...(opts.from && isValidDateString(opts.from) ? { gte: dateFromString(opts.from) } : {}), ...(opts.to && isValidDateString(opts.to) ? { lte: dateFromString(opts.to) } : {}) } } : {}),
  };
  const total = await db.stockMovement.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / MOVEMENTS_PAGE_SIZE));
  const page = Math.min(Math.max(1, opts.page ?? 1), pageCount);
  const rows = await db.stockMovement.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * MOVEMENTS_PAGE_SIZE,
    take: MOVEMENTS_PAGE_SIZE,
    include: { product: { select: { name: true } }, order: { select: { id: true, number: true, code: true } }, supplier: { select: { id: true, name: true } }, recordedBy: { select: { name: true } }, reversedBy: { select: { id: true } } },
  });
  const costs = canSeeCosts(actor);
  return {
    total,
    page,
    pageCount,
    items: rows.map((m) => ({
      id: m.id,
      date: dateToString(m.movementDate),
      createdAt: m.createdAt,
      type: m.type as MovementType,
      product: { id: m.productId, name: m.product.name },
      size: m.sizeLabel,
      quantity: milliToString(decimalToMilli(m.quantity)),
      unit: m.unit,
      order: m.order,
      orderGroupId: m.orderGroupId,
      procurementId: m.procurementId,
      supplier: m.supplier,
      notes: m.notes,
      by: m.recordedBy.name,
      reversed: m.reversedBy !== null,
      reversalOfId: m.reversalOfId,
      fromDelivery: m.deliveryId !== null,
      ...(costs ? { unitCost: m.unitCost === null ? null : cost4ToDecimal(cost4FromDecimal(m.unitCost)!), totalCost: m.totalCost?.toString() ?? null } : {}),
    })),
  };
}

/** Open requirements across orders (procurement planning). */
export async function listOpenRequirements(db: DbClient, actor: Actor) {
  assertPermission(actor, "inventory:view");
  const reqs = await db.materialRequirement.findMany({
    where: { status: "OPEN", order: { archivedAt: null, status: { not: "CANCELLED" } } },
    orderBy: { createdAt: "asc" },
    include: { product: { select: { id: true, name: true, unit: true, availability: true, defaultSupplierId: true } }, order: { select: { id: true, number: true, code: true, title: true, customer: { select: { name: true } } } }, orderGroup: { select: { position: true, name: true } } },
  });
  const nums = await requirementNumbers(db, reqs.map((r) => r.id));
  const balances = await db.stockBalance.findMany({ where: { productId: { in: [...new Set(reqs.map((r) => r.productId))] } } });
  return reqs
    .map((r) => {
      const n = nums.get(r.id)!;
      const b = balances.find((x) => x.productId === r.productId && x.sizeLabel === r.sizeLabel);
      const free = b ? decimalToMilli(b.onHand) - decimalToMilli(b.reserved) : 0n;
      return {
        id: r.id,
        purpose: r.purpose,
        product: r.product,
        size: r.sizeLabel,
        order: r.order,
        item: r.orderGroup.name ?? `البند ${r.orderGroup.position}`,
        orderGroupId: r.orderGroupId,
        required: milliToString(n.required),
        reserved: milliToString(n.reserved),
        consumed: milliToString(n.consumed),
        onOrder: milliToString(n.onOrder),
        received: milliToString(n.received),
        toProcure: milliToString(n.toProcure),
        availableNow: milliToString(free > 0n ? free : 0n),
        done: n.consumed >= n.required,
      };
    })
    .filter((r) => !r.done);
}

/**
 * Purchases with what was received and what we owe for it (received × unit
 * cost). This is the visible, source-referenced supplier OBLIGATION of
 * inventory purchases; paying it through the treasury is a Phase 3 step.
 */
export async function listProcurements(db: DbClient, actor: Actor, opts: { supplierId?: string; open?: boolean } = {}) {
  assertPermission(actor, "inventory:view");
  const costs = canSeeCosts(actor);
  const rows = await db.procurement.findMany({
    where: { ...(opts.supplierId && UUID.test(opts.supplierId) ? { supplierId: opts.supplierId } : {}) },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { product: { select: { id: true, name: true, unit: true } }, supplier: { select: { id: true, name: true } }, order: { select: { id: true, number: true, code: true } }, receipts: { select: { quantity: true } } },
  });
  const out = rows.map((p) => {
    const received = p.receipts.reduce((s, m) => s + decimalToMilli(m.quantity), 0n);
    const ordered = decimalToMilli(p.orderedQty);
    const status = p.status === "CANCELLED" ? "CANCELLED" : received <= 0n ? "ORDERED" : received >= ordered ? "RECEIVED" : "PARTIAL";
    return {
      id: p.id,
      createdAt: p.createdAt,
      product: p.product,
      size: p.sizeLabel,
      supplier: p.supplier,
      order: p.order,
      requirementId: p.requirementId,
      ordered: milliToString(ordered),
      received: milliToString(received),
      remaining: milliToString(p.status === "CANCELLED" || ordered - received < 0n ? 0n : ordered - received),
      status,
      ...(costs ? { unitCost: cost4ToDecimal(cost4FromDecimal(p.unitCost)!), obligation: centsToDecimalString(lineCostCents(received, cost4FromDecimal(p.unitCost)!)) } : {}),
    };
  });
  return opts.open ? out.filter((p) => p.status === "ORDERED" || p.status === "PARTIAL") : out;
}

/** Σ received × unit cost per supplier (inventory purchases only). Needs inventory costs. */
export async function supplierObligations(db: DbClient, actor: Actor, supplierId?: string) {
  if (!canSeeCosts(actor)) throw new AppError("FORBIDDEN");
  const rows = await listProcurements(db, actor, { supplierId });
  const bySupplier = new Map<string, { supplier: { id: string; name: string }; amount: bigint; purchases: number }>();
  for (const r of rows) {
    if (!r.supplier) continue;
    const cur = bySupplier.get(r.supplier.id) ?? { supplier: r.supplier, amount: 0n, purchases: 0 };
    cur.amount += parseMoney(r.obligation ?? "0") ?? 0n;
    cur.purchases += 1;
    bySupplier.set(r.supplier.id, cur);
  }
  return [...bySupplier.values()].map((x) => ({ ...x, amount: centsToDecimalString(x.amount) }));
}

/** Integrity check: every balance equals Σ its movements (used by tests and the admin screen). */
export async function reconcileBalances(db: DbClient): Promise<{ productId: string; sizeLabel: string; balance: string; ledger: string }[]> {
  const rows = await db.$queryRaw<{ product_id: string; size_label: string; balance: string; ledger: string }[]>`
    SELECT b.product_id, b.size_label, b.on_hand::text AS balance, COALESCE(SUM(m.quantity), 0)::text AS ledger
    FROM stock_balances b LEFT JOIN stock_movements m ON m.product_id = b.product_id AND m.size_label = b.size_label
    GROUP BY b.product_id, b.size_label, b.on_hand
    HAVING b.on_hand <> COALESCE(SUM(m.quantity), 0)`;
  return rows.map((r) => ({ productId: r.product_id, sizeLabel: r.size_label, balance: r.balance, ledger: r.ledger }));
}
