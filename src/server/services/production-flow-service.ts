import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { OrderStatus } from "@/generated/prisma/enums";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import { lockOrder } from "@/server/repositories/order-repository";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { itemInGrant, requireDepartment } from "./department-access";
import { requirementNumbers } from "./inventory-service";
import { canAccessOrder } from "./order-access";
import { loadGroupProgress, type GroupProgress } from "./production-service";
import { itemWorkflows, type ItemWorkflowView } from "./workflow-service";

/**
 * Multi-department production flow:
 *  - HANDOVERS: garments made by a manufacturing item handed to the decoration
 *    items that work on them (partial handovers: embroidery can start on the
 *    first 40 of 100). Never more than the manufacturing item has produced,
 *    nor more than the decoration item needs.
 *  - SHORTAGES («عجز»): declared pieces that won't be produced. Shown, never
 *    used to cut the invoiced quantity or to mark anything delivered.
 *  - the order's independent status DIMENSIONS (production, delivery,
 *    materials, cost, payment) — never one misleading status.
 */

const pieces = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isInteger(n) || n <= 0) {
    ctx.addIssue({ code: "custom", message: "اكتب العدد" });
    return z.NEVER;
  }
  return n;
});
const dateField = z.string().optional().transform((v) => (v && isValidDateString(v) ? v : todayDateString())).refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل");

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

/** Produced garments of a manufacturing item (or one size): its most advanced step or «جاهز». */
function producedOf(c: { stage: Partial<Record<string, number>>; ready: number }): number {
  return Math.max(c.ready, 0, ...Object.values(c.stage).map((v) => v ?? 0));
}

const handoverSchema = z.object({
  idempotencyKey: z.uuid(),
  dependentGroupId: z.uuid({ error: "اختار البند اللي هيستلم" }),
  /** The manufacturing item's size (sized items). */
  sourceSizeId: z.uuid().optional(),
  quantity: pieces,
  date: dateField,
  notes: z.string().trim().max(500).optional(),
});

/**
 * «تسليم قطع للقسم التاني»: N garments of the manufacturing item go to a
 * decoration item. `scope`: recorded from the manufacturing department's view.
 */
export async function recordHandover(db: PrismaClient, actor: Actor, payload: unknown, scope?: { departmentId: string }) {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  const parsed = handoverSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "quantity"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  const prior = await db.itemHandover.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  try {
    return await db.$transaction(async (tx) => {
      const dep = await tx.itemDependency.findUnique({ where: { dependentGroupId: input.dependentGroupId }, include: { source: { select: { id: true, departmentId: true, serviceType: true, order: { select: { status: true, hiddenFromDepartments: true } } } } } });
      if (!dep) throw new AppError("NOT_FOUND", "البند ده مش مربوط ببند تصنيع");
      if (!(await lockOrder(tx, dep.orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
      if (scope) {
        const grant = await requireDepartment(tx, actor, scope.departmentId, "record");
        if (!itemInGrant(dep.source, grant) || (dep.source.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "البند مش موجود");
      } else if (!(await canAccessOrder(tx, actor, dep.orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
      if (dep.source.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
      const groups = await loadGroupProgress(tx, dep.orderId);
      const src = groups.find((g) => g.id === dep.sourceGroupId)!;
      const dst = groups.find((g) => g.id === dep.dependentGroupId)!;
      let srcTarget: GroupProgress | GroupProgress["sizes"][number] = src;
      let dstNeed = dst.quantity;
      let dstReceived = dst.received;
      let label: string | null = null;
      if (src.sizes.length > 0) {
        const s = src.sizes.find((x) => x.id === input.sourceSizeId);
        if (!s) bad("sourceSizeId", "اختار المقاس");
        srcTarget = s;
        label = s.label;
        const ds = dst.sizes.find((x) => x.label === s.label);
        if (dst.sizes.length > 0 && !ds) bad("sourceSizeId", `البند اللي هيستلم مالوش مقاس ${s.label}`);
        if (ds) {
          dstNeed = ds.quantity;
          dstReceived = ds.received;
        } else {
          dstReceived = dst.received;
        }
      } else if (input.sourceSizeId) bad("sourceSizeId", "البند ده من غير مقاسات");
      // Handed over to this item already (of this size) vs. what was produced.
      const sentAll = groups.filter((g) => g.dependency?.sourceGroupId === src.id);
      const sentHere = label === null ? dst.received : (dst.sizes.find((x) => x.label === label)?.received ?? dst.received);
      const produced = producedOf(srcTarget);
      if (sentHere + input.quantity > produced) bad("quantity", `اتعمل من بند التصنيع ${produced}${label ? ` (مقاس ${label})` : ""} واتسلم منهم ${sentHere} للبند ده`);
      if (dstReceived + input.quantity > dstNeed) bad("quantity", `البند ده محتاج ${dstNeed}${label ? ` (مقاس ${label})` : ""} واستلم ${dstReceived}`);
      const row = await tx.itemHandover.create({
        data: { dependencyId: dep.id, sourceSizeId: input.sourceSizeId ?? null, quantity: input.quantity, handedAt: dateFromString(input.date), notes: input.notes ?? null, idempotencyKey: input.idempotencyKey, recordedById: actor.id },
        select: { id: true },
      });
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.HANDOVER_RECORDED, entityType: "ItemHandover", entityId: row.id, metadata: { orderId: dep.orderId, sourceGroupId: dep.sourceGroupId, dependentGroupId: dep.dependentGroupId, size: label, quantity: input.quantity, dependents: sentAll.length, ...(scope ? { departmentId: scope.departmentId, via: "department" } : {}) } });
      return { id: row.id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await db.itemHandover.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (again) return { id: again.id, created: false };
    }
    throw error;
  }
}

/** Void a handover — refused when the decoration item already worked on those garments. */
export async function voidHandover(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const id = z.uuid().safeParse(payload.id);
  const reason = z.string().trim().min(3).max(300).safeParse(payload.reason);
  if (!id.success) throw new AppError("NOT_FOUND", "التسليم مش موجود");
  if (!reason.success) bad("reason", "اكتب السبب");
  return db.$transaction(async (tx) => {
    const h = await tx.itemHandover.findUnique({ where: { id: id.data }, include: { dependency: true, sourceSize: { select: { label: true } } } });
    if (!h || h.voidedAt) throw new AppError("NOT_FOUND", "التسليم مش موجود أو ملغي");
    await lockOrder(tx, h.dependency.orderId);
    const dst = (await loadGroupProgress(tx, h.dependency.orderId)).find((g) => g.id === h.dependency.dependentGroupId)!;
    const t = h.sourceSize ? (dst.sizes.find((s) => s.label === h.sourceSize!.label) ?? dst) : dst;
    const worked = Math.max(t.ready, 0, ...Object.values(t.stage).map((v) => v ?? 0), ...Object.values(t.placement));
    if (t.received - h.quantity < worked) throw new AppError("CONFLICT", `البند اشتغل على ${worked} قطعة — ألغِ الإنتاج الأول`);
    await tx.itemHandover.update({ where: { id: h.id }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason.data } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.HANDOVER_VOIDED, entityType: "ItemHandover", entityId: h.id, metadata: { orderId: h.dependency.orderId, quantity: h.quantity, reason: reason.data } });
    return { orderId: h.dependency.orderId };
  });
}

const shortageSchema = z.object({
  orderGroupId: z.uuid(),
  orderGroupSizeId: z.uuid().optional(),
  placementId: z.uuid().optional(),
  quantity: pieces,
  reason: z.string({ error: "اكتب السبب" }).trim().min(3, "اكتب السبب").max(300),
});

/** «عجز»: declared, never more than what is still unfinished. Changes no quantity or delivery. */
export async function recordShortage(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "production:record");
  const parsed = shortageSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "quantity"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const g0 = await tx.orderGroup.findUnique({ where: { id: input.orderGroupId }, select: { orderId: true } });
    if (!g0 || !(await lockOrder(tx, g0.orderId)) || !(await canAccessOrder(tx, actor, g0.orderId))) throw new AppError("NOT_FOUND", "البند مش موجود");
    const g = (await loadGroupProgress(tx, g0.orderId)).find((x) => x.id === input.orderGroupId)!;
    const t = input.orderGroupSizeId ? g.sizes.find((s) => s.id === input.orderGroupSizeId) : g;
    if (!t) bad("orderGroupSizeId", "المقاس مش تبع البند");
    const p = input.placementId ? g.placements.find((x) => x.id === input.placementId) : undefined;
    if (input.placementId && !p) bad("placementId", "المكان مش تبع البند");
    const declared = await tx.itemShortage.aggregate({ where: { orderGroupId: g.id, voidedAt: null, orderGroupSizeId: input.orderGroupSizeId ?? null, placementId: input.placementId ?? null }, _sum: { quantity: true } });
    const done = p ? (t.placement[p.id] ?? 0) : t.ready;
    const need = p ? (input.orderGroupSizeId ? Math.min(t.quantity, p.quantity) : p.quantity) : t.quantity;
    const open = need - done - (declared._sum.quantity ?? 0);
    if (input.quantity > open) bad("quantity", `الباقي من غير إنتاج ${Math.max(0, open)} بس`);
    const row = await tx.itemShortage.create({ data: { orderGroupId: g.id, orderGroupSizeId: input.orderGroupSizeId ?? null, placementId: input.placementId ?? null, quantity: input.quantity, reason: input.reason, recordedById: actor.id }, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.SHORTAGE_RECORDED, entityType: "ItemShortage", entityId: row.id, metadata: { orderId: g0.orderId, orderGroupId: g.id, quantity: input.quantity, reason: input.reason } });
    return { id: row.id };
  });
}

export async function voidShortage(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const id = z.uuid().safeParse(payload.id);
  const reason = z.string().trim().min(3).max(300).safeParse(payload.reason);
  if (!id.success) throw new AppError("NOT_FOUND", "العجز مش موجود");
  if (!reason.success) bad("reason", "اكتب السبب");
  return db.$transaction(async (tx) => {
    const r = await tx.itemShortage.updateMany({ where: { id: id.data, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason.data } });
    if (r.count === 0) throw new AppError("CONFLICT", "العجز ملغي بالفعل");
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.SHORTAGE_VOIDED, entityType: "ItemShortage", entityId: id.data, metadata: { reason: reason.data } });
    return { changed: true };
  });
}

// ───────────────────────────── Placement handovers ─────────────────────────────

const placementHandoverSchema = z.object({
  idempotencyKey: z.uuid(),
  orderGroupId: z.uuid({ error: "اختار البند" }),
  placementId: z.uuid({ error: "اختار المكان" }),
  orderGroupSizeId: z.uuid().optional(),
  quantity: pieces,
  date: dateField,
  notes: z.string().trim().max(500).optional(),
});

/** Valid handed-over pieces per placement (and size) of one item. */
async function handedOf(db: DbClient, orderGroupId: string) {
  const rows = await db.placementHandover.groupBy({ by: ["placementId", "orderGroupSizeId"], where: { orderGroupId, voidedAt: null }, _sum: { quantity: true } });
  return (placementId: string, sizeId: string | null | undefined) =>
    rows.filter((r) => r.placementId === placementId && (sizeId === undefined || r.orderGroupSizeId === sizeId)).reduce((s, r) => s + (r._sum.quantity ?? 0), 0);
}

/**
 * «تسليم شغل مكان»: N pieces of ONE placement (of one size) handed over —
 * to the next department, or delivered as that placement's work. Independent
 * per placement; never more than that placement has produced (per size).
 * It is an INTERNAL / departmental delivery: it never counts physical
 * garments, never completes the order, never sets its delivery date and never
 * starts the customer-payment countdown (those come only from «تسليم قطع»).
 * `scope`: from a department view (membership + work type).
 */
export async function recordPlacementHandover(db: PrismaClient, actor: Actor, payload: unknown, scope?: { departmentId: string }) {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  const parsed = placementHandoverSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "quantity"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  const prior = await db.placementHandover.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  try {
    return await db.$transaction(async (tx) => {
      const g0 = await tx.orderGroup.findUnique({ where: { id: input.orderGroupId }, select: { id: true, orderId: true, departmentId: true, serviceType: true, order: { select: { status: true, hiddenFromDepartments: true } } } });
      if (!g0 || !(await lockOrder(tx, g0.orderId))) throw new AppError("NOT_FOUND", "البند مش موجود");
      if (scope) {
        const grant = await requireDepartment(tx, actor, scope.departmentId, "record");
        if (!itemInGrant(g0, grant) || (g0.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "البند مش موجود");
      } else if (!(await canAccessOrder(tx, actor, g0.orderId))) throw new AppError("NOT_FOUND", "البند مش موجود");
      // Twin request that waited on the lock: return its row.
      const twin = await tx.placementHandover.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (twin) return { id: twin.id, created: false };
      if (g0.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
      const g = (await loadGroupProgress(tx, g0.orderId)).find((x) => x.id === g0.id)!;
      const p = g.placements.find((x) => x.id === input.placementId);
      if (!p) bad("placementId", "المكان مش تبع البند ده");
      let produced: number;
      let label: string | null = null;
      if (g.sizes.length > 0) {
        const sz = g.sizes.find((x) => x.id === input.orderGroupSizeId);
        if (!sz) bad("orderGroupSizeId", "اختار المقاس");
        produced = sz.placement[p.id] ?? 0;
        label = sz.label;
      } else {
        if (input.orderGroupSizeId) bad("orderGroupSizeId", "البند ده من غير مقاسات");
        produced = g.placement[p.id] ?? 0;
      }
      const handed = (await handedOf(tx, g.id))(p.id, g.sizes.length > 0 ? input.orderGroupSizeId : undefined);
      if (handed + input.quantity > produced) {
        bad("quantity", `${p.label}${label ? ` مقاس ${label}` : ""}: اتعمل ${produced} واتسلم منهم ${handed} — المتاح للتسليم ${Math.max(0, produced - handed)} بس`);
      }
      const row = await tx.placementHandover.create({
        data: { orderId: g0.orderId, orderGroupId: g.id, placementId: p.id, orderGroupSizeId: input.orderGroupSizeId ?? null, quantity: input.quantity, handedAt: dateFromString(input.date), notes: input.notes ?? null, idempotencyKey: input.idempotencyKey, recordedById: actor.id },
        select: { id: true },
      });
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PLACEMENT_HANDOVER_RECORDED, entityType: "PlacementHandover", entityId: row.id, metadata: { orderId: g0.orderId, orderGroupId: g.id, placement: p.label, size: label, quantity: input.quantity, ...(scope ? { departmentId: scope.departmentId, via: "department" } : {}) } });
      return { id: row.id, created: true };
    });
  } catch (error) {
    // A twin that raced us committed first: return its row.
    const again = await db.placementHandover.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
    if (again) return { id: again.id, created: false };
    throw error;
  }
}

export async function voidPlacementHandover(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const id = z.uuid().safeParse(payload.id);
  const reason = z.string().trim().min(3).max(300).safeParse(payload.reason);
  if (!id.success) throw new AppError("NOT_FOUND", "التسليم مش موجود");
  if (!reason.success) bad("reason", "اكتب السبب");
  return db.$transaction(async (tx) => {
    const h = await tx.placementHandover.findUnique({ where: { id: id.data }, select: { orderId: true } });
    if (!h) throw new AppError("NOT_FOUND", "التسليم مش موجود");
    await lockOrder(tx, h.orderId);
    const r = await tx.placementHandover.updateMany({ where: { id: id.data, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason.data } });
    if (r.count === 0) throw new AppError("CONFLICT", "التسليم ده ملغي بالفعل");
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PLACEMENT_HANDOVER_VOIDED, entityType: "PlacementHandover", entityId: id.data, metadata: { orderId: h.orderId, reason: reason.data } });
    return { orderId: h.orderId };
  });
}

/** Handed-over pieces of a placement (+ size) — used to protect them when production is voided. */
export async function handedForPlacement(db: DbClient, orderGroupId: string, placementId: string, sizeId: string | null) {
  return (await handedOf(db, orderGroupId))(placementId, sizeId ?? undefined);
}

// ───────────────────────────── Operational view & status dimensions ─────────────────────────────

export type OrderDimensions = {
  production: "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED";
  delivery: "NONE" | "PARTIAL" | "FULL";
  /** WAITING: some item still needs material / products to be bought or reserved. */
  materials: "NONE" | "OK" | "WAITING";
  /** Operational delay: expected delivery passed and work / delivery remains. */
  delayed: boolean;
  /** Ready pieces not yet delivered. */
  readyToDeliver: boolean;
};

export const DIMENSION_LABELS = {
  production: { NOT_STARTED: "الإنتاج لسه مبدأش", IN_PROGRESS: "الإنتاج شغال", COMPLETED: "الإنتاج خلص" },
  delivery: { NONE: "لسه متسلمش حاجة", PARTIAL: "متسلم جزئيًا", FULL: "اتسلم بالكامل" },
  materials: { NONE: "مفيش خامات مطلوبة", OK: "الخامات موجودة", WAITING: "مستني خامات / مشتريات" },
} as const;

export function orderDimensions(groups: GroupProgress[], order: { status: OrderStatus; deliveryDate: string }, materialsWaiting: boolean | null): OrderDimensions {
  const required = groups.reduce((s, g) => s + g.quantity, 0);
  const ready = groups.reduce((s, g) => s + Math.min(g.ready, g.quantity), 0);
  const worked = groups.reduce((s, g) => s + g.worked, 0);
  const full = groups.length > 0 && groups.every((g) => g.delivered >= g.quantity);
  const anyDelivered = groups.some((g) => g.delivered > 0);
  const production = required > 0 && ready >= required ? "COMPLETED" : worked > 0 || ready > 0 ? "IN_PROGRESS" : "NOT_STARTED";
  const open = order.status === "NEW" || order.status === "IN_PROGRESS";
  return {
    production,
    delivery: full ? "FULL" : anyDelivered ? "PARTIAL" : "NONE",
    materials: materialsWaiting === null ? "NONE" : materialsWaiting ? "WAITING" : "OK",
    delayed: open && !full && order.deliveryDate < todayDateString(),
    readyToDeliver: groups.some((g) => !g.dependency && g.ready > g.delivered),
  };
}

export type ItemOperations = {
  id: string;
  label: string;
  departmentId: string | null;
  serviceType: string | null;
  quantity: number;
  produced: number;
  ready: number;
  delivered: number;
  remainingProduction: number;
  remainingDelivery: number;
  readyNotDelivered: number;
  shortage: number;
  sizes: { id: string; label: string }[];
  /** placement × size grid of required / done (items with placements). */
  /** placement × size: required / produced / handed over (internal placement delivery) / remaining. */
  matrix: { placementId: string; placement: string; sizes: { sizeId: string | null; size: string | null; required: number; done: number; handed: number; remaining: number }[] }[];
  dependency: { sourceGroupId: string; sourceLabel: string; received: number; receivedBySize: { size: string; received: number }[] } | null;
  dependents: { id: string; label: string }[];
  workflow: ItemWorkflowView | null;
  materials: { requirementId: string; product: string; productId: string; unit: string; size: string; purpose: string; required: string; reserved: string; consumed: string; onOrder: string; toProcure: string }[];
  shortages: { id: string; quantity: number; reason: string; size: string | null; placement: string | null; at: Date; by: string }[];
  /** The next valid action, for people on the floor. */
  next: string;
};

/** Everything the order's production card shows (no money). Needs production:view + access to the order. */
export async function getOrderOperations(db: DbClient, actor: Actor, orderId: string): Promise<{ items: ItemOperations[]; dimensions: OrderDimensions; deliveredOn: string | null } | null> {
  assertPermission(actor, "production:view");
  if (!(await canAccessOrder(db, actor, orderId, { includeArchived: true }))) return null;
  return buildOperations(db, orderId);
}

/**
 * A department member's view of the same card: ONLY the department's items
 * (and work types), quantities only. Hidden / unrelated orders look missing.
 */
export async function getDepartmentOperations(db: DbClient, actor: Actor, departmentId: string, orderId: string) {
  const grant = await requireDepartment(db, actor, departmentId, "work");
  const order = await db.order.findFirst({ where: { id: orderId, archivedAt: null, ...(grant.includeHidden ? {} : { hiddenFromDepartments: false }) }, select: { id: true } });
  if (!order) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const all = await buildOperations(db, orderId);
  if (!all) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const items = all.items.filter((i) => itemInGrant(i, grant));
  if (items.length === 0) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  return { items, canRecord: grant.canRecordProduction };
}

async function buildOperations(db: DbClient, orderId: string): Promise<{ items: ItemOperations[]; dimensions: OrderDimensions; deliveredOn: string | null } | null> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { status: true, deliveryDate: true, deliveredOn: true } });
  if (!order) return null;
  const groups = await loadGroupProgress(db, orderId);
  const ids = groups.map((g) => g.id);
  const handedRows = await db.placementHandover.groupBy({ by: ["orderGroupId", "placementId", "orderGroupSizeId"], where: { orderId, voidedAt: null }, _sum: { quantity: true } });
  const handed = (gid: string, pid: string, sid: string | null) => handedRows.filter((r) => r.orderGroupId === gid && r.placementId === pid && (sid === null || r.orderGroupSizeId === sid)).reduce((s, r) => s + (r._sum.quantity ?? 0), 0);
  const [workflows, shortages, reqs] = await Promise.all([
    itemWorkflows(db, ids),
    db.itemShortage.findMany({ where: { orderGroupId: { in: ids }, voidedAt: null }, include: { orderGroupSize: { select: { label: true } }, placement: { select: { label: true } }, recordedBy: { select: { name: true } } } }),
    db.materialRequirement.findMany({ where: { orderId, status: "OPEN" }, include: { product: { select: { name: true, unit: true } } } }),
  ]);
  const nums = await requirementNumbers(db, reqs.map((r) => r.id));
  let waiting: boolean | null = reqs.length > 0 ? false : null;
  const items: ItemOperations[] = groups.map((g) => {
    const produced = g.worked;
    const sh = shortages.filter((s) => s.orderGroupId === g.id);
    const mats = reqs.filter((r) => r.orderGroupId === g.id).map((r) => {
      const n = nums.get(r.id)!;
      if (n.required - n.consumed - n.reserved > 0n) waiting = true;
      return { requirementId: r.id, product: r.product.name, productId: r.productId, unit: r.product.unit, size: r.sizeLabel, purpose: r.purpose, required: milliToString(n.required), reserved: milliToString(n.reserved), consumed: milliToString(n.consumed), onOrder: milliToString(n.onOrder), toProcure: milliToString(n.toProcure) };
    });
    const wf = workflows.get(g.id) ?? null;
    const src = g.dependency ? groups.find((x) => x.id === g.dependency!.sourceGroupId) : undefined;
    const next = wf?.blocking.length
      ? `خلّص مرحلة «${wf.blocking[0]}»`
      : g.dependency && g.received < g.quantity && produced >= g.received
        ? "استنى استلام قطع من بند التصنيع"
        : mats.some((m) => decimalToMilli(m.toProcure) > 0n)
          ? "اطلب شراء الخامة الناقصة"
          : g.inventory.some((x) => x.purpose === "MATERIAL" && x.consumed <= 0)
            ? "سجّل الخامة المستهلكة"
            : g.ready < g.quantity
              ? g.operations.length > 0 ? "سجّل إنتاج" : "سجّل «جاهز»"
              : g.dependency
                ? "سلّم القطع لبند التصنيع (اتسلمت مع القطعة)"
                : g.delivered < g.quantity
                  ? "سلّم للعميل"
                  : "خلص ✓";
    return {
      id: g.id,
      label: g.label,
      departmentId: g.departmentId,
      serviceType: g.serviceType,
      quantity: g.quantity,
      produced,
      ready: g.ready,
      delivered: g.delivered,
      remainingProduction: Math.max(0, g.quantity - g.ready),
      remainingDelivery: Math.max(0, g.quantity - g.delivered),
      readyNotDelivered: Math.max(0, g.ready - g.delivered),
      shortage: sh.reduce((s, x) => s + x.quantity, 0),
      sizes: g.sizes.map((s) => ({ id: s.id, label: s.label })),
      matrix: g.placements.map((p) => ({
        placementId: p.id,
        placement: p.label,
        sizes:
          g.sizes.length > 0
            ? g.sizes.map((s) => {
                const required = p.quantity >= g.quantity ? s.quantity : Math.min(s.quantity, p.quantity);
                const done = s.placement[p.id] ?? 0;
                return { sizeId: s.id, size: s.label, required, done, handed: handed(g.id, p.id, s.id), remaining: Math.max(0, required - done) };
              })
            : [{ sizeId: null, size: null, required: p.quantity, done: g.placement[p.id] ?? 0, handed: handed(g.id, p.id, null), remaining: Math.max(0, p.quantity - (g.placement[p.id] ?? 0)) }],
      })),
      dependency: g.dependency && src ? { sourceGroupId: src.id, sourceLabel: src.label, received: g.received, receivedBySize: g.sizes.map((s) => ({ size: s.label, received: s.received })) } : null,
      dependents: g.dependents.map((id) => ({ id, label: groups.find((x) => x.id === id)?.label ?? "" })),
      workflow: wf,
      materials: mats,
      shortages: sh.map((s) => ({ id: s.id, quantity: s.quantity, reason: s.reason, size: s.orderGroupSize?.label ?? null, placement: s.placement?.label ?? null, at: s.createdAt, by: s.recordedBy.name })),
      next,
    };
  });
  return { items, dimensions: orderDimensions(groups, { status: order.status, deliveryDate: dateToString(order.deliveryDate) }, waiting), deliveredOn: order.deliveredOn ? dateToString(order.deliveredOn) : null };
}

/** Whether the viewer may see stock purchase prices on operational screens. */
export function canSeeInventoryCosts(actor: Actor) {
  return hasPermission(actor, "inventory:view-costs");
}
