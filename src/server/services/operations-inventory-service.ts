import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { PaymentMethod } from "@/generated/prisma/enums";
import { assertPermission, hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { decimalToMilli, milliToString, parseUnitQuantity } from "@/lib/inventory/config";
import { centsToDecimalString } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { MONTH_RE } from "@/lib/period/month";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { departmentGrants } from "./department-access";
import { cost4FromDecimal, cost4ToDecimal, costFrom, createProduct, insertProcurement, lineCostCents, postMovement, qtyFor } from "./inventory-service";
import { insertOutgoingPayment } from "./outgoing-payment-service";

/**
 * Phase 1 operations on top of the existing inventory ledger (no parallel
 * stock or accounting):
 *  - «المشتريات»: one screen = procurement + PURCHASE_RECEIPT movement (+ the
 *    payment out of the treasury when paid now). Purchases are inventory, not
 *    operating expenses: they reach department reports as «مشتريات» and become
 *    a cost only when consumed — never twice.
 *  - Warehouse views: a product belongs to one warehouse; balances stay on the product.
 *  - «مخزون الطباعة»: equipment units, outside the stock ledger.
 *  - «الجرد الشهري»: counts never change stock by themselves; an approved
 *    difference posts exactly one ADJUSTMENT movement per count line.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

function firstIssue(error: z.ZodError): never {
  const i = error.issues[0]!;
  bad(String(i.path[0] ?? "form"), i.message);
}

/** Deterministic UUID-shaped key derived from another key (retries map to the same rows). */
function derivedKey(key: string, salt: string): string {
  const h = createHash("sha256").update(`${key}:${salt}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function activeDepartment(db: DbClient, id: string | null | undefined, field = "departmentId") {
  if (!id) return null;
  const d = UUID.test(id) ? await db.department.findUnique({ where: { id }, select: { id: true, isActive: true } }) : null;
  if (!d || !d.isActive) bad(field, "القسم مش موجود");
  return d.id;
}

/** Departments whose products a non-inventory user may see (their own grants). null = everything. */
async function inventoryScope(db: DbClient, actor: Actor): Promise<string[] | null> {
  if (isOwner(actor) || hasPermission(actor, "inventory:view")) return null;
  // Phase 3: only departments where the account was given «المخزن».
  const grants = (await departmentGrants(db, actor)).filter((g) => g.canViewInventory);
  if (grants.length === 0) throw new AppError("FORBIDDEN");
  return grants.map((g) => g.departmentId);
}

// ───────────────────────────── Warehouses ─────────────────────────────

export async function listWarehouses(db: DbClient) {
  return db.warehouse.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, key: true, name: true, departmentId: true } });
}

// ───────────────────────────── Products in a warehouse (with opening stock) ─────────────────────────────

const warehouseProductSchema = z.object({
  idempotencyKey: z.uuid(),
  warehouseId: z.uuid({ error: "اختار المخزن" }),
  departmentId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  variant: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
  openingQuantity: z.union([z.string(), z.number()]).optional().nullable(),
  openingUnitCost: z.string().optional().nullable(),
});

/**
 * «منتج جديد في المخزن»: the ONE product catalog row (createProduct rules: no
 * duplicate names) + its warehouse, department, colour / type and minimum.
 * An initial quantity is an OPENING movement (audited), never a bare balance.
 */
export async function createWarehouseProduct(db: PrismaClient, actor: Actor, payload: Record<string, unknown>) {
  assertPermission(actor, "inventory:manage");
  const parsed = warehouseProductSchema.safeParse(payload);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  const prior = await db.stockMovement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { productId: true } });
  if (prior) return { productId: prior.productId, created: false };
  const warehouse = await db.warehouse.findUnique({ where: { id: input.warehouseId }, select: { id: true, departmentId: true, isActive: true } });
  if (!warehouse?.isActive) bad("warehouseId", "المخزن مش موجود");
  const departmentId = (await activeDepartment(db, input.departmentId)) ?? warehouse.departmentId;
  const hasOpening = input.openingQuantity !== undefined && input.openingQuantity !== null && String(input.openingQuantity).trim() !== "" && Number(normalizeDigits(String(input.openingQuantity))) !== 0;
  let openingQty: bigint | null = null;
  let openingCost: bigint | null = null;
  if (hasOpening) {
    assertPermission(actor, "inventory:adjust");
    // Validated BEFORE the product exists, so a bad quantity never leaves a product without its opening stock.
    openingQty = parseUnitQuantity(input.openingQuantity, String(payload.unit ?? ""));
    if (openingQty === null || openingQty <= 0n) bad("openingQuantity", "اكتب الكمية الافتتاحية بالأرقام");
    openingCost = costFrom(input.openingUnitCost ?? undefined, "openingUnitCost");
  }
  const { productId } = await createProduct(db, actor, { ...payload, warehouseId: warehouse.id, departmentId, variant: input.variant });
  if (openingQty !== null) {
    const qty = openingQty;
    await db.$transaction((tx) =>
      postMovement(tx, actor, { productId, size: "", type: "OPENING", quantity: qty, date: todayDateString(), unitCost4: openingCost, idempotencyKey: input.idempotencyKey, sourceRef: `opening:${productId}`, notes: "رصيد افتتاحي مع إضافة المنتج" }),
    );
  }
  return { productId, created: true };
}

// ───────────────────────────── Purchases («المشتريات») ─────────────────────────────

const PAY_METHODS = [PaymentMethod.CASH, PaymentMethod.BANK_TRANSFER, PaymentMethod.INSTAPAY, PaymentMethod.VODAFONE_CASH, PaymentMethod.OTHER] as const;

const purchaseSchema = z.object({
  idempotencyKey: z.uuid(),
  productId: z.uuid({ error: "اختار المنتج أو الخامة" }),
  size: z.string().max(24).optional().default(""),
  departmentId: z.uuid({ error: "اختار القسم" }),
  quantity: z.union([z.string(), z.number()]),
  unitCost: z.string({ error: "اكتب سعر الوحدة" }),
  date: z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل"),
  supplierId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
  /** CREDIT = owed to the supplier («آجل»); PAID = paid now from a treasury account. */
  payment: z.enum(["CREDIT", "PAID"]),
  method: z.enum(PAY_METHODS).optional(),
  accountId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
});

export type PurchaseResult = { procurementId: string; movementId: string; total: string; created: boolean };

/**
 * Registers a purchase in ONE transaction: procurement (allocated to the
 * department) → PURCHASE_RECEIPT movement (stock up, moving average) → when
 * paid now, the payment out of the chosen treasury account against that
 * purchase. On credit the supplier is owed received × price (supplier
 * account). Idempotent per request key: a retry never adds stock or debt twice.
 */
export async function registerPurchase(db: PrismaClient, actor: Actor, payload: unknown): Promise<PurchaseResult> {
  assertPermission(actor, "inventory:receive");
  const parsed = purchaseSchema.safeParse(payload);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  if (input.payment === "CREDIT" && !input.supplierId) bad("supplierId", "الشراء الآجل لازم يبقى على مورد — اختار المورد أو سجّله مدفوع");
  if (input.payment === "PAID") assertPermission(actor, "payables:pay");
  const replay = async (): Promise<PurchaseResult | null> => {
    const m = await db.stockMovement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, procurementId: true, totalCost: true } });
    return m ? { procurementId: m.procurementId!, movementId: m.id, total: m.totalCost?.toString() ?? "0", created: false } : null;
  };
  const prior = await replay();
  if (prior) return prior;
  const qty = await qtyFor(db, input.productId, input.quantity);
  const cost = costFrom(input.unitCost);
  if (cost === null) bad("unitCost", "اكتب سعر الوحدة");
  try {
    return await db.$transaction(async (tx) => {
      const departmentId = await activeDepartment(tx, input.departmentId);
      const proc = await insertProcurement(tx, actor, { productId: input.productId, size: input.size, supplierId: input.supplierId ?? null, quantity: qty, unitCost4: cost, idempotencyKey: derivedKey(input.idempotencyKey, "procurement"), notes: input.notes, departmentId });
      const mv = await postMovement(tx, actor, { productId: input.productId, size: input.size, type: "PURCHASE_RECEIPT", quantity: qty, date: input.date, unitCost4: cost, procurementId: proc.id, supplierId: input.supplierId ?? null, idempotencyKey: input.idempotencyKey, notes: input.notes });
      const total = lineCostCents(qty, cost);
      if (input.payment === "PAID" && total > 0n) {
        await insertOutgoingPayment(tx, actor, { kind: "purchase", targetId: proc.id, amount: total, paidAt: input.date, method: input.method ?? "CASH", accountId: input.accountId, notes: input.notes, idempotencyKey: derivedKey(input.idempotencyKey, "payment") });
      }
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PROCUREMENT_CREATED, entityType: "Procurement", entityId: proc.id, metadata: { via: "purchase-screen", departmentId, payment: input.payment, total: centsToDecimalString(total), movementId: mv.id } });
      return { procurementId: proc.id, movementId: mv.id, total: centsToDecimalString(total), created: true };
    });
  } catch (error) {
    const again = await replay();
    if (again && (isUniqueViolation(error) || error instanceof AppError)) return again;
    throw error;
  }
}

/** Purchase history of a period (optionally one department), with payment status. */
export async function listPurchases(db: DbClient, actor: Actor, opts: { from: string; to: string; departmentId?: string }) {
  assertPermission(actor, "inventory:view");
  const costs = isOwner(actor) || hasPermission(actor, "inventory:view-costs");
  const rows = await db.stockMovement.findMany({
    where: { type: "PURCHASE_RECEIPT", movementDate: { gte: dateFromString(opts.from), lte: dateFromString(opts.to) }, ...(opts.departmentId && UUID.test(opts.departmentId) ? { procurement: { departmentId: opts.departmentId } } : {}) },
    orderBy: [{ movementDate: "desc" }, { createdAt: "desc" }],
    take: 300,
    include: {
      product: { select: { id: true, name: true, unit: true } },
      supplier: { select: { id: true, name: true } },
      recordedBy: { select: { name: true } },
      procurement: { select: { id: true, department: { select: { id: true, name: true } }, payments: { where: { voidedAt: null }, select: { amount: true } } } },
    },
  });
  return rows.map((m) => {
    const total = m.totalCost ? BigInt(Math.round(Number(m.totalCost.toString()) * 100)) : 0n;
    const paid = (m.procurement?.payments ?? []).reduce((s, p) => s + BigInt(Math.round(Number(p.amount.toString()) * 100)), 0n);
    return {
      id: m.id,
      date: dateToString(m.movementDate),
      product: m.product,
      size: m.sizeLabel,
      quantity: milliToString(decimalToMilli(m.quantity)),
      unit: m.unit,
      department: m.procurement?.department ?? null,
      supplier: m.supplier,
      notes: m.notes,
      by: m.recordedBy.name,
      status: paid <= 0n ? "CREDIT" : paid >= total ? "PAID" : "PARTIAL",
      ...(costs ? { unitCost: m.unitCost ? cost4ToDecimal(cost4FromDecimal(m.unitCost)!) : null, total: centsToDecimalString(total) } : {}),
    };
  });
}

/** Inventory purchases per department in a period (reporting: purchases are stock, not expenses). */
export async function purchasesByDepartment(db: DbClient, range: { from: string; to: string }) {
  const rows = await db.$queryRaw<{ department_id: string | null; total: string }[]>`
    SELECT p.department_id, COALESCE(SUM(m.total_cost), 0)::text AS total
    FROM stock_movements m JOIN procurements p ON p.id = m.procurement_id
    WHERE m.type = 'PURCHASE_RECEIPT' AND m.movement_date BETWEEN ${range.from}::date AND ${range.to}::date
    GROUP BY p.department_id`;
  return new Map(rows.map((r) => [r.department_id, r.total]));
}

// ───────────────────────────── Inventory search ─────────────────────────────

export type InventoryRow = {
  id: string;
  name: string;
  variant: string | null;
  classification: string;
  materialKind: string | null;
  unit: string;
  warehouse: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
  onHand: string;
  reserved: string;
  available: string;
  minStock: string | null;
  low: boolean;
};

/**
 * «بحث في المخزن»: products and raw materials in the viewer's scope (inventory
 * users: everything; department members: their departments' products only)
 * with recorded, reserved and available (= recorded − reserved) quantities.
 */
export async function searchInventory(db: DbClient, actor: Actor, opts: { q?: string; warehouseId?: string; departmentId?: string } = {}): Promise<InventoryRow[]> {
  const scope = await inventoryScope(db, actor);
  const q = normalizeDigits(opts.q ?? "").trim().slice(0, 80);
  const where: Prisma.ProductPresetWhereInput = {
    isActive: true,
    ...(scope ? { departmentId: { in: scope } } : {}),
    ...(opts.warehouseId && UUID.test(opts.warehouseId) ? { warehouseId: opts.warehouseId } : {}),
    ...(opts.departmentId && UUID.test(opts.departmentId) ? { AND: [{ departmentId: opts.departmentId }] } : {}),
    ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { variant: { contains: q, mode: "insensitive" } }, { category: { contains: q, mode: "insensitive" } }] } : {}),
  };
  const rows = await db.productPreset.findMany({
    where,
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    take: 500,
    select: { id: true, name: true, variant: true, classification: true, materialKind: true, unit: true, minStock: true, warehouse: { select: { id: true, name: true } }, department: { select: { id: true, name: true } }, balances: { select: { onHand: true, reserved: true } } },
  });
  return rows.map((r) => {
    const onHand = r.balances.reduce((s, b) => s + decimalToMilli(b.onHand), 0n);
    const reserved = r.balances.reduce((s, b) => s + decimalToMilli(b.reserved), 0n);
    const min = r.minStock === null ? null : decimalToMilli(r.minStock);
    return {
      id: r.id,
      name: r.name,
      variant: r.variant,
      classification: r.classification,
      materialKind: r.materialKind,
      unit: r.unit,
      warehouse: r.warehouse,
      department: r.department,
      onHand: milliToString(onHand),
      reserved: milliToString(reserved),
      available: milliToString(onHand - reserved),
      minStock: min === null ? null : milliToString(min),
      low: min !== null && onHand - reserved < min,
    };
  });
}

// ───────────────────────────── Equipment («مخزون الطباعة») ─────────────────────────────

export const EQUIPMENT_CONDITIONS = ["READY", "NEEDS_REPAIR", "OUT_OF_SERVICE"] as const;
export type EquipmentCondition = (typeof EQUIPMENT_CONDITIONS)[number];
export const EQUIPMENT_CONDITION_LABELS: Record<EquipmentCondition, string> = { READY: "جاهزة للاستخدام", NEEDS_REPAIR: "تحتاج إلى إصلاح", OUT_OF_SERVICE: "خارج الخدمة" };

const equipmentSchema = z.object({
  name: z.string({ error: "اكتب اسم الماكينة" }).trim().min(1, "اكتب اسم الماكينة").max(80),
  departmentId: z.uuid().optional().nullable().or(z.literal("").transform(() => null)),
  quantity: z.coerce.number({ error: "اكتب العدد" }).int("العدد رقم صحيح").min(1, "العدد 1 على الأقل").max(50, "أقصى عدد 50"),
  condition: z.enum(EQUIPMENT_CONDITIONS).default("READY"),
  notes: z.string().trim().max(500).optional().nullable().transform((v) => v || null),
});

/** Adds N units of a machine; each unit gets its own code and condition. */
export async function createEquipment(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:manage");
  const parsed = equipmentSchema.safeParse(payload);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const departmentId = await activeDepartment(tx, input.departmentId);
    const existing = await tx.equipmentUnit.count({ where: { name: input.name } });
    const ids: string[] = [];
    for (let i = 1; i <= input.quantity; i++) {
      const row = await tx.equipmentUnit.create({ data: { name: input.name, code: `${input.name} #${existing + i}`, departmentId, condition: input.condition, notes: input.notes, createdById: actor.id }, select: { id: true } });
      ids.push(row.id);
    }
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.INVENTORY_PRODUCT_CREATED, entityType: "EquipmentUnit", entityId: ids[0]!, metadata: { equipment: true, name: input.name, units: ids.length, departmentId, condition: input.condition } });
    return { ids };
  });
}

/** Changes ONE unit's condition (audited with before / after). */
export async function setEquipmentCondition(db: PrismaClient, actor: Actor, payload: { id: unknown; condition: unknown; notes?: unknown }) {
  assertPermission(actor, "inventory:manage");
  const id = z.uuid().safeParse(payload.id);
  const condition = z.enum(EQUIPMENT_CONDITIONS).safeParse(payload.condition);
  if (!id.success) throw new AppError("NOT_FOUND", "الماكينة مش موجودة");
  if (!condition.success) bad("condition", "اختار الحالة");
  const notes = typeof payload.notes === "string" && payload.notes.trim() ? payload.notes.trim().slice(0, 500) : undefined;
  return db.$transaction(async (tx) => {
    const before = await tx.equipmentUnit.findUnique({ where: { id: id.data } });
    if (!before) throw new AppError("NOT_FOUND", "الماكينة مش موجودة");
    if (before.condition === condition.data && !notes) return { changed: false };
    await tx.equipmentUnit.update({ where: { id: id.data }, data: { condition: condition.data, ...(notes ? { notes } : {}) } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.INVENTORY_PRODUCT_UPDATED, entityType: "EquipmentUnit", entityId: id.data, metadata: { from: before.condition, to: condition.data, notes: notes ?? null, departmentId: before.departmentId } });
    return { changed: true };
  });
}

export async function listEquipment(db: DbClient, actor: Actor) {
  const scope = await inventoryScope(db, actor);
  return db.equipmentUnit.findMany({
    where: { isActive: true, ...(scope ? { departmentId: { in: scope } } : {}) },
    orderBy: [{ name: "asc" }, { code: "asc" }],
    select: { id: true, name: true, code: true, condition: true, notes: true, updatedAt: true, department: { select: { id: true, name: true } } },
  });
}

// ───────────────────────────── Monthly inventory count («الجرد الشهري») ─────────────────────────────

/**
 * Opens (or returns) the count of a month for one warehouse (or all). Lines are
 * the active products (+ sizes) in that scope; each line snapshots the
 * recorded quantity when it is checked.
 */
export async function openInventoryCount(db: PrismaClient, actor: Actor, payload: { month: unknown; warehouseId?: unknown; countDate?: unknown }) {
  assertPermission(actor, "inventory:adjust");
  const month = typeof payload.month === "string" && MONTH_RE.test(payload.month) ? payload.month : null;
  if (!month || month > todayDateString().slice(0, 7)) bad("month", "اختار شهر صحيح");
  const warehouseId = typeof payload.warehouseId === "string" && UUID.test(payload.warehouseId) ? payload.warehouseId : null;
  const scopeKey = warehouseId ?? "all";
  // The day of the physical count (the month above is the REPORTING month — they are stored apart).
  const countDate = typeof payload.countDate === "string" && isValidDateString(payload.countDate) ? payload.countDate : todayDateString();
  if (countDate > todayDateString()) bad("countDate", "تاريخ الجرد مينفعش يكون في المستقبل");
  const existing = await db.inventoryCount.findUnique({ where: { month_scopeKey: { month, scopeKey } }, select: { id: true } });
  if (existing) return { countId: existing.id, created: false };
  try {
    return await db.$transaction(async (tx) => {
      if (warehouseId && !(await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true } }))) bad("warehouseId", "المخزن مش موجود");
      const count = await tx.inventoryCount.create({ data: { month, warehouseId, scopeKey, countDate: dateFromString(countDate), createdById: actor.id }, select: { id: true } });
      const products = await tx.productPreset.findMany({ where: { isActive: true, ...(warehouseId ? { warehouseId } : {}) }, select: { id: true, sizes: true } });
      const lines = products.flatMap((p) => (p.sizes.length > 0 ? p.sizes : [""]).map((size) => ({ countId: count.id, productId: p.id, sizeLabel: size })));
      if (lines.length > 0) await tx.inventoryCountLine.createMany({ data: lines });
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.STOCK_MOVEMENT_RECORDED, entityType: "InventoryCount", entityId: count.id, metadata: { opened: true, month, warehouseId, lines: lines.length } });
      return { countId: count.id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await db.inventoryCount.findUnique({ where: { month_scopeKey: { month, scopeKey } }, select: { id: true } });
      if (again) return { countId: again.id, created: false };
    }
    throw error;
  }
}

async function lockLine(tx: DbTransaction, lineId: string) {
  if (!UUID.test(lineId)) throw new AppError("NOT_FOUND", "السطر مش موجود");
  await tx.$queryRaw`SELECT id FROM inventory_count_lines WHERE id = ${lineId}::uuid FOR UPDATE`;
  const line = await tx.inventoryCountLine.findUnique({ where: { id: lineId }, include: { count: { select: { status: true, month: true } }, product: { select: { id: true, name: true, unit: true } } } });
  if (!line) throw new AppError("NOT_FOUND", "السطر مش موجود");
  return line;
}

const checkSchema = z.object({
  lineId: z.uuid(),
  countedQuantity: z.union([z.string(), z.number()]),
  reason: z.string().trim().max(200).optional().transform((v) => v || null),
  notes: z.string().trim().max(500).optional().transform((v) => v || null),
});

/**
 * ✓ one line: the counted quantity (shortage / surplus is counted − recorded).
 * Re-checking a line is allowed until its difference was adjusted.
 */
export async function checkCountLine(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "inventory:adjust");
  const parsed = checkSchema.safeParse(payload);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const line = await lockLine(tx, input.lineId);
    if (line.count.status !== "OPEN") throw new AppError("CONFLICT", "الجرد ده اتقفل");
    if (line.adjustmentId) throw new AppError("CONFLICT", "الفرق ده اتسوّى في المخزن بالفعل — مينفعش يتعدل");
    const counted = await qtyFor(tx, line.productId, input.countedQuantity);
    const bal = await tx.stockBalance.findUnique({ where: { productId_sizeLabel: { productId: line.productId, sizeLabel: line.sizeLabel } }, select: { onHand: true } });
    const recorded = bal ? decimalToMilli(bal.onHand) : 0n;
    if (counted !== recorded && !input.reason) bad("reason", "اكتب سبب العجز أو الزيادة");
    await tx.inventoryCountLine.update({ where: { id: line.id }, data: { countedQty: milliToString(counted), recordedQty: milliToString(recorded), checkedAt: new Date(), checkedById: actor.id, reason: input.reason, notes: input.notes } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.STOCK_MOVEMENT_RECORDED, entityType: "InventoryCountLine", entityId: line.id, metadata: { checked: true, productId: line.productId, size: line.sizeLabel, recorded: milliToString(recorded), counted: milliToString(counted), difference: milliToString(counted - recorded), reason: input.reason } });
    return { difference: milliToString(counted - recorded) };
  });
}

/**
 * Approves a checked line's difference: ONE ADJUSTMENT movement (valued at the
 * moving average, dated today) referenced from the line. A second approval —
 * a retry, a reopened screen — finds the reference and changes nothing.
 */
export async function adjustCountLine(db: PrismaClient, actor: Actor, payload: { lineId: unknown; postingDate?: unknown }) {
  assertPermission(actor, "inventory:adjust");
  const lineId = typeof payload.lineId === "string" ? payload.lineId : "";
  // Posting date of the adjustment (default today); a closed accounting month is refused by the ledger.
  const postingDate = typeof payload.postingDate === "string" && isValidDateString(payload.postingDate) ? payload.postingDate : todayDateString();
  if (postingDate > todayDateString()) bad("postingDate", "تاريخ التسوية مينفعش يكون في المستقبل");
  return db.$transaction(async (tx) => {
    const line = await lockLine(tx, lineId);
    if (line.adjustmentId) return { movementId: line.adjustmentId, created: false };
    if (!line.checkedAt || line.countedQty === null || line.recordedQty === null) throw new AppError("CONFLICT", "اعدّ المنتج الأول");
    const diff = decimalToMilli(line.countedQty) - decimalToMilli(line.recordedQty);
    if (diff === 0n) throw new AppError("CONFLICT", "مفيش فرق يتسوّى");
    const mv = await postMovement(tx, actor, {
      productId: line.productId,
      size: line.sizeLabel,
      type: "ADJUSTMENT",
      quantity: diff,
      date: postingDate,
      idempotencyKey: derivedKey(line.id, "count-adjustment"),
      sourceRef: `count-line:${line.id}`,
      notes: `جرد ${line.count.month}: ${diff < 0n ? "عجز" : "زيادة"} — ${line.reason ?? ""}`.trim(),
    });
    await tx.inventoryCountLine.update({ where: { id: line.id }, data: { adjustmentId: mv.id, adjustedAt: new Date(), postingDate: dateFromString(postingDate), approvedById: actor.id } });
    return { movementId: mv.id, created: true };
  });
}

export async function closeInventoryCount(db: PrismaClient, actor: Actor, countId: string) {
  assertPermission(actor, "inventory:adjust");
  if (!UUID.test(countId)) throw new AppError("NOT_FOUND", "الجرد مش موجود");
  const r = await db.inventoryCount.updateMany({ where: { id: countId, status: "OPEN" }, data: { status: "CLOSED", closedAt: new Date() } });
  if (r.count === 0) throw new AppError("CONFLICT", "الجرد مقفول بالفعل");
  await recordAudit(db, { userId: actor.id, action: AUDIT_ACTIONS.STOCK_MOVEMENT_RECORDED, entityType: "InventoryCount", entityId: countId, metadata: { closed: true } });
  return { closed: true };
}

export async function listInventoryCounts(db: DbClient, actor: Actor) {
  assertPermission(actor, "inventory:view");
  const rows = await db.inventoryCount.findMany({ orderBy: [{ month: "desc" }, { createdAt: "desc" }], take: 60, include: { warehouse: { select: { name: true } }, lines: { select: { checkedAt: true, countedQty: true, recordedQty: true, adjustmentId: true } } } });
  return rows.map((c) => ({
    id: c.id,
    month: c.month,
    warehouse: c.warehouse?.name ?? "كل المخازن",
    status: c.status,
    total: c.lines.length,
    checked: c.lines.filter((l) => l.checkedAt).length,
    differences: c.lines.filter((l) => l.countedQty !== null && l.recordedQty !== null && decimalToMilli(l.countedQty) !== decimalToMilli(l.recordedQty)).length,
    adjusted: c.lines.filter((l) => l.adjustmentId).length,
  }));
}

export async function getInventoryCount(db: DbClient, actor: Actor, countId: string) {
  assertPermission(actor, "inventory:view");
  if (!UUID.test(countId)) return null;
  const c = await db.inventoryCount.findUnique({
    where: { id: countId },
    include: {
      warehouse: { select: { name: true } },
      lines: {
        orderBy: [{ product: { sortOrder: "asc" } }, { product: { name: "asc" } }, { sizeLabel: "asc" }],
        include: { product: { select: { id: true, name: true, unit: true, variant: true, department: { select: { name: true } }, balances: { select: { sizeLabel: true, onHand: true } } } }, checkedBy: { select: { name: true } } },
      },
    },
  });
  if (!c) return null;
  return {
    id: c.id,
    month: c.month,
    countDate: c.countDate ? dateToString(c.countDate) : null,
    warehouse: c.warehouse?.name ?? "كل المخازن",
    status: c.status,
    lines: c.lines.map((l) => {
      const live = l.product.balances.find((b) => b.sizeLabel === l.sizeLabel);
      const recorded = l.recordedQty ?? live?.onHand ?? null;
      const counted = l.countedQty;
      return {
        id: l.id,
        product: { id: l.product.id, name: l.product.name, variant: l.product.variant },
        department: l.product.department?.name ?? null,
        size: l.sizeLabel,
        unit: l.product.unit,
        recorded: recorded === null ? "0" : milliToString(decimalToMilli(recorded)),
        counted: counted === null ? null : milliToString(decimalToMilli(counted)),
        difference: counted === null ? null : milliToString(decimalToMilli(counted) - (recorded === null ? 0n : decimalToMilli(recorded))),
        checked: l.checkedAt !== null,
        checkedAt: l.checkedAt,
        checkedBy: l.checkedBy?.name ?? null,
        reason: l.reason,
        notes: l.notes,
        adjusted: l.adjustmentId !== null,
        postingDate: l.postingDate ? dateToString(l.postingDate) : null,
      };
    }),
  };
}


