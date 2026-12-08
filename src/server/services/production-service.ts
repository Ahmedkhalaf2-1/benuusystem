import { assertOrderPeriodOpen, assertPeriodOpen } from "./period-lock";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { OrderStatus, PrintOperation, QuantityUnit } from "@/generated/prisma/enums";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString, monthRange, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { formatNumber } from "@/lib/numbers";
import { describeOperations, designLabel, itemLabel, OPERATION_LABELS, PRINT_OPERATIONS, UNIT_LABELS } from "@/lib/orders/labels";
import { voidRecordSchema } from "@/lib/validations/finance";
import {
  recordDeliverySchema,
  recordReadySchema,
  recordStageSchema,
  type RecordDeliveryPayload,
  type RecordReadyPayload,
  type RecordStagePayload,
} from "@/lib/validations/production";
import { toFieldErrors } from "@/lib/validations/utils";
import { lockOrder } from "@/server/repositories/order-repository";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { canAccessOrder, orderScopeSql } from "./order-access";
import { grantItemFilter, itemInGrant, requireDepartment } from "./department-access";
import { assertCostsOpen, postMovement, reserveRequirement } from "./inventory-service";

/**
 * Production & delivery in PHYSICAL units of the order (never worker prints).
 * Per group — and, for groups with a size breakdown, per size — always computed
 * from valid (non-voided) records:
 *   stage(op) ≤ quantity · ready ≤ min(stage of every required op) and ≤ quantity
 *   delivered ≤ ready · readyNotDelivered = ready − delivered · remaining = quantity − ready
 * A sized group's records each name their size, so its totals are exactly the
 * sum of its sizes (nothing counted twice). Every write locks the order row first.
 */

function invalid(error: Parameters<typeof toFieldErrors>[0]): never {
  throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: toFieldErrors(error) });
}

type Counters = {
  quantity: number;
  stage: Partial<Record<PrintOperation, number>>;
  /** Pieces done per design (items with designs). */
  design: Record<string, number>;
  /** Pieces done per placement (multi-department items with placements). */
  placement: Record<string, number>;
  /** Decoration items linked to a manufacturing item: garments received from it. */
  received: number;
  ready: number;
  delivered: number;
  /** Upper bound for "ready": the least-finished required step (or quantity). */
  maxReady: number;
};

export type PlacementInfo = { id: string; label: string; position: number; quantity: number };

export type SizeProgress = Counters & { id: string; label: string };

export type DesignInfo = {
  id: string;
  position: number;
  name: string | null;
  label: string;
  operation: PrintOperation;
  placements: string[];
  customPlacements: string[];
  /** Pieces of the item that need this design (≤ item quantity). */
  quantity: number;
  pressesPerUnit: number | null;
};

export type GroupProgress = Counters & {
  id: string;
  position: number;
  /** The item's department («القسم»). */
  departmentId: string | null;
  /** «نوع الخدمة» (work-type access). */
  serviceType: string | null;
  name: string | null;
  /** «اسم البند» or «البند N». */
  label: string;
  operations: PrintOperation[];
  description: string;
  /** Empty for items without designs (older items: progress per operation). */
  designs: DesignInfo[];
  /** Multi-department items: placements with their required pieces (Order Item + Placement + Size). */
  placements: PlacementInfo[];
  /** Decoration item working on a manufacturing item's garments (null = customer-supplied / independent). */
  dependency: { id: string; sourceGroupId: string } | null;
  /** Decoration items working on THIS item's garments. */
  dependents: string[];
  /** Before-production workflow stages still open (blocks production / ready). */
  blocking: string[];
  /** Measured sales (one lot): the decimal quantity sold (e.g. 2.5 kg); null otherwise. */
  measured: number | null;
  /** Inventory: PRODUCT (sold from stock, deducted on delivery) / MATERIAL (paper: consumption first). */
  inventory: { purpose: "PRODUCT" | "MATERIAL"; requirementId: string; sizeLabel: string; reserved: number; consumed: number }[];
  /** Empty for groups without a size breakdown. */
  sizes: SizeProgress[];
  /**
   * Physical pieces already worked on: the most advanced single step, design,
   * ready or delivered count — never a sum of steps or designs (they are on
   * the same pieces).
   */
  worked: number;
};

/**
 * Most pieces that can be "ready" now.
 * - Item-level steps (older items): every required operation must be done.
 * - Designs: a design on every piece caps ready at its done count; a design on
 *   only part of the item caps the ITEM total at done + pieces that don't need
 *   it. Per size, only designs on every piece are known per size, so partial
 *   designs are enforced on the item total (checked separately) and the
 *   recorder must confirm the same pieces finished all their designs.
 */
function maxReadyOf(c: Pick<Counters, "quantity" | "stage" | "design" | "placement">, g: { quantity: number; operations: PrintOperation[]; designs: DesignInfo[]; placements?: PlacementInfo[] }, isSize: boolean) {
  if (g.placements && g.placements.length > 0) {
    // A garment is finished only when EVERY placement it needs is done.
    const bounds = g.placements.map((p) => {
      const done = c.placement[p.id] ?? 0;
      if (p.quantity >= g.quantity) return done;
      return isSize ? c.quantity : done + (c.quantity - p.quantity);
    });
    return Math.max(0, Math.min(c.quantity, ...bounds));
  }
  if (g.designs.length > 0) {
    const bounds = g.designs.map((d) => {
      const done = c.design[d.id] ?? 0;
      if (d.quantity >= g.quantity) return done;
      return isSize ? c.quantity : done + (c.quantity - d.quantity);
    });
    return Math.max(0, Math.min(c.quantity, ...bounds));
  }
  return g.operations.length === 0 ? c.quantity : Math.min(c.quantity, ...g.operations.map((op) => c.stage[op] ?? 0));
}

/** Valid progress of every group (and size) of an order. Pass a transaction to read under the lock. */
export async function loadGroupProgress(db: DbClient, orderId: string): Promise<GroupProgress[]> {
  const [groups, stages, ready, delivered] = await Promise.all([
    db.orderGroup.findMany({
      where: { orderId },
      orderBy: { position: "asc" },
      select: {
        id: true,
        position: true,
        quantity: true,
        name: true,
        departmentId: true,
        serviceType: true,
        measuredQuantity: true,
        operations: { select: { operation: true } },
        sizes: { orderBy: { position: "asc" }, select: { id: true, label: true, quantity: true } },
        designs: {
          orderBy: { position: "asc" },
          select: { id: true, position: true, name: true, operation: true, placements: true, customPlacements: true, quantity: true, pressesPerUnit: true },
        },
        placements: { orderBy: { position: "asc" }, select: { id: true, label: true, position: true, quantity: true } },
        dependsOn: { select: { id: true, sourceGroupId: true, handovers: { where: { voidedAt: null }, select: { quantity: true, sourceSize: { select: { label: true } } } } } },
        dependents: { select: { dependentGroupId: true } },
        workflow: { where: { beforeProduction: true, status: { not: "COMPLETED" } }, orderBy: { position: "asc" }, select: { label: true } },
        requirements: { where: { status: "OPEN" }, select: { id: true, purpose: true, sizeLabel: true, reserved: true, movements: { select: { quantity: true, type: true } } } },
      },
    }),
    db.productionStageProgress.groupBy({ by: ["orderGroupId", "orderGroupSizeId", "operation", "designId", "placementId"], where: { orderId, voidedAt: null }, _sum: { quantity: true } }),
    db.productionReady.groupBy({ by: ["orderGroupId", "orderGroupSizeId"], where: { orderId, voidedAt: null }, _sum: { quantity: true } }),
    db.delivery.groupBy({ by: ["orderGroupId", "orderGroupSizeId"], where: { orderId, voidedAt: null }, _sum: { quantity: true } }),
  ]);
  const result: GroupProgress[] = groups.map((g) => {
    const operations = PRINT_OPERATIONS.filter((op) => g.operations.some((o) => o.operation === op));
    const designs: DesignInfo[] = g.designs.map((d) => ({ ...d, label: designLabel(d.position, d.name) }));
    const placements: PlacementInfo[] = g.placements.map((p) => ({ id: p.id, label: p.label, position: p.position, quantity: p.quantity ?? g.quantity }));
    const shape = { quantity: g.quantity, operations, designs, placements };
    const handovers = g.dependsOn?.handovers ?? [];
    const counters = (quantity: number, isSize: boolean, sizeLabel: string | null, match: (row: { orderGroupId: string; orderGroupSizeId: string | null }) => boolean): Counters => {
      const stage: Counters["stage"] = {};
      const design: Counters["design"] = {};
      const placement: Counters["placement"] = {};
      for (const op of operations) stage[op] = 0;
      for (const d of designs) design[d.id] = 0;
      for (const p of placements) placement[p.id] = 0;
      for (const s of stages) {
        if (!match(s)) continue;
        if (placements.length > 0 && s.placementId) {
          // Each placement is work on the SAME garments: the step count is the least-advanced placement (below).
          placement[s.placementId] = (placement[s.placementId] ?? 0) + (s._sum.quantity ?? 0);
        } else {
          stage[s.operation] = (stage[s.operation] ?? 0) + (s._sum.quantity ?? 0);
        }
        if (s.designId) design[s.designId] = (design[s.designId] ?? 0) + (s._sum.quantity ?? 0);
      }
      if (placements.length > 0) for (const op of operations) stage[op] = Math.max(0, ...placements.map((p) => placement[p.id] ?? 0));
      const received = handovers.filter((h) => sizeLabel === null || h.sourceSize?.label === sizeLabel).reduce((sum, h) => sum + h.quantity, 0);
      const r = ready.filter(match).reduce((sum, x) => sum + (x._sum.quantity ?? 0), 0);
      const d = delivered.filter(match).reduce((sum, x) => sum + (x._sum.quantity ?? 0), 0);
      const c = { quantity, stage, design, placement, received, ready: r, delivered: d, maxReady: 0 };
      c.maxReady = maxReadyOf(c, shape, isSize);
      return c;
    };
    const whole = counters(g.quantity, false, null, (row) => row.orderGroupId === g.id);
    const steps = placements.length > 0 ? Object.values(whole.placement) : designs.length > 0 ? Object.values(whole.design) : Object.values(whole.stage).map((v) => v ?? 0);
    return {
      id: g.id,
      position: g.position,
      departmentId: g.departmentId,
      serviceType: g.serviceType,
      name: g.name,
      label: itemLabel(g.position, g.name),
      operations,
      description: describeOperations(operations),
      designs,
      placements,
      dependency: g.dependsOn ? { id: g.dependsOn.id, sourceGroupId: g.dependsOn.sourceGroupId } : null,
      dependents: g.dependents.map((d) => d.dependentGroupId),
      blocking: g.workflow.map((w) => w.label),
      measured: g.measuredQuantity === null ? null : Number(g.measuredQuantity.toString()),
      inventory: g.requirements.map((r) => ({
        purpose: r.purpose as "PRODUCT" | "MATERIAL",
        requirementId: r.id,
        sizeLabel: r.sizeLabel,
        reserved: Number(r.reserved.toString()),
        consumed: -r.movements.filter((m) => ["CONSUMPTION", "POS_SALE", "REVERSAL"].includes(m.type)).reduce((sum, m) => sum + Number(m.quantity.toString()), 0),
      })),
      ...whole,
      worked: Math.max(whole.ready, whole.delivered, 0, ...steps),
      sizes: g.sizes.map((size) => ({
        id: size.id,
        label: size.label,
        ...counters(size.quantity, true, size.label, (row) => row.orderGroupId === g.id && row.orderGroupSizeId === size.id),
      })),
    };
  });
  // Decoration items don't deliver on their own: their garments leave with the
  // manufacturing item they work on. Delivered = what of THEIR finished work
  // has physically left with those garments (never more than they finished).
  for (const g of result) {
    if (!g.dependency) continue;
    const src = result.find((x) => x.id === g.dependency!.sourceGroupId);
    if (!src) continue;
    g.delivered = Math.min(g.ready, src.delivered);
    for (const s of g.sizes) {
      const from = src.sizes.find((x) => x.label === s.label);
      s.delivered = Math.min(s.ready, from ? from.delivered : 0);
    }
  }
  return result;
}

export function totalsOf(groups: GroupProgress[]) {
  const required = groups.reduce((s, g) => s + g.quantity, 0);
  const ready = groups.reduce((s, g) => s + g.ready, 0);
  const delivered = groups.reduce((s, g) => s + g.delivered, 0);
  return { required, ready, delivered, readyNotDelivered: ready - delivered, remaining: required - ready };
}

/**
 * Status from real records: completed only when every piece of every group was
 * delivered; in progress once anything was recorded. Cancelled orders are left alone.
 */
export async function refreshOrderStatus(tx: DbTransaction, actor: Actor, orderId: string): Promise<OrderStatus> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, number: true } });
  if (order.status === "CANCELLED") return order.status;
  const groups = await loadGroupProgress(tx, orderId);
  const complete = groups.length > 0 && groups.every((g) => g.delivered >= g.quantity);
  const anyProgress = groups.some((g) => g.ready > 0 || g.delivered > 0 || Object.values(g.stage).some((v) => (v ?? 0) > 0));

  let next: OrderStatus = order.status;
  if (complete) next = "COMPLETED";
  else if (order.status === "COMPLETED") next = anyProgress ? "IN_PROGRESS" : "NEW";
  else if (order.status === "NEW" && anyProgress) next = "IN_PROGRESS";

  if (next !== order.status) {
    // The actual full-delivery date: the business date of the last valid delivery (not the entry time).
    const last = next === "COMPLETED" ? await tx.delivery.aggregate({ where: { orderId, voidedAt: null }, _max: { deliveredAt: true } }) : null;
    await tx.order.update({
      where: { id: orderId },
      data: { status: next, completedAt: next === "COMPLETED" ? new Date() : null, deliveredOn: last?._max.deliveredAt ?? null },
    });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.ORDER_STATUS_AUTO,
      entityType: "Order",
      entityId: orderId,
      metadata: { number: order.number, from: order.status, to: next },
    });
  }
  return next;
}

/** Locks the order and returns its progress; refuses cancelled orders. */
/**
 * Locks the order, then checks the actor may see it — under the same lock that
 * visibility changes take, so a revoked assignment can't race a write. A hidden
 * order is reported exactly like a missing one (nothing about it leaks).
 */
/**
 * A write made from a DEPARTMENT view («شغل القسم»): authorized by department
 * membership (with «تسجيل إنتاج» switched on) instead of order permissions,
 * and limited to that department's items.
 */
export type DepartmentWriteScope = { departmentId: string };

type WriteCtx = { unit: QuantityUnit; groups: GroupProgress[]; auditMeta?: Record<string, unknown> };

async function openOrderForWrite(tx: DbTransaction, actor: Actor, orderId: string, scope?: DepartmentWriteScope, need: "record" | "deliver" = "record"): Promise<WriteCtx> {
  if (scope) {
    // Re-checked under the order lock, so a revoked membership can't race a write.
    if (!(await lockOrder(tx, orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
    const grant = await requireDepartment(tx, actor, scope.departmentId, need);
    const order = await tx.order.findFirst({
      where: { id: orderId, archivedAt: null, ...(grant.includeHidden ? {} : { hiddenFromDepartments: false }), groups: { some: grantItemFilter(scope.departmentId, grant.workTypes) } },
      select: { status: true, unit: true },
    });
    if (!order) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
    if (order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ده ملغي ومينفعش يتسجل عليه إنتاج");
    // Only the department's own items are writable (others look like they don't exist).
    const groups = (await loadGroupProgress(tx, orderId)).filter((g) => itemInGrant(g, grant));
    return { unit: order.unit, groups, auditMeta: { departmentId: scope.departmentId, via: "department" } };
  }
  if (!(await lockOrder(tx, orderId)) || !(await canAccessOrder(tx, actor, orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, unit: true } });
  if (order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ده ملغي ومينفعش يتسجل عليه إنتاج أو تسليم");
  return { unit: order.unit, groups: await loadGroupProgress(tx, orderId) };
}

function findGroup(groups: GroupProgress[], groupId: string) {
  const g = groups.find((x) => x.id === groupId);
  if (!g) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { orderGroupId: ["البند ده مش تبع الأوردر ده"] } });
  return g;
}

const n = (value: number, unit: QuantityUnit) => `${formatNumber(value)} ${UNIT_LABELS[unit]}`;

/** Field name used for a per-size error, so the form can show it beside that size. */
const sizeField = (sizeId: string) => `size:${sizeId}`;

type Line = { sizeId?: string; quantity: number };

/**
 * Turns a submission into one line per unit of tracking: one line for an
 * unsized group, one per entered size for a sized group (sizes required there).
 */
function linesFor(g: GroupProgress, input: { quantity?: number; sizes?: { sizeId: string; quantity: number }[] }, quantityField = "quantity"): Line[] {
  if (g.sizes.length === 0) {
    if (input.sizes && input.sizes.length > 0) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [quantityField]: ["البند ده من غير مقاسات — اكتب العدد بس"] } });
    }
    if (input.quantity === undefined) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [quantityField]: ["اكتب العدد"] } });
    }
    return [{ quantity: input.quantity }];
  }
  const lines = (input.sizes ?? []).filter((l) => l.quantity > 0);
  if (lines.length === 0) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { sizes: ["اكتب العدد قدام المقاسات اللي اتعملت"] } });
  }
  const seen = new Set<string>();
  for (const l of lines) {
    if (!g.sizes.some((s) => s.id === l.sizeId) || seen.has(l.sizeId)) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { sizes: ["في مقاس مش تبع البند ده — افتح الصفحة من جديد"] } });
    }
    seen.add(l.sizeId);
  }
  return lines.map((l) => ({ sizeId: l.sizeId, quantity: l.quantity }));
}

/** The counters a line is checked against: its size, or the whole (unsized) group. */
function targetOf(g: GroupProgress, sizeId?: string): Counters & { label?: string } {
  // `label` here means the SIZE label (for messages); the whole item has none.
  return sizeId ? g.sizes.find((s) => s.id === sizeId)! : { ...g, label: undefined };
}

/**
 * One deterministic key per row of a multi-size submission, so a retried
 * submission maps to the same rows (and the unique index rejects duplicates).
 */
function rowKey(idempotencyKey: string, sizeId?: string): string {
  if (!sizeId) return idempotencyKey;
  const h = createHash("sha256").update(`${idempotencyKey}:${sizeId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const firstRowKey = (input: { idempotencyKey: string; sizes?: { sizeId: string }[] }) => rowKey(input.idempotencyKey, input.sizes?.find(Boolean)?.sizeId);

function bump(g: GroupProgress, sizeId: string | undefined, apply: (c: Counters) => void) {
  apply(g);
  g.maxReady = maxReadyOf(g, g, false);
  if (sizeId) {
    const s = g.sizes.find((x) => x.id === sizeId)!;
    apply(s);
    s.maxReady = maxReadyOf(s, g, true);
  }
}

/**
 * Inserts "N pieces (of one size) finished step X" after checking it against
 * the group/size. Caller must hold the order lock (openOrderForWrite) and refresh status.
 */
export async function insertStageProgress(
  tx: DbTransaction,
  actor: Actor,
  ctx: WriteCtx,
  input: { orderId: string; orderGroupId: string; orderGroupSizeId?: string; designId?: string; placementId?: string; operation: PrintOperation; quantity: number; workDate: string; notes?: string; idempotencyKey: string; workLogId?: string },
) {
  const g = findGroup(ctx.groups, input.orderGroupId);
  // Preparatory workflow stages first (items created with a workflow).
  if (g.blocking.length > 0) {
    throw new AppError("VALIDATION_ERROR", `لسه مراحل التجهيز مخلصتش: ${g.blocking.join("، ")}`, { fieldErrors: { workflow: [`خلّص الأول: ${g.blocking.join("، ")}`] } });
  }
  if (!g.operations.includes(input.operation)) {
    throw new AppError("VALIDATION_ERROR", undefined, {
      fieldErrors: { operation: [`البند ده مش محتاج ${OPERATION_LABELS[input.operation]}`] },
    });
  }
  const t = targetOf(g, input.orderGroupSizeId);

  // Items with designs: work is recorded per design (two designs may share an
  // operation, e.g. chest DTF + back DTF on the same pieces).
  const design = g.designs.length > 0 ? g.designs.find((d) => d.id === input.designId) : undefined;
  if (g.designs.length > 0 && !design) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { designId: ["اختار الرسمة اللي اتعملت"] } });
  }
  if (g.designs.length === 0 && input.designId) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { designId: ["البند ده من غير رسومات"] } });
  }
  if (design && design.operation !== input.operation) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { operation: [`${design.label} شغلها ${OPERATION_LABELS[design.operation]}`] } });
  }
  if (design) {
    const who = t.label ? `مقاس ${t.label}: ` : "";
    const doneHere = t.design[design.id] ?? 0;
    const doneAll = g.design[design.id] ?? 0;
    // Per size: no more than the size; overall: no more than the design's pieces.
    const capHere = input.orderGroupSizeId ? Math.min(t.quantity, design.quantity) : design.quantity;
    if (doneHere + input.quantity > capHere || doneAll + input.quantity > design.quantity) {
      const left = Math.max(0, Math.min(capHere - doneHere, design.quantity - doneAll));
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: {
          [input.orderGroupSizeId ? sizeField(input.orderGroupSizeId) : "quantity"]: [
            `${who}${design.label} فاضل فيها ${n(left, ctx.unit)} بس (اتعمل ${n(doneAll, ctx.unit)} من ${n(design.quantity, ctx.unit)})`,
          ],
        },
      });
    }
  }
  // Multi-department items with placements: recorded per placement (Order Item + Placement + Size).
  const placement = g.placements.length > 0 ? g.placements.find((p) => p.id === input.placementId) : undefined;
  if (g.placements.length > 0 && !placement) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { placementId: ["اختار مكان الشغل اللي اتعمل"] } });
  }
  if (g.placements.length === 0 && input.placementId) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { placementId: ["البند ده من غير أماكن"] } });
  }
  const who = t.label ? `مقاس ${t.label}: ` : "";
  const field = input.orderGroupSizeId ? sizeField(input.orderGroupSizeId) : "quantity";
  if (placement) {
    const doneHere = t.placement[placement.id] ?? 0;
    const doneAll = g.placement[placement.id] ?? 0;
    const capHere = input.orderGroupSizeId ? Math.min(t.quantity, placement.quantity) : placement.quantity;
    if (doneHere + input.quantity > capHere || doneAll + input.quantity > placement.quantity) {
      const left = Math.max(0, Math.min(capHere - doneHere, placement.quantity - doneAll));
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field]: [`${who}${placement.label} فاضل فيه ${n(left, ctx.unit)} بس (اتعمل ${n(doneAll, ctx.unit)} من ${n(placement.quantity, ctx.unit)})`] } });
    }
  }
  // Decoration on a manufacturing item's garments: never more than the garments handed over.
  if (g.dependency) {
    const doneOnGarments = placement ? (t.placement[placement.id] ?? 0) : (t.stage[input.operation] ?? 0);
    if (doneOnGarments + input.quantity > t.received) {
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: { [field]: [`${who}القطع المستلمة من بند التصنيع ${n(t.received, ctx.unit)} بس (اتشغل عليها ${n(doneOnGarments, ctx.unit)})`] },
      });
    }
  }
  const done = t.stage[input.operation] ?? 0;
  if (!design && !placement && done + input.quantity > t.quantity) {
    const who = t.label ? `مقاس ${t.label}: ` : "";
    throw new AppError("VALIDATION_ERROR", undefined, {
      fieldErrors: {
        [input.orderGroupSizeId ? sizeField(input.orderGroupSizeId) : "quantity"]: [
          `${who}مرحلة ${OPERATION_LABELS[input.operation]} فاضل فيها ${n(t.quantity - done, ctx.unit)} بس (اتعمل ${n(done, ctx.unit)} من ${n(t.quantity, ctx.unit)})`,
        ],
      },
    });
  }
  const row = await tx.productionStageProgress.create({
    data: {
      orderId: input.orderId,
      orderGroupId: input.orderGroupId,
      orderGroupSizeId: input.orderGroupSizeId,
      operation: input.operation,
      designId: design?.id,
      placementId: placement?.id,
      quantity: input.quantity,
      workDate: dateFromString(input.workDate),
      notes: input.notes,
      workLogId: input.workLogId,
      idempotencyKey: input.idempotencyKey,
      recordedById: actor.id,
    },
    select: { id: true },
  });
  bump(g, input.orderGroupSizeId, (c) => {
    if (placement) {
      c.placement[placement.id] = (c.placement[placement.id] ?? 0) + input.quantity;
      c.stage[input.operation] = Math.max(c.stage[input.operation] ?? 0, c.placement[placement.id]!);
    } else c.stage[input.operation] = (c.stage[input.operation] ?? 0) + input.quantity;
    if (design) c.design[design.id] = (c.design[design.id] ?? 0) + input.quantity;
  });
  await recordAudit(tx, {
    userId: actor.id,
    action: AUDIT_ACTIONS.PRODUCTION_STAGE_RECORDED,
    entityType: "ProductionStageProgress",
    entityId: row.id,
    metadata: {
      orderId: input.orderId,
      orderGroupId: input.orderGroupId,
      orderGroupSizeId: input.orderGroupSizeId ?? null,
      size: t.label ?? null,
      operation: input.operation,
      designId: design?.id ?? null,
      placementId: placement?.id ?? null,
      placement: placement?.label ?? null,
      quantity: input.quantity,
      workLogId: input.workLogId ?? null,
      ...ctx.auditMeta,
    },
  });
  return row;
}

async function insertReady(
  tx: DbTransaction,
  actor: Actor,
  ctx: WriteCtx,
  input: { orderId: string; orderGroupId: string; orderGroupSizeId?: string; quantity: number; readyDate: string; notes?: string; idempotencyKey: string; stageProgressId?: string },
) {
  const g = findGroup(ctx.groups, input.orderGroupId);
  const t = targetOf(g, input.orderGroupSizeId);
  if (g.blocking.length > 0) {
    throw new AppError("VALIDATION_ERROR", `لسه مراحل التجهيز مخلصتش: ${g.blocking.join("، ")}`, { fieldErrors: { workflow: [`خلّص الأول: ${g.blocking.join("، ")}`] } });
  }
  // Paper printing: the material actually used must be recorded before the work is «جاهز».
  const material = g.inventory.find((x) => x.purpose === "MATERIAL");
  if (material && material.consumed <= 0) {
    throw new AppError("VALIDATION_ERROR", "سجّل الخامة المستهلكة للبند ده الأول (من «تسجيل خامة»)", { fieldErrors: { quantity: ["سجّل الخامة المستهلكة الأول"] } });
  }
  // Products sold from stock: only what is physically held for the order can be «جاهز».
  const sizeLabel = t.label ?? "";
  const product = g.inventory.find((x) => x.purpose === "PRODUCT" && x.sizeLabel === sizeLabel);
  if (product) {
    await reserveRequirement(tx, product.requirementId);
    const req = await tx.materialRequirement.findUniqueOrThrow({ where: { id: product.requirementId }, select: { reserved: true } });
    const held = Number(req.reserved.toString());
    const pending = t.ready + input.quantity - t.delivered;
    // A measured sale (e.g. 2.5 kg) is one lot: the whole measured quantity must be held.
    const needed = g.measured !== null ? (pending > 0 ? g.measured : 0) : pending;
    if (held < needed) {
      throw new AppError("VALIDATION_ERROR", `المنتج مش موجود في المخزن بالكمية دي${sizeLabel ? ` (مقاس ${sizeLabel})` : ""} — المحجوز ${held} بس. استلم مشتريات أو حوّله لطلب شراء.`, {
        fieldErrors: { [input.orderGroupSizeId ? sizeField(input.orderGroupSizeId) : "quantity"]: [`المتاح في المخزن ${held} بس`] },
      });
    }
  }
  // Designs on only part of a sized item are enforced on the item total.
  if (input.orderGroupSizeId && (g.designs.length > 0 || g.placements.length > 0) && g.ready + input.quantity > g.maxReady) {
    throw new AppError("VALIDATION_ERROR", undefined, {
      fieldErrors: {
        [sizeField(input.orderGroupSizeId)]: [`أقصى عدد ممكن يبقى جاهز في البند كله دلوقتي ${n(Math.max(0, g.maxReady - g.ready), ctx.unit)} — حسب الرسومات اللي خلصت.`],
      },
    });
  }
  if (t.ready + input.quantity > t.maxReady) {
    const who = t.label ? `مقاس ${t.label}: ` : "";
    const msg =
      g.operations.length === 0 && g.designs.length === 0
        ? `${who}فاضل ${n(t.quantity - t.ready, ctx.unit)} بس`
        : `${who}أقصى عدد ممكن يبقى جاهز دلوقتي ${n(Math.max(0, t.maxReady - t.ready), ctx.unit)} — لازم القطع تخلص كل الشغل (${g.description}) الأول. اتسجل جاهز قبل كده ${n(t.ready, ctx.unit)}.`;
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [input.orderGroupSizeId ? sizeField(input.orderGroupSizeId) : "quantity"]: [msg] } });
  }
  const row = await tx.productionReady.create({
    data: {
      orderId: input.orderId,
      orderGroupId: input.orderGroupId,
      orderGroupSizeId: input.orderGroupSizeId,
      quantity: input.quantity,
      readyDate: dateFromString(input.readyDate),
      notes: input.notes,
      stageProgressId: input.stageProgressId,
      idempotencyKey: input.idempotencyKey,
      recordedById: actor.id,
    },
    select: { id: true },
  });
  bump(g, input.orderGroupSizeId, (c) => {
    c.ready += input.quantity;
  });
  await recordAudit(tx, {
    userId: actor.id,
    action: AUDIT_ACTIONS.PRODUCTION_READY_RECORDED,
    entityType: "ProductionReady",
    entityId: row.id,
    metadata: { orderId: input.orderId, orderGroupId: input.orderGroupId, orderGroupSizeId: input.orderGroupSizeId ?? null, size: t.label ?? null, quantity: input.quantity, ...ctx.auditMeta },
  });
  return row;
}

type Created = { id: string; created: boolean };

/**
 * Runs an idempotent write: replays return the first result instead of a
 * duplicate. `write` re-checks under the order lock (a twin request that waited
 * on the lock finds the winner's row there, before re-validating stock) and
 * returns `replayed` when it did.
 */
async function idempotent(find: () => Promise<{ id: string } | null>, write: () => Promise<{ id: string; replayed?: boolean }>): Promise<Created> {
  const previous = await find();
  if (previous) return { id: previous.id, created: false };
  try {
    const result = await write();
    return { id: result.id, created: !result.replayed };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await find();
      if (winner) return { id: winner.id, created: false };
    }
    throw error;
  }
}

/**
 * Called from "تسجيل شغل" (same transaction as the worker's output record):
 * confirms N physical pieces finished the matching step. Never marks pieces
 * ready and never touches wages. Locks the order (after the worker lock).
 * Groups with a size breakdown are recorded per size from the order page.
 */
export async function insertStageFromWorkLog(
  tx: DbTransaction,
  actor: Actor,
  input: { orderId: string; orderGroupId: string; operation: PrintOperation; quantity: number; workDate: string; workLogId: string },
) {
  assertPermission(actor, "production:record");
  const ctx = await openOrderForWrite(tx, actor, input.orderId);
  const g = findGroup(ctx.groups, input.orderGroupId);
  if (g.sizes.length > 0) {
    throw new AppError("VALIDATION_ERROR", undefined, {
      fieldErrors: { quantity: ["البند ده بمقاسات — سجّل القطع بالمقاسات من صفحة الأوردر («تسجيل إنتاج»)."] },
    });
  }
  // Items with designs: only when exactly one design has this operation is it
  // clear which design the worker did; otherwise record it from the order page.
  let designId: string | undefined;
  if (g.designs.length > 0) {
    const matching = g.designs.filter((d) => d.operation === input.operation);
    if (matching.length !== 1) {
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: { quantity: [`البند ده فيه ${matching.length === 0 ? "مفيش" : "أكتر من"} رسمة ${OPERATION_LABELS[input.operation]} — سجّل الإنتاج لكل رسمة من صفحة الأوردر.`] },
      });
    }
    designId = matching[0]!.id;
  }
  const row = await insertStageProgress(tx, actor, ctx, { ...input, designId, idempotencyKey: randomUUID() });
  await refreshOrderStatus(tx, actor, input.orderId);
  return row;
}

/**
 * "تسجيل إنتاج" for one step; single-step groups may mark the same pieces ready.
 * With `scope`, it is a department member's write (membership-authorized,
 * that department's items only).
 */
export async function recordStageProgress(db: PrismaClient, actor: Actor, payload: RecordStagePayload, scope?: DepartmentWriteScope): Promise<Created> {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  const parsed = recordStageSchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;

  return idempotent(
    () => db.productionStageProgress.findFirst({ where: { idempotencyKey: firstRowKey(input), ...(scope ? { orderGroupId: input.orderGroupId, orderGroup: { departmentId: scope.departmentId } } : {}) }, select: { id: true } }),
    () =>
      db.$transaction(async (tx) => {
        const ctx = await openOrderForWrite(tx, actor, input.orderId, scope);
        const twin = await tx.productionStageProgress.findUnique({ where: { idempotencyKey: firstRowKey(input) }, select: { id: true } });
        if (twin) return { id: twin.id, replayed: true };
        const g = findGroup(ctx.groups, input.orderGroupId);
        const singleStep =
          g.placements.length > 0
            ? g.placements.length === 1 && g.placements[0]!.quantity >= g.quantity
            : g.designs.length > 0
              ? g.designs.length === 1 && g.designs[0]!.quantity >= g.quantity
              : g.operations.length === 1;
        if (input.alsoReady && !singleStep) {
          throw new AppError("VALIDATION_ERROR", "البند ده فيه أكتر من مرحلة أو رسمة. أكّد الجاهز من «جاهز للتسليم» لما القطع تخلص كل الشغل.");
        }
        let first: { id: string } | null = null;
        for (const line of linesFor(g, input)) {
          const stage = await insertStageProgress(tx, actor, ctx, {
            orderId: input.orderId,
            orderGroupId: g.id,
            orderGroupSizeId: line.sizeId,
            designId: input.designId,
            placementId: input.placementId,
            operation: input.operation,
            quantity: line.quantity,
            workDate: input.workDate,
            notes: input.notes,
            idempotencyKey: rowKey(input.idempotencyKey, line.sizeId),
          });
          first ??= stage;
          if (input.alsoReady) {
            await insertReady(tx, actor, ctx, {
              orderId: input.orderId,
              orderGroupId: g.id,
              orderGroupSizeId: line.sizeId,
              quantity: line.quantity,
              readyDate: input.workDate,
              notes: input.notes,
              idempotencyKey: randomUUID(),
              stageProgressId: stage.id,
            });
          }
        }
        await refreshOrderStatus(tx, actor, input.orderId);
        return first!;
      }),
  );
}

/** "جاهز للتسليم": pieces that finished every required step of their group (per size when sized). `scope`: see recordStageProgress. */
export async function recordReady(db: PrismaClient, actor: Actor, payload: RecordReadyPayload, scope?: DepartmentWriteScope): Promise<Created> {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  const parsed = recordReadySchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;

  return idempotent(
    () => db.productionReady.findFirst({ where: { idempotencyKey: firstRowKey(input), ...(scope ? { orderGroupId: input.orderGroupId, orderGroup: { departmentId: scope.departmentId } } : {}) }, select: { id: true } }),
    () =>
      db.$transaction(async (tx) => {
        const ctx = await openOrderForWrite(tx, actor, input.orderId, scope);
        const twin = await tx.productionReady.findUnique({ where: { idempotencyKey: firstRowKey(input) }, select: { id: true } });
        if (twin) return { id: twin.id, replayed: true };
        const g = findGroup(ctx.groups, input.orderGroupId);
        // Several steps or designs (or a design on only some pieces): the
        // recorder confirms these exact pieces finished everything they need.
        const needsConfirm =
          g.placements.length > 0
            ? g.placements.length > 1 || g.placements.some((p) => p.quantity < g.quantity)
            : g.designs.length > 0
              ? g.designs.length > 1 || g.designs.some((d) => d.quantity < g.quantity)
              : g.operations.length > 1;
        if (needsConfirm && !input.confirmAllOperations) {
          const what = g.placements.length > 0 ? g.placements.map((p) => p.label).join(" + ") : g.designs.length > 0 ? g.designs.map((d) => d.label).join(" + ") : g.description;
          throw new AppError("VALIDATION_ERROR", undefined, {
            fieldErrors: { confirmAllOperations: [`أكّد إن نفس القطع خلصت كل الشغل المطلوب لها (${what})`] },
          });
        }
        let first: { id: string } | null = null;
        for (const line of linesFor(g, input)) {
          const row = await insertReady(tx, actor, ctx, {
            orderId: input.orderId,
            orderGroupId: g.id,
            orderGroupSizeId: line.sizeId,
            quantity: line.quantity,
            readyDate: input.readyDate,
            notes: input.notes,
            idempotencyKey: rowKey(input.idempotencyKey, line.sizeId),
          });
          first ??= row;
        }
        await refreshOrderStatus(tx, actor, input.orderId);
        return first!;
      }),
  );
}

/**
 * One customer-delivery row (item, or item + size): never more than what is
 * ready and not yet delivered, and never ahead of the decorations on the same
 * garments. Stock products leave the warehouse with it, exactly once.
 * Caller holds the order lock, checked the period and refreshes the status.
 */
async function deliverLine(tx: DbTransaction, actor: Actor, ctx: WriteCtx, g: GroupProgress, line: Line, meta: { orderId: string; deliveredAt: string; notes?: string; idempotencyKey: string }) {
  const t = targetOf(g, line.sizeId);
  // A garment leaves only when every decoration on it is finished (each linked item's «جاهز»).
  let available = t.ready - t.delivered;
  for (const depId of g.dependents) {
    const d = ctx.groups.find((x) => x.id === depId);
    if (!d) continue;
    const ds = t.label ? d.sizes.find((x) => x.label === t.label) : undefined;
    const dTarget = t.label ? ds : d;
    const covered = dTarget ? dTarget.ready + (t.quantity - Math.min(t.quantity, dTarget.quantity)) : t.quantity;
    if (covered - t.delivered < available) available = Math.max(0, covered - t.delivered);
  }
  if (line.quantity > available) {
    const who = t.label ? `مقاس ${t.label}: ` : "";
    throw new AppError("VALIDATION_ERROR", undefined, {
      fieldErrors: {
        [line.sizeId ? sizeField(line.sizeId) : "quantity"]: [
          available > 0 ? `${who}الجاهز اللي لسه متسلمش ${n(available, ctx.unit)} بس` : `${who}مفيش قطع جاهزة لسه متسلمتش`,
        ],
      },
    });
  }
  const row = await tx.delivery.create({
    data: {
      orderId: meta.orderId,
      orderGroupId: g.id,
      orderGroupSizeId: line.sizeId,
      quantity: line.quantity,
      deliveredAt: dateFromString(meta.deliveredAt),
      notes: meta.notes,
      idempotencyKey: meta.idempotencyKey,
      recordedById: actor.id,
    },
    select: { id: true },
  });
  bump(g, line.sizeId, (c) => {
    c.delivered += line.quantity;
  });
  // Products sold from stock leave the warehouse with this delivery — exactly once (unique source).
  const sold = g.inventory.find((x) => x.purpose === "PRODUCT" && x.sizeLabel === (t.label ?? ""));
  if (sold) {
    // Selling from stock adds the goods' cost to the order: not on a closed-cost order.
    await assertCostsOpen(tx, meta.orderId);
    const qty = g.measured !== null ? BigInt(Math.round(g.measured * 1000)) : BigInt(line.quantity) * 1000n;
    const req = await tx.materialRequirement.findUniqueOrThrow({ where: { id: sold.requirementId } });
    const reserved = BigInt(Math.round(Number(req.reserved.toString()) * 1000));
    const release = reserved < qty ? reserved : qty;
    await postMovement(tx, actor, {
      productId: req.productId,
      size: req.sizeLabel,
      type: "POS_SALE",
      quantity: -qty,
      date: meta.deliveredAt,
      orderId: meta.orderId,
      orderGroupId: g.id,
      requirementId: req.id,
      deliveryId: row.id,
      sourceRef: `delivery:${row.id}`,
      idempotencyKey: randomUUID(),
      releaseReserved: release,
    });
    if (release > 0n) await tx.materialRequirement.update({ where: { id: req.id }, data: { reserved: (Number(reserved - release) / 1000).toFixed(3) } });
  }
  await recordAudit(tx, {
    userId: actor.id,
    action: AUDIT_ACTIONS.DELIVERY_RECORDED,
    entityType: "Delivery",
    entityId: row.id,
    metadata: { orderId: meta.orderId, orderGroupId: g.id, orderGroupSizeId: line.sizeId ?? null, size: t.label ?? null, quantity: line.quantity, deliveredAt: meta.deliveredAt },
  });
  return row;
}

/** "تسليم قطع": never more than what is ready and not yet delivered (per size when sized). */
export async function recordDelivery(db: PrismaClient, actor: Actor, payload: RecordDeliveryPayload): Promise<Created> {
  assertPermission(actor, "deliveries:record");
  const parsed = recordDeliverySchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;

  return idempotent(
    () => db.delivery.findUnique({ where: { idempotencyKey: firstRowKey(input) }, select: { id: true } }),
    () =>
      db.$transaction(async (tx) => {
        const ctx = await openOrderForWrite(tx, actor, input.orderId);
        const twin = await tx.delivery.findUnique({ where: { idempotencyKey: firstRowKey(input) }, select: { id: true } });
        if (twin) return { id: twin.id, replayed: true };
        // A delivery decides the month an order is recognised in (and its overdue countdown).
        await assertPeriodOpen(tx, input.deliveredAt, "التسليم");
        await assertOrderPeriodOpen(tx, input.orderId);
        const g = findGroup(ctx.groups, input.orderGroupId);
        if (g.dependency) {
          const src = ctx.groups.find((x) => x.id === g.dependency!.sourceGroupId);
          throw new AppError("VALIDATION_ERROR", `البند ده شغل على قطع «${src?.label ?? "بند التصنيع"}» — التسليم للعميل بيتسجل على بند التصنيع نفسه (القطعة بكل شغلها).`, { fieldErrors: { orderGroupId: ["سلّم من بند التصنيع"] } });
        }
        let first: { id: string } | null = null;
        for (const line of linesFor(g, input)) {
          const row = await deliverLine(tx, actor, ctx, g, line, { orderId: input.orderId, deliveredAt: input.deliveredAt, notes: input.notes, idempotencyKey: rowKey(input.idempotencyKey, line.sizeId) });
          first ??= row;
        }
        await refreshOrderStatus(tx, actor, input.orderId);
        return first!;
      }),
  );
}

// ───────────────────────────── Batch registration (whole order, several items) ─────────────────────────────

const batchDate = z.string().refine(isValidDateString, "التاريخ مش صحيح").refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل");
const batchLine = z.object({
  orderGroupId: z.uuid(),
  placementId: z.uuid().optional(),
  sizeId: z.uuid().optional(),
  quantity: z.number().int().positive("اكتب عدد أكبر من صفر").max(1_000_000),
});
const productionBatchSchema = z.object({
  orderId: z.uuid(),
  idempotencyKey: z.uuid(),
  mode: z.enum(["FULL", "PARTIAL"]),
  date: batchDate,
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
  lines: z.array(batchLine).max(500).default([]),
});
const deliveryBatchSchema = z.object({
  orderId: z.uuid(),
  idempotencyKey: z.uuid(),
  mode: z.enum(["FULL", "PARTIAL"]),
  deliveredAt: batchDate,
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
  lines: z.array(batchLine.omit({ placementId: true })).max(500).default([]),
  /** Placement-level handovers («تسليم شغل مكان») — operational, never customer garments. */
  handovers: z.array(batchLine.required({ placementId: true })).max(500).default([]),
});

export type ProductionBatchPayload = z.input<typeof productionBatchSchema>;
export type DeliveryBatchPayload = z.input<typeof deliveryBatchSchema>;
export type BatchResult = { created: boolean; rows: number; skipped: { label: string; reason: string }[] };

/** Live counters of one tracking unit (the group itself, or one of its sizes) — updated in place by bump(). */
const unitOf = (g: GroupProgress, sizeId?: string): Counters => (sizeId ? g.sizes.find((s) => s.id === sizeId)! : g);
const unitsOf = (g: GroupProgress): (string | undefined)[] => (g.sizes.length > 0 ? g.sizes.map((s) => s.id) : [undefined]);

/** Batch forms show one message: field errors of a row are prefixed with their item. */
async function labelled<T>(g: GroupProgress, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const detail = error instanceof AppError ? Object.values(error.fieldErrors ?? {})[0]?.[0] : undefined;
    if (error instanceof AppError && detail) throw new AppError(error.code, `«${g.label}»: ${detail}`, { cause: error });
    throw error;
  }
}

/** Why a whole item can't be produced right now (null = eligible). */
function blockedReason(g: GroupProgress): string | null {
  if (g.blocking.length > 0) return `لسه مراحل التجهيز مخلصتش: ${g.blocking.join("، ")}`;
  if (g.inventory.some((x) => x.purpose === "MATERIAL") && !g.inventory.some((x) => x.purpose === "MATERIAL" && x.consumed > 0)) return "سجّل الخامة المستهلكة الأول";
  if (g.dependency && g.received <= g.ready) return "القطع لسه متسلمتش من بند التصنيع";
  return null;
}

/**
 * «تسجيل إنتاج» for a whole order in ONE transaction.
 *  - FULL («تم إنتاج الكمية بالكامل»): every eligible item gets exactly its
 *    remaining work (per placement / design / step, per size) and its finished
 *    garments become «جاهز». Already recorded work is never recorded again.
 *    Items that can't be produced yet (open preparation stages, material not
 *    recorded, garments not received) are skipped and reported.
 *  - PARTIAL: lines of (item, placement?, size?, quantity). A placement line is
 *    work on that placement; the item's «جاهز» rises only by the garments that
 *    now have EVERY placement done (two placements × 50 = 50 garments, not 100).
 *    An item without placements takes the quantity directly as finished pieces.
 * Every row goes through the same checks as single records (caps per
 * placement / design / size, received garments, stock, gates), so nothing is
 * over-produced. Idempotent: a retried submission returns the first result.
 */
export async function recordProductionBatch(db: PrismaClient, actor: Actor, payload: unknown, scope?: DepartmentWriteScope): Promise<BatchResult> {
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  const parsed = productionBatchSchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;
  if (input.mode === "PARTIAL" && input.lines.length === 0) throw new AppError("VALIDATION_ERROR", "اختار البنود واكتب الكميات اللي اتعملت");
  const firstKey = rowKey(input.idempotencyKey, "p0");
  const replay = async () => {
    const hit = (await db.productionStageProgress.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } })) ?? (await db.productionReady.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } }));
    return hit ? { created: false, rows: 0, skipped: [] } : null;
  };
  const prior = await replay();
  if (prior) return prior;
  try {
    return await db.$transaction(async (tx) => {
      const ctx = await openOrderForWrite(tx, actor, input.orderId, scope);
      if ((await tx.productionStageProgress.count({ where: { idempotencyKey: firstKey } })) + (await tx.productionReady.count({ where: { idempotencyKey: firstKey } })) > 0) return { created: false, rows: 0, skipped: [] };
      let seq = 0;
      const nextKey = () => rowKey(input.idempotencyKey, `p${seq++}`);
      const common = { orderId: input.orderId, workDate: input.date, notes: input.notes };
      const stage = (g: GroupProgress, sizeId: string | undefined, operation: PrintOperation, quantity: number, extra: { placementId?: string; designId?: string } = {}) =>
        labelled(g, () => insertStageProgress(tx, actor, ctx, { ...common, orderGroupId: g.id, orderGroupSizeId: sizeId, operation, quantity, ...extra, idempotencyKey: nextKey() }));
      const ready = (g: GroupProgress, sizeId: string | undefined, quantity: number) =>
        labelled(g, () => insertReady(tx, actor, ctx, { orderId: input.orderId, orderGroupId: g.id, orderGroupSizeId: sizeId, quantity, readyDate: input.date, notes: input.notes, idempotencyKey: nextKey() }));
      const opOf = (g: GroupProgress) => {
        const op = g.operations[0];
        if (!op) throw new AppError("VALIDATION_ERROR", `«${g.label}» من غير مرحلة إنتاج — سجّله «جاهز» من صفحة الأوردر`);
        return op;
      };
      /** Marks «جاهز» every garment of the unit that finished everything it needs. */
      const settleReady = async (g: GroupProgress, sizeId: string | undefined) => {
        const u = unitOf(g, sizeId);
        let add = u.maxReady - u.ready;
        if (sizeId && (g.placements.length > 0 || g.designs.length > 0)) add = Math.min(add, g.maxReady - g.ready);
        if (add > 0) await ready(g, sizeId, add);
        return add > 0;
      };
      let rows = 0;
      const skipped: BatchResult["skipped"] = [];

      if (input.mode === "FULL") {
        for (const g of ctx.groups) {
          if (g.ready >= g.quantity) continue;
          const why = blockedReason(g);
          if (why) {
            skipped.push({ label: g.label, reason: why });
            continue;
          }
          for (const sizeId of unitsOf(g)) {
            const u = unitOf(g, sizeId);
            const cap = (full: number) => (g.dependency ? Math.min(full, u.received) : full);
            if (g.placements.length > 0) {
              for (const p of g.placements) {
                if (sizeId && p.quantity < g.quantity) continue; // partial placement on a sized item: item level, below
                const rem = cap(sizeId ? u.quantity : p.quantity) - (u.placement[p.id] ?? 0);
                if (rem > 0) { await stage(g, sizeId, opOf(g), rem, { placementId: p.id }); rows++; }
              }
            } else if (g.designs.length > 0) {
              for (const d of g.designs) {
                if (sizeId && d.quantity < g.quantity) continue;
                const rem = cap(sizeId ? u.quantity : d.quantity) - (u.design[d.id] ?? 0);
                if (rem > 0) { await stage(g, sizeId, d.operation, rem, { designId: d.id }); rows++; }
              }
            } else {
              for (const op of g.operations) {
                const rem = cap(u.quantity) - (u.stage[op] ?? 0);
                if (rem > 0) { await stage(g, sizeId, op, rem); rows++; }
              }
            }
          }
          if (g.sizes.length > 0) {
            for (const p of g.placements.filter((x) => x.quantity < g.quantity)) {
              const rem = p.quantity - (g.placement[p.id] ?? 0);
              if (rem > 0) { await stage(g, undefined, opOf(g), rem, { placementId: p.id }); rows++; }
            }
            if (g.placements.length === 0) {
              for (const d of g.designs.filter((x) => x.quantity < g.quantity)) {
                const rem = d.quantity - (g.design[d.id] ?? 0);
                if (rem > 0) { await stage(g, undefined, d.operation, rem, { designId: d.id }); rows++; }
              }
            }
          }
          for (const sizeId of unitsOf(g)) if (await settleReady(g, sizeId)) rows++;
        }
        if (rows === 0) {
          throw new AppError("VALIDATION_ERROR", skipped.length > 0 ? `مفيش بند ينفع يتسجل دلوقتي — ${skipped.map((x) => `${x.label}: ${x.reason}`).join(" · ")}` : "كل البنود اتسجل إنتاجها بالكامل قبل كده");
        }
      } else {
        const touched = new Map<string, { g: GroupProgress; sizes: Set<string | undefined> }>();
        for (const line of input.lines) {
          const g = findGroup(ctx.groups, line.orderGroupId);
          if (g.sizes.length > 0 && !line.sizeId && !(line.placementId && g.placements.some((p) => p.id === line.placementId && p.quantity < g.quantity))) {
            throw new AppError("VALIDATION_ERROR", `«${g.label}» بمقاسات — اكتب الكمية قدام كل مقاس`);
          }
          if (line.sizeId && !g.sizes.some((s) => s.id === line.sizeId)) throw new AppError("VALIDATION_ERROR", "في مقاس مش تبع البند ده — افتح الصفحة من جديد");
          if (g.placements.length > 0) {
            if (!line.placementId) throw new AppError("VALIDATION_ERROR", `اختار مكان الشغل في «${g.label}»`);
            await stage(g, line.sizeId, opOf(g), line.quantity, { placementId: line.placementId });
            rows++;
            const t = touched.get(g.id) ?? { g, sizes: new Set() };
            t.sizes.add(line.sizeId);
            touched.set(g.id, t);
            continue;
          }
          if (line.placementId) throw new AppError("VALIDATION_ERROR", `«${g.label}» من غير أماكن شغل`);
          // Direct registration: N more pieces finished everything they need.
          const u = unitOf(g, line.sizeId);
          const target = u.ready + line.quantity;
          if (target > u.quantity) {
            throw new AppError("VALIDATION_ERROR", `«${g.label}»${line.sizeId ? ` مقاس ${(u as SizeProgress).label}` : ""}: فاضل ${n(Math.max(0, u.quantity - u.ready), ctx.unit)} بس`);
          }
          if (g.designs.length > 0) {
            for (const d of g.designs) {
              const need = d.quantity >= g.quantity ? target : line.sizeId ? 0 : Math.max(0, target - (g.quantity - d.quantity));
              const add = need - (u.design[d.id] ?? 0);
              if (add > 0) { await stage(g, line.sizeId, d.operation, add, { designId: d.id }); rows++; }
            }
          } else {
            for (const op of g.operations) {
              const add = target - (u.stage[op] ?? 0);
              if (add > 0) { await stage(g, line.sizeId, op, add); rows++; }
            }
          }
          await ready(g, line.sizeId, line.quantity);
          rows++;
        }
        for (const { g, sizes } of touched.values()) {
          const list = g.sizes.length > 0 ? unitsOf(g) : [undefined];
          for (const sizeId of list) if (sizes.has(sizeId) || sizes.has(undefined) || g.sizes.length === 0) if (await settleReady(g, sizeId)) rows++;
        }
      }
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PRODUCTION_STAGE_RECORDED, entityType: "Order", entityId: input.orderId, metadata: { batch: true, mode: input.mode, rows, lines: input.lines, skipped, date: input.date, ...ctx.auditMeta } });
      await refreshOrderStatus(tx, actor, input.orderId);
      return { created: true, rows, skipped };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await replay();
      if (again) return again;
    }
    throw error;
  }
}

/**
 * «تسجيل تسليم» for a whole order in ONE transaction.
 *  - FULL («تم تسليم الأوردر بالكامل»): delivers everything still owed —
 *    refused (nothing recorded) unless every item's remaining pieces are
 *    already «جاهز». Production is never fabricated.
 *  - PARTIAL: lines of (item, size?, garments). Placements are work on the
 *    same garment, so the customer delivery is counted in garments per item.
 * Each row is capped by ready − delivered (so never above ordered or produced),
 * stock products leave the warehouse once, and the status is refreshed.
 */
export async function recordDeliveryBatch(db: PrismaClient, actor: Actor, payload: unknown, scope?: DepartmentWriteScope): Promise<BatchResult> {
  // From a department view: the department's «تسجيل تسليم» switch, its items only.
  if (scope) await requireDepartment(db, actor, scope.departmentId, "deliver");
  else assertPermission(actor, "deliveries:record");
  const parsed = deliveryBatchSchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;
  if (input.mode === "PARTIAL" && input.lines.length === 0 && input.handovers.length === 0) throw new AppError("VALIDATION_ERROR", "اختار البنود واكتب الكميات اللي اتسلمت");
  const firstKey = rowKey(input.idempotencyKey, input.lines.length === 0 && input.mode === "PARTIAL" ? "h0" : "d0");
  const replay = async () => ((await db.delivery.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } })) || (await db.placementHandover.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } })) ? { created: false, rows: 0, skipped: [] } : null);
  const prior = await replay();
  if (prior) return prior;
  try {
    return await db.$transaction(async (tx) => {
      const ctx = await openOrderForWrite(tx, actor, input.orderId, scope, "deliver");
      if ((await tx.delivery.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } })) || (await tx.placementHandover.findUnique({ where: { idempotencyKey: firstKey }, select: { id: true } }))) return { created: false, rows: 0, skipped: [] };
      await assertPeriodOpen(tx, input.deliveredAt, "التسليم");
      await assertOrderPeriodOpen(tx, input.orderId);
      let seq = 0;
      const meta = () => ({ orderId: input.orderId, deliveredAt: input.deliveredAt, notes: input.notes, idempotencyKey: rowKey(input.idempotencyKey, `d${seq++}`) });
      let lines: { g: GroupProgress; line: Line }[];
      if (input.mode === "FULL") {
        lines = [];
        const missing: string[] = [];
        for (const g of ctx.groups.filter((x) => !x.dependency)) {
          for (const sizeId of unitsOf(g)) {
            const u = unitOf(g, sizeId);
            const owed = u.quantity - u.delivered;
            if (owed <= 0) continue;
            if (u.ready - u.delivered < owed) missing.push(`${g.label}${sizeId ? ` مقاس ${(u as SizeProgress).label}` : ""} (جاهز ${n(u.ready - u.delivered, ctx.unit)} من ${n(owed, ctx.unit)})`);
            lines.push({ g, line: { sizeId, quantity: owed } });
          }
        }
        if (missing.length > 0) throw new AppError("VALIDATION_ERROR", `الإنتاج لسه مخلصش — مينفعش تسليم كامل: ${missing.join("، ")}. سجّل الإنتاج الأول أو سلّم جزء.`);
        if (lines.length === 0) throw new AppError("CONFLICT", "الأوردر اتسلم بالكامل قبل كده");
      } else {
        lines = input.lines.map((l) => {
          const g = findGroup(ctx.groups, l.orderGroupId);
          if (g.sizes.length > 0 && !l.sizeId) throw new AppError("VALIDATION_ERROR", `«${g.label}» بمقاسات — اكتب الكمية قدام كل مقاس`);
          if (g.sizes.length === 0 && l.sizeId) throw new AppError("VALIDATION_ERROR", `«${g.label}» من غير مقاسات`);
          if (l.sizeId && !g.sizes.some((s) => s.id === l.sizeId)) throw new AppError("VALIDATION_ERROR", "في مقاس مش تبع البند ده — افتح الصفحة من جديد");
          if (g.dependency) throw new AppError("VALIDATION_ERROR", `«${g.label}» شغل على قطع بند تاني — التسليم بيتسجل على بند التصنيع نفسه`);
          return { g, line: { sizeId: l.sizeId, quantity: l.quantity } };
        });
      }
      for (const { g, line } of lines) {
        await labelled(g, () => deliverLine(tx, actor, ctx, g, line, meta()));
      }
      // Placement handovers: per placement (+ size), capped by that placement's produced pieces.
      let h = 0;
      for (const l of input.handovers) {
        const g = findGroup(ctx.groups, l.orderGroupId);
        const p = g.placements.find((x) => x.id === l.placementId);
        if (!p) throw new AppError("VALIDATION_ERROR", `المكان مش تبع «${g.label}»`);
        if (g.sizes.length > 0 && !l.sizeId) throw new AppError("VALIDATION_ERROR", `«${g.label}» بمقاسات — اكتب كمية كل مقاس`);
        const u = unitOf(g, l.sizeId);
        const produced = u.placement[p.id] ?? 0;
        const handedRows = await tx.placementHandover.aggregate({ where: { orderGroupId: g.id, placementId: p.id, voidedAt: null, ...(l.sizeId ? { orderGroupSizeId: l.sizeId } : {}) }, _sum: { quantity: true } });
        const handed = handedRows._sum.quantity ?? 0;
        if (handed + l.quantity > produced) throw new AppError("VALIDATION_ERROR", `«${g.label}» — ${p.label}: اتعمل ${produced} واتسلم منهم ${handed} — المتاح ${Math.max(0, produced - handed)} بس`);
        const row = await tx.placementHandover.create({
          data: { orderId: input.orderId, orderGroupId: g.id, placementId: p.id, orderGroupSizeId: l.sizeId ?? null, quantity: l.quantity, handedAt: dateFromString(input.deliveredAt), notes: input.notes ?? null, idempotencyKey: rowKey(input.idempotencyKey, `h${h++}`), recordedById: actor.id },
          select: { id: true },
        });
        await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PLACEMENT_HANDOVER_RECORDED, entityType: "PlacementHandover", entityId: row.id, metadata: { orderId: input.orderId, orderGroupId: g.id, departmentId: g.departmentId, placement: p.label, quantity: l.quantity, batch: true } });
      }
      await refreshOrderStatus(tx, actor, input.orderId);
      return { created: true, rows: lines.length + h, skipped: [] };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await replay();
      if (again) return again;
    }
    throw error;
  }
}

// ───────────────────────────── Owner corrections ─────────────────────────────

function parseVoid(payload: { id?: unknown; reason?: unknown }) {
  const parsed = voidRecordSchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  return parsed.data;
}

/** Void "N pieces finished step X" — refused if ready pieces (of that size) depend on it. */
export async function voidStageProgress(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const { id, reason } = parseVoid(payload);
  const row = await db.productionStageProgress.findUnique({ where: { id }, select: { orderId: true } });
  if (!row) throw new AppError("NOT_FOUND", "السجل مش موجود");
  return db.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const rec = await tx.productionStageProgress.findUniqueOrThrow({ where: { id } });
    if (rec.voidedAt) throw new AppError("CONFLICT", "السجل ده ملغي بالفعل");
    const g = findGroup(await loadGroupProgress(tx, rec.orderId), rec.orderGroupId);
    const t = targetOf(g, rec.orderGroupSizeId ?? undefined);
    // Placement work already handed over can't lose its production record.
    if (rec.placementId) {
      const rows = await tx.placementHandover.aggregate({ where: { orderGroupId: rec.orderGroupId, placementId: rec.placementId, voidedAt: null, ...(rec.orderGroupSizeId ? { orderGroupSizeId: rec.orderGroupSizeId } : {}) }, _sum: { quantity: true } });
      const handed = rows._sum.quantity ?? 0;
      const producedAfter = (t.placement[rec.placementId] ?? 0) - rec.quantity;
      if (producedAfter < handed) throw new AppError("CONFLICT", `مينفعش: اتسلم من المكان ده ${formatNumber(handed)}، والإنتاج هيبقى ${formatNumber(producedAfter)} بس. ألغِ تسليم المكان الأول.`);
    }
    const after = rec.placementId ? (t.placement[rec.placementId] ?? 0) - rec.quantity : (t.stage[rec.operation] ?? 0) - rec.quantity;
    const pl = rec.placementId ? g.placements.find((x) => x.id === rec.placementId) : undefined;
    // A placement on every piece bounds «جاهز» like a step; a partial placement bounds it on the item total.
    const readyBound = pl ? (pl.quantity >= g.quantity ? after : after + (t.quantity - Math.min(t.quantity, pl.quantity))) : after;
    if (readyBound < t.ready) {
      const who = t.label ? ` (مقاس ${t.label})` : "";
      throw new AppError("CONFLICT", `مينفعش: اتسجل ${formatNumber(t.ready)} قطعة جاهزة${who}، و${OPERATION_LABELS[rec.operation]} هيبقى ${formatNumber(after)} بس. ألغِ سجل الجاهز الأول.`);
    }
    await tx.productionStageProgress.update({ where: { id }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason } });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.PRODUCTION_STAGE_VOIDED,
      entityType: "ProductionStageProgress",
      entityId: id,
      metadata: { orderId: rec.orderId, operation: rec.operation, quantity: rec.quantity, size: t.label ?? null, reason },
    });
    await refreshOrderStatus(tx, actor, rec.orderId);
    return { orderId: rec.orderId };
  });
}

/** Void a "ready" record — refused if delivered pieces (of that size) depend on it. */
export async function voidReady(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const { id, reason } = parseVoid(payload);
  const row = await db.productionReady.findUnique({ where: { id }, select: { orderId: true } });
  if (!row) throw new AppError("NOT_FOUND", "السجل مش موجود");
  return db.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const rec = await tx.productionReady.findUniqueOrThrow({ where: { id } });
    if (rec.voidedAt) throw new AppError("CONFLICT", "السجل ده ملغي بالفعل");
    const g = findGroup(await loadGroupProgress(tx, rec.orderId), rec.orderGroupId);
    const t = targetOf(g, rec.orderGroupSizeId ?? undefined);
    if (t.ready - rec.quantity < t.delivered) {
      const who = t.label ? ` (مقاس ${t.label})` : "";
      throw new AppError("CONFLICT", `مينفعش: اتسلم ${formatNumber(t.delivered)} قطعة${who}، والجاهز هيبقى ${formatNumber(t.ready - rec.quantity)} بس. ألغِ التسليم الأول لو كان غلط.`);
    }
    await tx.productionReady.update({ where: { id }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason } });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.PRODUCTION_READY_VOIDED,
      entityType: "ProductionReady",
      entityId: id,
      metadata: { orderId: rec.orderId, quantity: rec.quantity, size: t.label ?? null, reason },
    });
    await refreshOrderStatus(tx, actor, rec.orderId);
    return { orderId: rec.orderId };
  });
}

export async function voidDelivery(db: PrismaClient, actor: Actor, payload: { id?: unknown; reason?: unknown }) {
  assertPermission(actor, "production:correct");
  const { id, reason } = parseVoid(payload);
  const row = await db.delivery.findUnique({ where: { id }, select: { orderId: true } });
  if (!row) throw new AppError("NOT_FOUND", "التسليم مش موجود");
  return db.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const dated = await tx.delivery.findUniqueOrThrow({ where: { id }, select: { deliveredAt: true } });
    await assertPeriodOpen(tx, dated.deliveredAt, "إلغاء التسليم");
    await assertOrderPeriodOpen(tx, row.orderId);
    const updated = await tx.delivery.updateMany({ where: { id, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: reason } });
    if (updated.count === 0) throw new AppError("CONFLICT", "التسليم ده ملغي بالفعل");
    const rec = await tx.delivery.findUniqueOrThrow({ where: { id }, select: { orderId: true, quantity: true, orderGroupSize: { select: { label: true } } } });
    // The goods didn't leave after all: put sold stock back (an exact reversal) and hold it for the order again.
    const soldMoves = await tx.stockMovement.findMany({ where: { deliveryId: id, reversedBy: null } });
    if (soldMoves.length > 0) await assertCostsOpen(tx, rec.orderId);
    for (const m of soldMoves) {
      await postMovement(tx, actor, {
        productId: m.productId,
        size: m.sizeLabel,
        type: "REVERSAL",
        quantity: -BigInt(Math.round(Number(m.quantity.toString()) * 1000)),
        date: todayDateString(),
        orderId: m.orderId,
        orderGroupId: m.orderGroupId,
        requirementId: m.requirementId,
        reversalOfId: m.id,
        idempotencyKey: randomUUID(),
        notes: `إلغاء تسليم: ${reason}`,
      });
      if (m.requirementId) await reserveRequirement(tx, m.requirementId);
    }
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.DELIVERY_VOIDED,
      entityType: "Delivery",
      entityId: id,
      metadata: { orderId: rec.orderId, quantity: rec.quantity, size: rec.orderGroupSize?.label ?? null, reason },
    });
    await refreshOrderStatus(tx, actor, rec.orderId);
    return { orderId: rec.orderId };
  });
}

// ───────────────────────────── Read ─────────────────────────────

type HistoryBase = {
  id: string;
  date: string;
  groupPosition: number;
  /** «اسم البند» or «البند N». */
  groupLabel: string;
  sizeLabel: string | null;
  quantity: number;
  notes: string | null;
  recordedByName: string;
  createdAt: Date;
  voided: null | { byName: string; reason: string };
};

export type OrderProduction = {
  unit: QuantityUnit;
  totals: ReturnType<typeof totalsOf>;
  groups: GroupProgress[];
  stageHistory: (HistoryBase & { operation: PrintOperation; fromWorker: string | null; designLabel: string | null })[];
  readyHistory: HistoryBase[];
  deliveryHistory: HistoryBase[];
};

/**
 * Production view of one order. Needs "production:view" or "deliveries:view"
 * plus access to the order. Totals (physical pieces) come with either; the
 * step/ready history needs production:view and the delivery history needs
 * deliveries:view — the other history is not even queried.
 */
export async function getOrderProduction(db: DbClient, actor: Actor, orderId: string): Promise<OrderProduction | null> {
  const seeProduction = hasPermission(actor, "production:view");
  const seeDeliveries = hasPermission(actor, "deliveries:view");
  if (!seeProduction && !seeDeliveries) assertPermission(actor, "production:view");
  if (!(await canAccessOrder(db, actor, orderId, { includeArchived: true }))) return null;
  const order = await db.order.findUnique({ where: { id: orderId }, select: { unit: true } });
  if (!order) return null;
  const by = {
    recordedBy: { select: { name: true } },
    voidedBy: { select: { name: true } },
    orderGroup: { select: { position: true, name: true } },
    orderGroupSize: { select: { label: true } },
  } as const;
  const [groups, stages, ready, deliveries] = await Promise.all([
    loadGroupProgress(db, orderId),
    db.productionStageProgress.findMany({
      where: seeProduction ? { orderId } : { orderId, id: { in: [] } },
      orderBy: [{ workDate: "desc" }, { createdAt: "desc" }],
      include: { ...by, workLog: { select: { worker: { select: { name: true } } } }, design: { select: { position: true, name: true } } },
    }),
    db.productionReady.findMany({ where: seeProduction ? { orderId } : { orderId, id: { in: [] } }, orderBy: [{ readyDate: "desc" }, { createdAt: "desc" }], include: by }),
    db.delivery.findMany({ where: seeDeliveries ? { orderId } : { orderId, id: { in: [] } }, orderBy: [{ deliveredAt: "desc" }, { createdAt: "desc" }], include: by }),
  ]);
  const common = (
    r: {
      id: string;
      quantity: number;
      notes: string | null;
      createdAt: Date;
      voidedAt: Date | null;
      voidReason: string | null;
      recordedBy: { name: string };
      voidedBy: { name: string } | null;
      orderGroup: { position: number; name: string | null };
      orderGroupSize: { label: string } | null;
    },
    date: Date,
  ): HistoryBase => ({
    id: r.id,
    date: dateToString(date),
    groupPosition: r.orderGroup.position,
    groupLabel: itemLabel(r.orderGroup.position, r.orderGroup.name),
    sizeLabel: r.orderGroupSize?.label ?? null,
    quantity: r.quantity,
    notes: r.notes,
    recordedByName: r.recordedBy.name,
    createdAt: r.createdAt,
    voided: r.voidedAt && r.voidReason ? { byName: r.voidedBy?.name ?? "", reason: r.voidReason } : null,
  });
  return {
    unit: order.unit,
    totals: totalsOf(groups),
    groups,
    stageHistory: stages.map((s) => ({
      ...common(s, s.workDate),
      operation: s.operation,
      fromWorker: s.workLog?.worker.name ?? null,
      designLabel: s.design ? designLabel(s.design.position, s.design.name) : null,
    })),
    readyHistory: ready.map((r) => common(r, r.readyDate)),
    deliveryHistory: deliveries.map((d) => common(d, d.deliveredAt)),
  };
}

/** Required / ready / delivered per order, for list cards (one query per table). */
export async function productionTotalsByOrder(db: DbClient, orderIds: string[]) {
  const result = new Map<string, { ready: number; delivered: number }>();
  if (orderIds.length === 0) return result;
  const [ready, delivered] = await Promise.all([
    db.productionReady.groupBy({ by: ["orderId"], where: { orderId: { in: orderIds }, voidedAt: null }, _sum: { quantity: true } }),
    db.delivery.groupBy({ by: ["orderId"], where: { orderId: { in: orderIds }, voidedAt: null }, _sum: { quantity: true } }),
  ]);
  for (const id of orderIds) result.set(id, { ready: 0, delivered: 0 });
  for (const r of ready) result.get(r.orderId)!.ready = r._sum.quantity ?? 0;
  for (const d of delivered) result.get(d.orderId)!.delivered = d._sum.quantity ?? 0;
  return result;
}

/** Production numbers for the dashboard. Quantities are per unit — never added across units. */
/** Production numbers for the dashboard, over the orders the actor may see only. */
export async function getProductionDashboard(db: DbClient, actor: Actor) {
  assertPermission(actor, "orders:view");
  const scope = orderScopeSql(actor, "o");
  const today = todayDateString();
  const month = monthRange(today);
  const [completed, deliveriesToday, deliveredByUnit] = await Promise.all([
    db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM orders o
      WHERE o.status = 'COMPLETED' AND ${scope}
        AND (o.completed_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN ${month.from}::date AND ${month.to}::date`,
    db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM deliveries d JOIN orders o ON o.id = d.order_id
      WHERE d.voided_at IS NULL AND d.delivered_at = ${today}::date AND ${scope}`,
    db.$queryRaw<{ unit: QuantityUnit; qty: number }[]>`
      SELECT o.unit AS unit, SUM(d.quantity)::int AS qty
      FROM deliveries d JOIN orders o ON o.id = d.order_id
      WHERE d.voided_at IS NULL AND d.delivered_at BETWEEN ${month.from}::date AND ${month.to}::date AND ${scope}
      GROUP BY o.unit ORDER BY o.unit`,
  ]);
  return { completedThisMonth: completed[0]?.n ?? 0, deliveriesToday: deliveriesToday[0]?.n ?? 0, deliveredThisMonth: deliveredByUnit };
}

// ───────────────────────────── Overproduction exception («إنتاج زيادة») ─────────────────────────────

const excessSchema = z.object({
  idempotencyKey: z.uuid(),
  orderId: z.uuid(),
  orderGroupId: z.uuid(),
  placementId: z.uuid().optional(),
  sizeId: z.uuid().optional(),
  quantity: z.number().int().positive("اكتب عدد أكبر من صفر").max(100_000),
  date: batchDate,
  reason: z.string().trim().min(3, "اكتب سبب الزيادة").max(300),
});

/**
 * Pieces produced BEYOND the ordered quantity, recorded on purpose with a
 * reason (production:correct). Allowed only once the item (or that
 * placement / size) is fully produced, and kept apart: it never raises
 * produced, ready, deliverable or invoiced quantities. Audited; idempotent.
 */
export async function recordProductionExcess(db: PrismaClient, actor: Actor, payload: unknown): Promise<Created> {
  assertPermission(actor, "production:correct");
  const parsed = excessSchema.safeParse(payload);
  if (!parsed.success) invalid(parsed.error);
  const input = parsed.data;
  return idempotent(
    () => db.productionExcess.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } }),
    () =>
      db.$transaction(async (tx) => {
        const ctx = await openOrderForWrite(tx, actor, input.orderId);
        const g = findGroup(ctx.groups, input.orderGroupId);
        const u = unitOf(g, input.sizeId);
        if (input.sizeId && !g.sizes.some((s) => s.id === input.sizeId)) throw new AppError("VALIDATION_ERROR", "المقاس مش تبع البند ده");
        const p = input.placementId ? g.placements.find((x) => x.id === input.placementId) : undefined;
        if (input.placementId && !p) throw new AppError("VALIDATION_ERROR", "المكان مش تبع البند ده");
        const full = p ? (u.placement[p.id] ?? 0) >= (input.sizeId ? u.quantity : p.quantity) : u.ready >= u.quantity;
        if (!full) throw new AppError("VALIDATION_ERROR", "لسه في كمية مطلوبة — سجّلها إنتاج عادي. الزيادة بتتسجل بعد ما المطلوب يخلص.");
        const row = await tx.productionExcess.create({
          data: { orderId: input.orderId, orderGroupId: g.id, placementId: p?.id ?? null, sizeLabel: input.sizeId ? (u as SizeProgress).label : null, quantity: input.quantity, workDate: dateFromString(input.date), reason: input.reason, idempotencyKey: input.idempotencyKey, recordedById: actor.id },
          select: { id: true },
        });
        await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PRODUCTION_STAGE_RECORDED, entityType: "ProductionExcess", entityId: row.id, metadata: { excess: true, orderId: input.orderId, orderGroupId: g.id, departmentId: g.departmentId, placement: p?.label ?? null, size: input.sizeId ? (u as SizeProgress).label : null, quantity: input.quantity, reason: input.reason } });
        return row;
      }),
  );
}

/** Recorded overproduction of an order (shown apart from production). */
export async function listProductionExcess(db: DbClient, orderId: string) {
  return db.productionExcess.findMany({ where: { orderId }, orderBy: { createdAt: "desc" }, select: { id: true, orderGroupId: true, sizeLabel: true, quantity: true, workDate: true, reason: true, createdAt: true, recordedBy: { select: { name: true } } } });
}
