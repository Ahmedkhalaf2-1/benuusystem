import { z } from "zod";
import { PAYMENT_METHODS } from "@/lib/orders/labels";
import { insertCreditEntry } from "./customer-account-service";
import { assertOrderPeriodOpen } from "./period-lock";
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { OrderPricing, OrderStatus, PaymentMethod, PrintOperation, QuantityUnit, WorkUnit } from "@/generated/prisma/enums";
import { assertPermission, hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, daysBetween, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { centsToDecimalString, formatMoney, toCents, type Cents } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { OPEN_ORDER_STATUSES, OPERATION_LABELS, describeOperations, designLabel, itemLabel } from "@/lib/orders/labels";
import {
  createOrderSchema,
  RECEIVED_DATE_FUTURE_MESSAGE,
  updateOrderSchema,
  type CreateOrderInput,
  type CreateOrderPayload,
  type UpdateOrderInput,
  type UpdateOrderPayload,
} from "@/lib/validations/order";
import { toFieldErrors } from "@/lib/validations/utils";
import {
  lockOrder,
  nextOrderNumber,
  paidByOrderIds,
  sumValidPayments,
} from "@/server/repositories/order-repository";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { accountForNewPayment } from "./treasury-service";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { insertCustomer } from "./customer-service";
import { loadGroupProgress, productionTotalsByOrder, refreshOrderStatus } from "./production-service";
import { ORDER_SUMMARY_SELECT, isOverdue, toOrderSummary, type OrderSummary } from "./order-dto";
import { canSeeOrderPrices, orderScope, orderScopeSql, requireOrderAccess } from "./order-access";
import { applyOrderAccess, parseOrderAccess } from "./order-visibility-service";
import { suggestDepartmentId } from "@/lib/departments/suggest";
import { isLegacyLinear, itemLineCents, linearLineCents } from "@/lib/orders/work-kinds";
import { formatQuantity, parseQuantity } from "@/lib/finance/usage";
import { isDepartmentKind, isItemSpecs, SERVICE_CONFIG, specLines, type ItemSpecs } from "@/lib/orders/services";
import { designFileUrl } from "./design-service";
import { allocationSnapshot } from "./department-finance";
import { applyDependencies, applyOrderInventory } from "./order-inventory-service";
import { createItemWorkflows } from "./workflow-service";
import {
  applyDesignLinks,
  applyPlacements,
  checkDesignAssets,
  claimDesignsForCustomer,
  resolveServiceItems,
  serviceColumns,
  serviceKey,
  specOptionIds,
  type PreviousItem,
  type ResolvedItem,
} from "./order-items-service";
import { markCostsNeedReview } from "./cost-review-service";

// ───────────────────────────── Create ─────────────────────────────

export type CreateOrderResult = { orderId: string; number: number; created: boolean };

export function parseCreateOrder(payload: CreateOrderPayload): CreateOrderInput {
  const parsed = createOrderSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", "راجع البيانات المكتوبة", {
      fieldErrors: toFieldErrors(parsed.error),
    });
  }
  return parsed.data;
}

async function findByIdempotencyKey(db: DbClient, key: string): Promise<CreateOrderResult | null> {
  const existing = await db.order.findUnique({
    where: { idempotencyKey: key },
    select: { id: true, number: true },
  });
  return existing ? { orderId: existing.id, number: existing.number, created: false } : null;
}

async function resolveCustomerId(
  tx: DbTransaction,
  actor: Actor,
  choice: CreateOrderInput["customer"],
): Promise<string> {
  if (choice.mode === "new") {
    assertPermission(actor, "customers:manage");
    const customer = await insertCustomer(tx, actor, { name: choice.name, phone: choice.phone, notes: undefined });
    return customer.id;
  }
  const exists = await tx.customer.findUnique({ where: { id: choice.id }, select: { id: true } });
  if (!exists) {
    throw new AppError("VALIDATION_ERROR", "العميل ده مش موجود", {
      fieldErrors: { customer: ["العميل ده مش موجود، اختاره تاني"] },
    });
  }
  return choice.id;
}

/** The new per-item columns, as stored. */
function itemFields(group: CreateOrderInput["groups"][number], resolved?: ResolvedItem) {
  return {
    ...serviceColumns(group, resolved),
    name: group.name,
    unitPrice: group.unitPrice === null ? null : centsToDecimalString(group.unitPrice),
    pressesPerUnit: group.pressesPerUnit,
    departmentId: group.departmentId,
    // Work kind & linear-meter measurement (null for garment / ready-made items).
    workKind: group.workKind,
    variant: group.variant,
    variantText: group.variantText,
    threadColor: group.threadColor,
    saleUnit: group.saleUnit,
    pricingBasis: group.pricingBasis,
    fileWidthMm: group.linear?.fileWidthMm ?? null,
    fileLengthMm: group.linear?.fileLengthMm ?? null,
    copiesPerRow: group.linear?.copiesPerRow ?? null,
    rollWidthMm: group.linear?.rollWidthMm ?? null,
    billableLengthMm: group.linear?.billableLengthMm ?? null,
    measuredQuantity: group.measuredQuantity,
  };
}

/**
 * Gives every item exactly ONE department («القسم»):
 * - a department sent by the form must exist and be active (an existing item
 *   may keep a department that was deactivated since);
 * - none sent: an existing item keeps its department; otherwise the
 *   documented suggestion rule picks one among the active departments.
 * The item's whole value belongs to that department — never split or doubled.
 */
async function resolveItemDepartments(
  tx: DbTransaction,
  productType: string,
  groups: { id?: string; name: string | null; operations: PrintOperation[]; designs: { operation: PrintOperation }[]; departmentId: string | null; workKind?: string | null }[],
  current: Map<string, string | null> = new Map(),
) {
  const departments = await tx.department.findMany({ select: { id: true, key: true, isActive: true } });
  const active = departments.filter((d) => d.isActive).map((d) => ({ id: d.id, key: d.key, name: "" }));
  const byId = new Map(departments.map((d) => [d.id, d]));
  groups.forEach((g, index) => {
    const before = g.id ? (current.get(g.id) ?? null) : null;
    if (g.departmentId) {
      const dep = byId.get(g.departmentId);
      if (!dep || (!dep.isActive && dep.id !== before)) {
        throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`groups.${index}.departmentId`]: ["القسم ده مش موجود أو متوقف — اختار قسم تاني"] } });
      }
      return;
    }
    g.departmentId = before ?? suggestDepartmentId(active, { name: g.name, productType, designs: g.designs, operations: g.operations, workKind: g.workKind });
  });
}

function groupsCreateData(groups: CreateOrderInput["groups"], resolved: Map<number, ResolvedItem>) {
  return groups.map((group, index) => ({
    position: index + 1,
    quantity: group.quantity,
    material: group.material,
    notes: group.notes,
    ...itemFields(group, resolved.get(index)),
    operations: { create: group.operations.map((operation) => ({ operation })) },
    sizes: { create: group.sizes.map((size, i) => ({ label: size.label, quantity: size.quantity, position: i + 1 })) },
    designs: { create: group.designs.map((design, i) => designData(design, i)) },
  }));
}

type DesignInput = CreateOrderInput["groups"][number]["designs"][number];

function designData(design: DesignInput, index: number) {
  return {
    position: index + 1,
    name: design.name,
    operation: design.operation,
    placements: design.placements,
    customPlacements: design.customPlacements,
    quantity: design.quantity,
    pressesPerUnit: design.pressesPerUnit,
    notes: design.notes,
  };
}

/**
 * Applies edited designs of one item IN PLACE (ids kept, so their production
 * records stay attached). Refuses edits that would rewrite recorded work:
 * removing a design with progress, changing its operation after work was
 * recorded, or cutting its quantity below the pieces already done. An older
 * item whose progress was recorded at item level is never split into designs
 * (that history can't be assigned to a design truthfully).
 */
async function applyDesignChanges(tx: DbTransaction, groupId: string, groupIndex: number, designs: DesignInput[]) {
  const existing = await tx.orderGroupDesign.findMany({ where: { orderGroupId: groupId }, select: { id: true, position: true, operation: true, name: true } });
  const field = (d: number, key: string) => `groups.${groupIndex}.designs.${d}.${key}`;

  if (existing.length === 0 && designs.length > 0) {
    const itemLevel = await tx.productionStageProgress.count({ where: { orderGroupId: groupId, designId: null } });
    if (itemLevel > 0) {
      throw new AppError("CONFLICT", `البند ${groupIndex + 1} عليه إنتاج متسجل على البند كله — مينفعش يتقسم لرسومات. سيبه زي ما هو أو أضف بند جديد.`);
    }
  }

  const byId = new Map(existing.map((d) => [d.id, d]));
  const kept = new Set<string>();
  designs.forEach((d, i) => {
    if (!d.id) return;
    if (!byId.has(d.id) || kept.has(d.id)) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field(i, "name")]: ["الرسمة دي مش تبع البند ده. افتح صفحة التعديل من جديد."] } });
    }
    kept.add(d.id);
  });

  const progress = await tx.productionStageProgress.groupBy({ by: ["designId"], where: { orderGroupId: groupId, designId: { not: null }, voidedAt: null }, _sum: { quantity: true } });
  const anyRows = await tx.productionStageProgress.groupBy({ by: ["designId"], where: { orderGroupId: groupId, designId: { not: null } }, _count: { _all: true } });
  const done = new Map(progress.map((r) => [r.designId!, r._sum.quantity ?? 0]));
  const hasRows = new Set(anyRows.map((r) => r.designId!));

  const removed = existing.filter((d) => !kept.has(d.id));
  const blocked = removed.filter((d) => hasRows.has(d.id));
  if (blocked.length > 0) {
    throw new AppError("CONFLICT", `${blocked.map((d) => designLabel(d.position, d.name)).join("، ")} عليها إنتاج متسجل ومينفعش تتشال.`);
  }
  designs.forEach((d, i) => {
    if (!d.id) return;
    const before = byId.get(d.id)!;
    if (before.operation !== d.operation && hasRows.has(d.id)) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field(i, "operation")]: ["مينفعش تغيّر نوع شغل رسمة اتسجل عليها إنتاج"] } });
    }
    const already = done.get(d.id) ?? 0;
    if (d.quantity < already) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field(i, "quantity")]: [`مينفعش تقل عن اللي اتعمل فعلًا (${already})`] } });
    }
  });

  for (const d of existing.filter((x) => kept.has(x.id))) {
    await tx.orderGroupDesign.update({ where: { id: d.id }, data: { position: d.position + 1000 } });
  }
  if (removed.length > 0) await tx.orderGroupDesign.deleteMany({ where: { id: { in: removed.map((d) => d.id) } } });
  for (const [i, d] of designs.entries()) {
    if (d.id) await tx.orderGroupDesign.update({ where: { id: d.id }, data: designData(d, i) });
    else await tx.orderGroupDesign.create({ data: { ...designData(d, i), orderGroupId: groupId } });
  }
}

/**
 * Applies an edited size breakdown to an existing group IN PLACE (matched by
 * label, so "M" keeps its identity when its quantity changes). Refuses edits
 * that would rewrite history: splitting a group into sizes after unsized
 * production/deliveries exist, removing a size with records, or cutting a size
 * below what was already produced or made ready for it.
 */
async function applySizeChanges(
  tx: DbTransaction,
  groupId: string,
  index: number,
  sizes: UpdateOrderInput["groups"][number]["sizes"],
) {
  const fail = (message: string): never => {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`groups.${index}.sizes`]: [message] } });
  };
  const current = await tx.orderGroupSize.findMany({ where: { orderGroupId: groupId }, select: { id: true, label: true } });
  const anyWhere = { orderGroupId: groupId };
  const [unsizedStage, unsizedReady, unsizedDelivered] = await Promise.all([
    tx.productionStageProgress.count({ where: { ...anyWhere, orderGroupSizeId: null } }),
    tx.productionReady.count({ where: { ...anyWhere, orderGroupSizeId: null } }),
    tx.delivery.count({ where: { ...anyWhere, orderGroupSizeId: null } }),
  ]);
  if (sizes.length > 0 && current.length === 0 && unsizedStage + unsizedReady + unsizedDelivered > 0) {
    fail("المجموعة دي اتسجل عليها إنتاج أو تسليم من غير مقاسات، فمينفعش نقسّمها على مقاسات دلوقتي (مش هنخترع أرقام قديمة).");
  }

  // Sizes referenced by any record (voided too: their rows still point here).
  const referenced = new Set(
    (
      await Promise.all([
        tx.productionStageProgress.findMany({ where: { ...anyWhere, orderGroupSizeId: { not: null } }, select: { orderGroupSizeId: true }, distinct: ["orderGroupSizeId"] }),
        tx.productionReady.findMany({ where: { ...anyWhere, orderGroupSizeId: { not: null } }, select: { orderGroupSizeId: true }, distinct: ["orderGroupSizeId"] }),
        tx.delivery.findMany({ where: { ...anyWhere, orderGroupSizeId: { not: null } }, select: { orderGroupSizeId: true }, distinct: ["orderGroupSizeId"] }),
      ])
    )
      .flat()
      .map((r) => r.orderGroupSizeId!),
  );
  // Already produced per size: the most any one step or "ready" reached.
  const [stageRows, readyRows] = await Promise.all([
    tx.productionStageProgress.groupBy({ by: ["orderGroupSizeId", "operation"], where: { ...anyWhere, voidedAt: null, orderGroupSizeId: { not: null } }, _sum: { quantity: true } }),
    tx.productionReady.groupBy({ by: ["orderGroupSizeId"], where: { ...anyWhere, voidedAt: null, orderGroupSizeId: { not: null } }, _sum: { quantity: true } }),
  ]);
  const produced = new Map<string, number>();
  for (const row of [...stageRows, ...readyRows]) {
    const id = row.orderGroupSizeId!;
    produced.set(id, Math.max(produced.get(id) ?? 0, row._sum.quantity ?? 0));
  }

  const byLabel = new Map(current.map((c) => [c.label, c]));
  const keptLabels = new Set(sizes.map((x) => x.label));
  for (const old of current) {
    if (!keptLabels.has(old.label) && referenced.has(old.id)) {
      fail(`المقاس ${old.label} عليه إنتاج أو تسليم متسجل ومينفعش يتشال.`);
    }
  }
  for (const size of sizes) {
    const existing = byLabel.get(size.label);
    const done = existing ? (produced.get(existing.id) ?? 0) : 0;
    if (size.quantity < done) fail(`المقاس ${size.label} اتعمل منه ${done} بالفعل — الكمية مينفعش تقل عن كده.`);
  }

  const removed = current.filter((c) => !keptLabels.has(c.label));
  if (removed.length > 0) await tx.orderGroupSize.deleteMany({ where: { id: { in: removed.map((r) => r.id) } } });
  for (const [i, size] of sizes.entries()) {
    const existing = byLabel.get(size.label);
    if (existing) {
      await tx.orderGroupSize.update({ where: { id: existing.id }, data: { quantity: size.quantity, position: i + 1 } });
    } else {
      await tx.orderGroupSize.create({ data: { orderGroupId: groupId, label: size.label, quantity: size.quantity, position: i + 1 } });
    }
  }
}

/**
 * Creates an order with its groups, an optional inline new customer and the
 * advance payment — all in ONE transaction. Safe to retry: the same
 * idempotency key always returns the same order instead of a duplicate.
 */
export async function createOrder(
  db: PrismaClient,
  actor: Actor,
  payload: CreateOrderPayload,
  /** «ظهور الأوردر للعمال» — owner only. Omitted: PRIVATE for the owner. */
  accessPayload?: unknown,
): Promise<CreateOrderResult> {
  assertPermission(actor, "orders:create");
  // Authorization before validation: a staff member trying to set visibility is refused outright.
  if (accessPayload !== undefined && accessPayload !== null) assertPermission(actor, "orders:manage-access");
  const input = parseCreateOrder(payload);
  const access = accessPayload === undefined || accessPayload === null ? null : parseOrderAccess(accessPayload);
  // A staff member's new order is visible to its creator only (the owner can widen it).
  const ownedByStaff = !isOwner(actor);

  const previous = await findByIdempotencyKey(db, input.idempotencyKey);
  if (previous) return previous;

  try {
    return await db.$transaction(async (tx) => {
      const customerId = await resolveCustomerId(tx, actor, input.customer);
      const resolved = await resolveServiceItems(tx, input.groups);
      await checkDesignAssets(tx, input.groups, input.attachmentIds);
      await assertCodeFree(tx, input.code);
      await resolveItemDepartments(tx, input.productType, input.groups);
      const number = await nextOrderNumber(tx);

      const order = await tx.order.create({
        data: {
          number,
          customerId,
          title: input.title,
          productType: input.productType,
          material: input.material,
          quantity: input.quantity,
          unit: input.unit,
          totalPrice: centsToDecimalString(input.totalPrice),
          pricing: input.pricing === "items" ? "PER_ITEM" : "ORDER_TOTAL",
          receivedDate: dateFromString(input.receivedDate),
          deliveryDate: dateFromString(input.deliveryDate),
          notes: input.notes,
          idempotencyKey: input.idempotencyKey,
          createdById: actor.id,
          // Every new order is tracked until its costs are reviewed and closed («التكاليف»).
          costStatus: "PENDING",
          code: input.code ?? null,
          groups: { create: groupsCreateData(input.groups, resolved) },
          ...(ownedByStaff
            ? { visibility: "SELECTED_STAFF" as const, access: { create: { userId: actor.id, grantedById: actor.id } } }
            : {}),
        },
        select: { id: true, number: true, visibility: true, groups: { orderBy: { position: "asc" }, select: { id: true, departmentId: true } } },
      });

      // Placements and designs of the service items (paper material: inventory below).
      for (const [index, group] of input.groups.entries()) {
        const row = order.groups[index]!;
        const r = resolved.get(index);
        if (r && r.placements.length > 0) await applyPlacements(tx, row.id, r.placements);
        if (group.designAssetIds.length > 0) await applyDesignLinks(tx, actor, order.id, row.id, group.designAssetIds);
      }
      // Phase 2: garment links, each item's own workflow, inventory requirements / paper purchases.
      const groupIds = order.groups.map((g) => g.id);
      await applyDependencies(tx, actor, order.id, input.groups, groupIds);
      await createItemWorkflows(tx, order.id);
      await applyOrderInventory(tx, actor, order.id, { groups: input.groups, groupIds, cancelled: false, submissionKey: input.idempotencyKey, orderNumber: order.number });
      if (input.attachmentIds.length > 0) await applyDesignLinks(tx, actor, order.id, null, input.attachmentIds);
      await claimDesignsForCustomer(tx, customerId, [...input.attachmentIds, ...input.groups.flatMap((g) => g.designAssetIds)]);

      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.ORDER_CREATED,
        entityType: "Order",
        entityId: order.id,
        metadata: {
          number: order.number,
          customerId,
          visibility: order.visibility,
          quantity: input.quantity,
          totalPrice: centsToDecimalString(input.totalPrice),
          pricing: input.pricing,
          // Business receipt date vs. the real entry time (this audit row's own createdAt).
          receivedDate: input.receivedDate,
          deliveryDate: input.deliveryDate,
          entryLagDays: Math.max(0, daysBetween(input.receivedDate, todayDateString())),
          ...(input.advance > 0n ? { advancePaidAt: input.advancePaidAt } : {}),
          ...(input.code ? { code: input.code } : {}),
          groups: input.groups.map((g, i) => ({
            serviceType: g.serviceType,
            specs: (resolved.get(i)?.specs ?? null) as Prisma.InputJsonValue,
            placements: resolved.get(i)?.placements.map((p) => ({ label: p.label, quantity: p.quantity })) ?? [],
            designAssetIds: g.designAssetIds,
            name: g.name,
            quantity: g.quantity,
            operations: g.operations,
            unitPrice: g.unitPrice === null ? null : centsToDecimalString(g.unitPrice),
            pressesPerUnit: g.pressesPerUnit,
            departmentId: g.departmentId,
          })),
        },
      });

      if (access) await applyOrderAccess(tx, actor, order.id, access, { source: "create" });

      if (input.advance > 0n) {
        // The treasury rule follows the day the money was actually paid, not the receipt date.
        const accountId = await accountForNewPayment(tx, input.advanceAccountId, input.advancePaidAt, "advanceAccountId");
        const payment = await tx.orderPayment.create({
          data: {
            orderId: order.id,
            amount: centsToDecimalString(input.advance),
            paidAt: dateFromString(input.advancePaidAt),
            method: input.advanceMethod,
            accountId,
            isAdvance: true,
            idempotencyKey: randomUUID(),
            recordedById: actor.id,
          },
          select: { id: true },
        });
        await recordAudit(tx, {
          userId: actor.id,
          action: AUDIT_ACTIONS.PAYMENT_RECORDED,
          entityType: "OrderPayment",
          entityId: payment.id,
          metadata: {
            orderId: order.id,
            amount: centsToDecimalString(input.advance),
            method: input.advanceMethod,
            paidAt: input.advancePaidAt,
            advance: true,
            accountId,
            departmentAllocation: await allocationSnapshot(tx, order.id, input.advance),
          },
        });
      }

      return { orderId: order.id, number: order.number, created: true };
    });
  } catch (error) {
    // Two identical submits raced: the loser returns the winner's order.
    if (isUniqueViolation(error)) {
      const winner = await findByIdempotencyKey(db, input.idempotencyKey);
      if (winner) return winner;
      if (input.code) await assertCodeFree(db, input.code);
    }
    throw error;
  }
}

/** «كود الأوردر» must be unique (the unique index is the final guard). */
async function assertCodeFree(db: DbClient, code: string | undefined, exceptOrderId?: string) {
  if (!code) return;
  const other = await db.order.findUnique({ where: { code }, select: { id: true } });
  if (other && other.id !== exceptOrderId) {
    throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { code: ["الكود ده مستخدم في أوردر تاني"] } });
  }
}

// ───────────────────────────── Update ─────────────────────────────

export function parseUpdateOrder(payload: UpdateOrderPayload): UpdateOrderInput {
  const parsed = updateOrderSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", "راجع البيانات المكتوبة", {
      fieldErrors: toFieldErrors(parsed.error),
    });
  }
  return parsed.data;
}

type GroupSnapshot = {
  id: string | null;
  name: string | null;
  quantity: number;
  material: string;
  notes: string | null;
  operations: PrintOperation[];
  sizes: string[];
  unitPrice: string | null;
  pressesPerUnit: number | null;
  departmentId: string | null;
  /** Work kind, variant and linear-meter measurement, as one comparable string. */
  work: string;
  designs: string[];
  /** Service items: service, specification ids/values, placements, design files (comparable). */
  service: string;
};

function snapshotGroups(
  groups: {
    id?: string | null;
    name?: string | null;
    quantity: number;
    material: string;
    notes?: string | null;
    operations: PrintOperation[];
    sizes?: { label: string; quantity: number }[];
    unitPrice?: Cents | null;
    pressesPerUnit?: number | null;
    departmentId?: string | null;
    workKind?: string | null;
    variant?: string | null;
    variantText?: string | null;
    threadColor?: string | null;
    saleUnit?: string | null;
    pricingBasis?: string | null;
    linear?: LinearStored | null;
    measuredQuantity?: string | null;
    designs?: { id?: string | null; name: string | null; operation: PrintOperation; placements: string[]; customPlacements: string[]; quantity: number; pressesPerUnit: number | null; notes: string | null }[];
    service?: string;
  }[],
): GroupSnapshot[] {
  return groups.map((g) => ({
    id: g.id ?? null,
    name: g.name ?? null,
    quantity: g.quantity,
    material: g.material,
    notes: g.notes ?? null,
    operations: [...g.operations].sort(),
    sizes: (g.sizes ?? []).map((x) => `${x.label}:${x.quantity}`),
    unitPrice: g.unitPrice === undefined || g.unitPrice === null ? null : centsToDecimalString(g.unitPrice),
    pressesPerUnit: g.pressesPerUnit ?? null,
    departmentId: g.departmentId ?? null,
    work: [g.workKind ?? "", g.variant ?? "", g.variantText ?? "", g.threadColor ?? "", g.saleUnit ?? "", g.pricingBasis ?? "UNIT", g.linear ? `${g.linear.fileWidthMm}x${g.linear.fileLengthMm}/${g.linear.copiesPerRow}@${g.linear.rollWidthMm}=${g.linear.billableLengthMm}` : "", g.measuredQuantity ?? ""].join("|"),
    designs: (g.designs ?? []).map((d) =>
      [d.id ?? "new", d.name ?? "", d.operation, [...d.placements].sort().join("+"), d.customPlacements.join("+"), d.quantity, d.pressesPerUnit ?? "", d.notes ?? ""].join("|"),
    ),
    service: g.service ?? "",
  }));
}

type LinearStored = { fileWidthMm: number | null; fileLengthMm: number; copiesPerRow: number | null; rollWidthMm: number | null; billableLengthMm: number };

/**
 * Legacy linear-meter items (saved with roll width / file width / copies per
 * row) are never re-priced by the new meters × copies rule on their own: while
 * an edit keeps the same work kind, file length and copies, the stored billed
 * length — and so the agreed line total — is kept exactly. Changing the length
 * or the copies re-measures the line under the current rule (shown in the form).
 */
function preserveLegacyLinear(
  input: { pricing: string; totalPrice: Cents; groups: { id?: string; workKind: string | null; quantity: number; unitPrice: Cents | null; linear: LinearStored | null }[] },
  stored: { id: string; workKind: string | null; quantity: number; pricingBasis: string; fileWidthMm: number | null; fileLengthMm: number | null; copiesPerRow: number | null; rollWidthMm: number | null; billableLengthMm: number | null }[],
) {
  const byId = new Map(stored.map((g) => [g.id, g]));
  for (const g of input.groups) {
    const old = g.id ? byId.get(g.id) : undefined;
    if (!old || !g.linear || old.pricingBasis !== "LINEAR_METER" || !isLegacyLinear(old)) continue;
    if (old.fileLengthMm == null || old.billableLengthMm == null) continue;
    if (old.workKind !== g.workKind || old.fileLengthMm !== g.linear.fileLengthMm || old.quantity !== g.quantity) continue;
    if (input.pricing === "items" && g.unitPrice !== null) {
      input.totalPrice += linearLineCents(old.billableLengthMm, g.unitPrice) - linearLineCents(g.linear.billableLengthMm, g.unitPrice);
    }
    g.linear = { fileWidthMm: old.fileWidthMm, fileLengthMm: old.fileLengthMm, copiesPerRow: old.copiesPerRow, rollWidthMm: old.rollWidthMm, billableLengthMm: old.billableLengthMm };
  }
}

/** Order units that a worker-log unit can be compared with (same physical thing). */
const COMPARABLE_UNITS: Partial<Record<QuantityUnit, WorkUnit>> = { PIECE: "PIECE", METER: "METER" };

/**
 * Pieces of a group already worked on: for each kind of work, the logged
 * quantity in the order's own unit; the largest of those (cutting, sewing… each
 * handle the same pieces, so they are not added together).
 */
async function committedQuantities(tx: DbTransaction, groupIds: string[], orderUnit: QuantityUnit) {
  const unit = COMPARABLE_UNITS[orderUnit];
  const result = new Map<string, number>();
  if (!unit || groupIds.length === 0) return result;
  const rows = await tx.workerWorkLog.groupBy({
    by: ["orderGroupId", "workType"],
    where: { orderGroupId: { in: groupIds }, voidedAt: null, unit },
    _sum: { quantity: true },
  });
  for (const row of rows) {
    const id = row.orderGroupId!;
    result.set(id, Math.max(result.get(id) ?? 0, row._sum.quantity ?? 0));
  }
  return result;
}

type ExistingGroup = { id: string; position: number; quantity: number };

/**
 * Applies edited groups IN PLACE: existing ids are updated (so worker logs and
 * future production records keep pointing at them), new ones created, removed
 * ones deleted only if nothing references them.
 */
async function applyGroupChanges(
  tx: DbTransaction,
  actor: Actor,
  orderId: string,
  orderUnit: QuantityUnit,
  existing: ExistingGroup[],
  groups: UpdateOrderInput["groups"],
  resolved: Map<number, ResolvedItem>,
): Promise<string[]> {
  const byId = new Map(existing.map((g) => [g.id, g]));
  const keptIds = new Set<string>();
  groups.forEach((g, index) => {
    if (!g.id) return;
    if (!byId.has(g.id) || keptIds.has(g.id)) {
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: { [`groups.${index}`]: ["المجموعة دي مش تبع الأوردر ده. افتح صفحة التعديل من جديد."] },
      });
    }
    keptIds.add(g.id);
  });

  const removed = existing.filter((g) => !keptIds.has(g.id));
  if (removed.length > 0) {
    const ids = removed.map((g) => g.id);
    const [logs, stages, ready, deliveries] = await Promise.all([
      tx.workerWorkLog.findMany({ where: { orderGroupId: { in: ids } }, select: { orderGroupId: true }, distinct: ["orderGroupId"] }),
      tx.productionStageProgress.findMany({ where: { orderGroupId: { in: ids } }, select: { orderGroupId: true }, distinct: ["orderGroupId"] }),
      tx.productionReady.findMany({ where: { orderGroupId: { in: ids } }, select: { orderGroupId: true }, distinct: ["orderGroupId"] }),
      tx.delivery.findMany({ where: { orderGroupId: { in: ids } }, select: { orderGroupId: true }, distinct: ["orderGroupId"] }),
    ]);
    const referenced = new Set([...logs, ...stages, ...ready, ...deliveries].map((r) => r.orderGroupId));
    if (referenced.size > 0) {
      const positions = removed.filter((g) => referenced.has(g.id)).map((g) => g.position);
      throw new AppError("CONFLICT", `مجموعة ${positions.join("، ")} عليها شغل أو إنتاج أو تسليم متسجل ومينفعش تتشال.`);
    }
  }

  const committed = await committedQuantities(tx, [...keptIds], orderUnit);
  const production = new Map((await loadGroupProgress(tx, orderId)).map((g) => [g.id, g]));
  groups.forEach((g, index) => {
    const p = g.id ? production.get(g.id) : undefined;
    // Physical pieces already worked on (designs on the same pieces are not added).
    const produced = p ? p.worked : 0;
    const done = Math.max(g.id ? (committed.get(g.id) ?? 0) : 0, produced);
    if (g.quantity < done) {
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: { [`groups.${index}.quantity`]: [`الكمية مينفعش تقل عن اللي اتشغل فعلًا (${done})`] },
      });
    }
  });

  // Park kept groups on temporary positions so reordering never collides
  // with the (order_id, position) unique index.
  for (const g of existing.filter((x) => keptIds.has(x.id))) {
    await tx.orderGroup.update({ where: { id: g.id }, data: { position: g.position + 1000 } });
  }
  if (removed.length > 0) {
    await tx.orderGroup.deleteMany({ where: { id: { in: removed.map((g) => g.id) } } });
  }
  const ids: string[] = [];
  for (const [index, g] of groups.entries()) {
    const data = { position: index + 1, quantity: g.quantity, material: g.material, notes: g.notes ?? null, ...itemFields(g, resolved.get(index)) };
    if (g.id) {
      ids.push(g.id);
      await tx.orderGroup.update({ where: { id: g.id }, data });
      // Change only what changed, so steps with recorded progress keep their rows.
      const current = (await tx.orderGroupOperation.findMany({ where: { groupId: g.id }, select: { operation: true } })).map((o) => o.operation);
      const toRemove = current.filter((op) => !g.operations.includes(op));
      const toAdd = g.operations.filter((op) => !current.includes(op));
      if (toRemove.length > 0) {
        const used = await tx.productionStageProgress.findMany({
          where: { orderGroupId: g.id, operation: { in: toRemove } },
          select: { operation: true },
          distinct: ["operation"],
        });
        if (used.length > 0) {
          throw new AppError("VALIDATION_ERROR", undefined, {
            fieldErrors: {
              [`groups.${index}.operations`]: [`مينفعش تشيل ${used.map((u) => OPERATION_LABELS[u.operation]).join(" و")} — اتسجل فيها إنتاج.`],
            },
          });
        }
        await tx.orderGroupOperation.deleteMany({ where: { groupId: g.id, operation: { in: toRemove } } });
      }
      if (toAdd.length > 0) {
        await tx.orderGroupOperation.createMany({ data: toAdd.map((operation) => ({ groupId: g.id!, operation })) });
      }
      await applySizeChanges(tx, g.id, index, g.sizes);
      await applyDesignChanges(tx, g.id, index, g.designs);
      if (resolved.has(index)) {
        await applyPlacements(tx, g.id, resolved.get(index)!.placements);
        await applyDesignLinks(tx, actor, orderId, g.id, g.designAssetIds);
      }
    } else {
      const created = await tx.orderGroup.create({
        data: {
          ...data,
          orderId,
          operations: { create: g.operations.map((operation) => ({ operation })) },
          sizes: { create: g.sizes.map((size, i) => ({ label: size.label, quantity: size.quantity, position: i + 1 })) },
          designs: { create: g.designs.map((design, i) => designData(design, i)) },
        },
        select: { id: true },
      });
      ids.push(created.id);
      const r = resolved.get(index);
      if (r && r.placements.length > 0) await applyPlacements(tx, created.id, r.placements);
      if (g.designAssetIds.length > 0) await applyDesignLinks(tx, actor, orderId, created.id, g.designAssetIds);
    }
  }
  return ids;
}

/**
 * Edits an order. Rules:
 *  - changing the agreed price needs `orders:edit-price` (owner) and cannot go
 *    below what was already paid;
 *  - cancelling / re-opening needs `orders:cancel` (owner); an order with valid
 *    payments cannot be cancelled (void the payments first, so money is traced);
 *  - "completed" is not settable until delivery tracking exists.
 * Every change is audited with before/after values.
 */
export async function updateOrder(db: PrismaClient, actor: Actor, payload: UpdateOrderPayload, accessPayload?: unknown) {
  assertPermission(actor, "orders:edit");
  if (accessPayload !== undefined && accessPayload !== null) assertPermission(actor, "orders:manage-access");
  // Phase 3: an invoice reduced (or cancelled) below what was collected needs an explicit decision for the excess.
  const resolution = parseExcessResolution((payload as { excessResolution?: unknown })?.excessResolution);
  if (resolution) assertPermission(actor, "payments:refund");
  const input = parseUpdateOrder(payload);
  await requireOrderAccess(db, actor, input.orderId, "orders:edit");
  const access = accessPayload === undefined || accessPayload === null ? null : parseOrderAccess(accessPayload);

  return db.$transaction(async (tx) => {
    if (!(await lockOrder(tx, input.orderId))) throw new AppError("NOT_FOUND", "الأوردر مش موجود");

    const before = await tx.order.findUniqueOrThrow({
      where: { id: input.orderId },
      select: {
        id: true,
        number: true,
        customerId: true,
        title: true,
        productType: true,
        material: true,
        quantity: true,
        unit: true,
        totalPrice: true,
        pricing: true,
        receivedDate: true,
        deliveryDate: true,
        notes: true,
        status: true,
        updatedAt: true,
        code: true,
        invoiceVersion: true,
        costStatus: true,
        designLinks: { where: { orderGroupId: null }, orderBy: { position: "asc" }, select: { designAssetId: true } },
        groups: {
          orderBy: { position: "asc" },
          select: {
            id: true,
            position: true,
            quantity: true,
            serviceType: true,
            specs: true,
            placements: { orderBy: { position: "asc" }, select: { optionId: true, quantity: true, notes: true } },
            designLinks: { orderBy: { position: "asc" }, select: { designAssetId: true } },
            material: true,
            notes: true,
            name: true,
            unitPrice: true,
            pressesPerUnit: true,
            departmentId: true,
            workKind: true,
            variant: true,
            variantText: true,
            threadColor: true,
            saleUnit: true,
            pricingBasis: true,
            fileWidthMm: true,
            fileLengthMm: true,
            copiesPerRow: true,
            rollWidthMm: true,
            billableLengthMm: true,
            measuredQuantity: true,
            designs: {
              orderBy: { position: "asc" },
              select: { id: true, name: true, operation: true, placements: true, customPlacements: true, quantity: true, pressesPerUnit: true, notes: true },
            },
            operations: { select: { operation: true } },
            sizes: { orderBy: { position: "asc" }, select: { id: true, label: true, quantity: true } },
          },
        },
      },
    });

    // Someone saved this order after the edit screen was opened: don't overwrite their changes.
    if (input.expectedUpdatedAt && new Date(input.expectedUpdatedAt).getTime() !== before.updatedAt.getTime()) {
      throw new AppError("CONFLICT", "الأوردر اتعدّل من حد تاني بعد ما فتحت الصفحة. افتح صفحة التعديل من جديد عشان تشوف آخر نسخة.");
    }

    if (before.status === "COMPLETED") {
      throw new AppError("CONFLICT", "الأوردر ده مكتمل ومينفعش يتعدل");
    }

    // Items saved under the old cm / roll-width rule keep their stored billed length.
    preserveLegacyLinear(input, before.groups);

    // A changed receipt date can't move into the future (an unchanged one is left as it was).
    if (input.receivedDate !== dateToString(before.receivedDate) && input.receivedDate > todayDateString()) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { receivedDate: [RECEIVED_DATE_FUTURE_MESSAGE] } });
    }

    // Pricing mode: an itemized order never goes back to a single total; an
    // order-total (older) order is converted only by the owner, and if the
    // item prices change its agreed total that must be confirmed explicitly.
    const converting = before.pricing === "ORDER_TOTAL" && input.pricing === "items";
    if (before.pricing === "PER_ITEM" && input.pricing !== "items") {
      throw new AppError("CONFLICT", "الأوردر ده متسعر بالبند — عدّل أسعار البنود.");
    }
    const canEditInvoice = hasPermission(actor, "orders:edit-price") || hasPermission(actor, "invoices:edit");
    if (converting && !canEditInvoice) {
      throw new AppError("FORBIDDEN", "تحويل الأوردر لتسعير بالبند للمدير بس");
    }

    const paid = await sumValidPayments(tx, input.orderId);
    const oldPrice = toCents(before.totalPrice);
    const priceChanged = oldPrice !== input.totalPrice;
    if (converting && priceChanged && !input.confirmPriceChange) {
      throw new AppError("VALIDATION_ERROR", undefined, {
        fieldErrors: {
          confirmPriceChange: [`مجموع أسعار البنود ${formatMoney(input.totalPrice)} مختلف عن السعر المتفق عليه ${formatMoney(oldPrice)}. أكّد تعديل السعر.`],
        },
      });
    }
    if (priceChanged) {
      if (!canEditInvoice) {
        throw new AppError("FORBIDDEN", "تعديل سعر الأوردر محتاج صلاحية «تعديل الفاتورة»");
      }
      if (input.totalPrice < paid && !resolution) {
        throw new AppError("VALIDATION_ERROR", undefined, {
          fieldErrors: { totalPrice: [`السعر مينفعش يقل عن المدفوع (${formatMoney(paid)}) — إلا بقرار صريح للفرق: يرجع للعميل أو يتسجل رصيد دائن (صلاحية «يرجّع فلوس لعميل»)`] },
        });
      }
      // The order's revenue changes: refused if it was recognised in a closed month.
      await assertOrderPeriodOpen(tx, input.orderId);
    }

    // Production already recorded on this order?
    const progress = await loadGroupProgress(tx, input.orderId);
    const hasProduction =
      progress.some((g) => g.ready > 0 || g.delivered > 0 || Object.values(g.stage).some((v) => (v ?? 0) > 0)) ||
      (await tx.productionStageProgress.count({ where: { orderId: input.orderId } })) > 0;
    if (hasProduction && input.unit !== before.unit) {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { unit: ["مينفعش تغيّر الوحدة بعد ما الإنتاج بدأ"] } });
    }
    if (hasProduction && input.status === "NEW" && before.status !== "NEW") {
      throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { status: ["الأوردر بدأ إنتاجه — مينفعش يرجع «جديد»"] } });
    }
    if (input.status === "CANCELLED" && before.status !== "CANCELLED" && progress.some((g) => g.ready > 0 || g.delivered > 0 || Object.values(g.stage).some((v) => (v ?? 0) > 0))) {
      throw new AppError("CONFLICT", "الأوردر عليه إنتاج أو تسليم متسجل. المدير يلغي السجلات دي الأول (بسبب) قبل إلغاء الأوردر.");
    }

    const statusChanged = before.status !== input.status;
    if (statusChanged && (input.status === "CANCELLED" || before.status === "CANCELLED")) {
      if (!hasPermission(actor, "orders:cancel")) {
        throw new AppError("FORBIDDEN", "إلغاء الأوردر أو إرجاعه للمدير بس");
      }
      if (input.status === "CANCELLED" && paid > 0n && !resolution) {
        throw new AppError("CONFLICT", "الأوردر عليه مدفوعات. ألغِ الدفعات الأول (لو كانت غلط)، أو اختار يرجع المبلغ للعميل / يتسجل رصيد دائن.");
      }
    }

    const customerId = await resolveCustomerId(tx, actor, input.customer);
    const previous = new Map<string, PreviousItem>(
      before.groups.map((g) => [
        g.id,
        {
          optionIds: new Set([...specOptionIds(g.specs), ...g.placements.map((p) => p.optionId)]),
          designIds: new Set(g.designLinks.map((l) => l.designAssetId)),
          productId: (g.specs as { product?: { id?: string }; material?: { id?: string } } | null)?.product?.id ?? (g.specs as { material?: { id?: string } } | null)?.material?.id ?? null,
          departmentId: g.departmentId,
        },
      ]),
    );
    const resolved = await resolveServiceItems(tx, input.groups, previous);
    const linkedBefore = new Set([...before.designLinks.map((l) => l.designAssetId), ...before.groups.flatMap((g) => g.designLinks.map((l) => l.designAssetId))]);
    await checkDesignAssets(tx, input.groups, input.attachmentIds, linkedBefore);
    await assertCodeFree(tx, input.code, input.orderId);
    await resolveItemDepartments(tx, input.productType, input.groups, new Map(before.groups.map((g) => [g.id, g.departmentId])));

    const beforeGroups = snapshotGroups(
      before.groups.map((g) => ({
        ...g,
        operations: g.operations.map((o) => o.operation),
        unitPrice: g.unitPrice === null ? null : toCents(g.unitPrice),
        linear:
          g.pricingBasis === "LINEAR_METER"
            ? { fileWidthMm: g.fileWidthMm, fileLengthMm: g.fileLengthMm!, copiesPerRow: g.copiesPerRow, rollWidthMm: g.rollWidthMm, billableLengthMm: g.billableLengthMm! }
            : null,
        measuredQuantity: g.measuredQuantity === null ? null : formatQuantity(parseQuantity(g.measuredQuantity.toString())!),
        service: g.specs ? serviceKey({ serviceType: g.serviceType, specs: g.specs, placements: g.placements, designAssetIds: g.designLinks.map((l) => l.designAssetId) }) : "",
      })),
    );
    const afterGroups = snapshotGroups(
      input.groups.map((g, i) => {
        const r = resolved.get(i);
        return { ...g, service: r ? serviceKey({ serviceType: r.specs.service, specs: r.specs, placements: r.placements, designAssetIds: g.designAssetIds }) : "" };
      }),
    );
    const groupsChanged = JSON.stringify(beforeGroups) !== JSON.stringify(afterGroups);

    const scalarBefore = {
      customerId: before.customerId,
      title: before.title,
      productType: before.productType,
      material: before.material,
      quantity: before.quantity,
      unit: before.unit,
      receivedDate: dateToString(before.receivedDate),
      deliveryDate: dateToString(before.deliveryDate),
      notes: before.notes,
      code: before.code,
      attachments: before.designLinks.map((l) => l.designAssetId).join(","),
    };
    const scalarAfter = {
      customerId,
      title: input.title,
      productType: input.productType,
      material: input.material,
      quantity: input.quantity,
      unit: input.unit,
      receivedDate: input.receivedDate,
      deliveryDate: input.deliveryDate,
      notes: input.notes ?? null,
      code: input.code ?? null,
      attachments: input.attachmentIds.join(","),
    };
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(scalarAfter) as (keyof typeof scalarAfter)[]) {
      if (scalarBefore[key] !== scalarAfter[key]) changes[key] = { from: scalarBefore[key], to: scalarAfter[key] };
    }
    if (groupsChanged) changes.groups = { from: beforeGroups, to: afterGroups };

    // Closed costs are an accounting lock: a normal edit can't reopen them.
    // Only the owner (who may reopen costs) can, after confirming it explicitly.
    if (before.costStatus === "CLOSED" && (groupsChanged || priceChanged)) {
      if (!isOwner(actor)) {
        throw new AppError("CONFLICT", "تكاليف الأوردر ده مقفولة — تعديل البنود أو الأسعار محتاج المدير يفتح التكاليف للمراجعة.");
      }
      if (!input.acknowledgeClosedCosts) {
        throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { acknowledgeClosedCosts: ["تكاليف الأوردر مقفولة — أكّد إن التعديل هيفتحها للمراجعة"] } });
      }
    }

    const groupIds = groupsChanged ? await applyGroupChanges(tx, actor, input.orderId, input.unit, before.groups, input.groups, resolved) : before.groups.map((g) => g.id);
    if (changes.attachments) await applyDesignLinks(tx, actor, input.orderId, null, input.attachmentIds);
    await claimDesignsForCustomer(tx, customerId, [...input.attachmentIds, ...input.groups.flatMap((g) => g.designAssetIds)]);
    await tx.order.update({
      where: { id: input.orderId },
      data: {
        customerId,
        title: input.title,
        productType: input.productType,
        material: input.material,
        quantity: input.quantity,
        unit: input.unit,
        totalPrice: centsToDecimalString(input.totalPrice),
        pricing: input.pricing === "items" ? "PER_ITEM" : "ORDER_TOTAL",
        receivedDate: dateFromString(input.receivedDate),
        deliveryDate: dateFromString(input.deliveryDate),
        notes: input.notes ?? null,
        status: input.status,
        code: input.code ?? null,
        ...(groupsChanged || priceChanged ? { invoiceVersion: { increment: 1 } } : {}),
      },
    });
    if (converting) {
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.ORDER_PRICING_CONVERTED,
        entityType: "Order",
        entityId: input.orderId,
        metadata: {
          number: before.number,
          totalBefore: centsToDecimalString(oldPrice),
          totalAfter: centsToDecimalString(input.totalPrice),
          priceChangeConfirmed: priceChanged,
          items: afterGroups.map((g) => ({ name: g.name, quantity: g.quantity, unitPrice: g.unitPrice })),
        },
      });
    }

    if (Object.keys(changes).length > 0) {
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.ORDER_UPDATED,
        entityType: "Order",
        entityId: input.orderId,
        metadata: { number: before.number, receivedDate: input.receivedDate, changes } as Prisma.InputJsonValue,
      });
    }
    if (priceChanged) {
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.ORDER_PRICE_CHANGED,
        entityType: "Order",
        entityId: input.orderId,
        metadata: {
          number: before.number,
          from: centsToDecimalString(oldPrice),
          to: centsToDecimalString(input.totalPrice),
          paidAtChange: centsToDecimalString(paid),
          ...(converting ? { reason: "conversion to item pricing" } : {}),
        },
      });
    }
    if (statusChanged) {
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.ORDER_STATUS_CHANGED,
        entityType: "Order",
        entityId: input.orderId,
        metadata: { number: before.number, from: before.status, to: input.status },
      });
    }

    const accessChanged = access ? (await applyOrderAccess(tx, actor, input.orderId, access, { source: "edit" })).changed : false;

    // «تعديل الفاتورة»: the full before/after of items and totals, who and when.
    if (groupsChanged || priceChanged) {
      const version = before.invoiceVersion + 1;
      await tx.orderRevision.create({
        data: {
          orderId: input.orderId,
          version,
          before: { total: centsToDecimalString(oldPrice), groups: beforeGroups } as unknown as Prisma.InputJsonValue,
          after: { total: centsToDecimalString(input.totalPrice), groups: afterGroups } as unknown as Prisma.InputJsonValue,
          totalBefore: centsToDecimalString(oldPrice),
          totalAfter: centsToDecimalString(input.totalPrice),
          paidAtChange: centsToDecimalString(paid),
          reason: input.editReason ?? null,
          changedById: actor.id,
        },
      });
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.INVOICE_EDITED,
        entityType: "Order",
        entityId: input.orderId,
        metadata: { number: before.number, version, totalBefore: centsToDecimalString(oldPrice), totalAfter: centsToDecimalString(input.totalPrice), paidAtChange: centsToDecimalString(paid), reason: input.editReason ?? null },
      });
    }

    // Closed costs no longer match a changed order (items, quantities, prices, cancellation).
    if (groupsChanged || priceChanged || (statusChanged && input.status === "CANCELLED")) {
      await markCostsNeedReview(tx, actor, input.orderId, groupsChanged ? "items" : priceChanged ? "price" : "cancelled");
    }

    // Phase 2: garment links, workflows of new items, inventory requirements (released when cancelled).
    await applyDependencies(tx, actor, input.orderId, input.groups, groupIds);
    await createItemWorkflows(tx, input.orderId);
    await applyOrderInventory(tx, actor, input.orderId, { groups: input.groups, groupIds, cancelled: input.status === "CANCELLED", submissionKey: `${input.orderId}:${before.updatedAt.toISOString()}`, orderNumber: before.number });

    // Phase 3: the excess collected above the new invoice (or all of it, when cancelled) is
    // resolved in the SAME transaction — refunded or kept as customer credit — never left implicit.
    const newDue = input.status === "CANCELLED" ? 0n : input.totalPrice;
    if (paid > newDue) {
      if (!resolution) throw new AppError("VALIDATION_ERROR", `المدفوع (${formatMoney(paid)}) أكبر من الفاتورة الجديدة — لازم قرار للفرق`);
      await insertCreditEntry(tx, actor, {
        customerId: customerId,
        action: resolution.kind === "REFUND" ? "REFUND" : "TO_CREDIT",
        orderId: input.orderId,
        amount: paid - newDue,
        date: resolution.date,
        method: resolution.method,
        accountId: resolution.accountId,
        reference: resolution.reference,
        reason: resolution.reason,
        idempotencyKey: randomUUID(),
      });
      await recordAudit(tx, {
        userId: actor.id, action: AUDIT_ACTIONS.INVOICE_REDUCED, entityType: "Order", entityId: input.orderId,
        metadata: { number: before.number, totalBefore: centsToDecimalString(oldPrice), totalAfter: centsToDecimalString(newDue), collected: centsToDecimalString(paid), excess: centsToDecimalString(paid - newDue), resolution: resolution.kind, accountId: resolution.accountId ?? null, reason: resolution.reason },
      });
    }

    // Quantities may have changed: completion follows the real delivery records.
    await refreshOrderStatus(tx, actor, input.orderId);
    return { orderId: input.orderId, changed: Object.keys(changes).length > 0 || priceChanged || statusChanged || accessChanged };
  });
}

/** «الفرق المدفوع زيادة»: how the excess of a reduced / cancelled invoice is settled. */
function parseExcessResolution(raw: unknown) {
  if (raw === undefined || raw === null || raw === "") return null;
  const r = z
    .object({
      kind: z.enum(["REFUND", "CREDIT"], { error: "اختار: يرجع للعميل ولا رصيد دائن" }),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(todayDateString()),
      method: z.enum(PAYMENT_METHODS as [string, ...string[]]).optional().transform((m) => m as PaymentMethod | undefined),
      accountId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
      reference: z.string().trim().max(80).optional().transform((v) => v || undefined),
      reason: z.string().trim().min(3, "اكتب سبب تخفيض الفاتورة").max(500),
    })
    .safeParse(raw);
  if (!r.success) {
    const fe: Record<string, string[]> = {};
    for (const i of r.error.issues) (fe[`excessResolution.${i.path.join(".")}`] ??= []).push(i.message);
    throw new AppError("VALIDATION_ERROR", "راجع قرار الفرق", { fieldErrors: fe });
  }
  return r.data;
}

// ───────────────────────────── Read ─────────────────────────────

/**
 * "archived": owner review of removed orders; every other filter hides them.
 * Operational views (they may overlap — operational, delivery and cost states
 * are independent):
 *   ready     — open, with finished pieces the customer hasn't received;
 *   produced  — open, every item finished (ready ≥ quantity), not all delivered;
 *   costs     — costs not closed yet (pending / in progress / needs review), not cancelled.
 * "overdue" is the operational delay (delivery date passed, still open) —
 * never customer payments (those are /orders/overdue-payments).
 */
export type OrderStatusFilter = "all" | "open" | "overdue" | "archived" | "ready" | "produced" | "costs" | OrderStatus;
/**
 * newest/oldest: by the business receipt date (backdated orders land where
 * they belong). recorded: by the real entry time. Ties are broken by entry
 * time, then number, so paging is deterministic.
 */
export type OrderSort = "newest" | "oldest" | "delivery" | "recorded";
export const ORDERS_PAGE_SIZE = 20;

/** `searchPhones`: only viewers allowed to see customer phones may match on them. */
function orderListWhere(query: string, status: OrderStatusFilter, searchPhones = false): Prisma.OrderWhereInput {
  const and: Prisma.OrderWhereInput[] = [];
  const today = dateFromString(todayDateString());

  and.push(status === "archived" ? { archivedAt: { not: null } } : { archivedAt: null });
  if (status === "archived" || status === "all") {
    // no status condition
  } else if (status === "open") and.push({ status: { in: [...OPEN_ORDER_STATUSES] } });
  else if (status === "overdue") and.push({ status: { in: [...OPEN_ORDER_STATUSES] }, deliveryDate: { lt: today } });
  else if (status === "ready" || status === "produced") and.push({ status: { in: [...OPEN_ORDER_STATUSES] } });
  else if (status === "costs") and.push({ status: { not: "CANCELLED" }, costStatus: { in: ["PENDING", "IN_PROGRESS", "NEEDS_REVIEW"] } });
  else and.push({ status });

  const q = normalizeDigits(query).trim();
  if (q) {
    const numberMatch = /^#?0*(\d{1,9})$/.exec(q);
    const digits = q.replace(/\D/g, "");
    and.push({
      OR: [
        ...(numberMatch ? [{ number: Number(numberMatch[1]) }] : []),
        { title: { contains: q, mode: "insensitive" } },
        { productType: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } },
        ...(searchPhones && digits.length >= 3 ? [{ customer: { phone: { contains: digits } } }] : []),
      ],
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

const SORTS: Record<OrderSort, Prisma.OrderOrderByWithRelationInput[]> = {
  newest: [{ receivedDate: "desc" }, { createdAt: "desc" }, { number: "desc" }],
  oldest: [{ receivedDate: "asc" }, { createdAt: "asc" }, { number: "asc" }],
  delivery: [{ deliveryDate: "asc" }, { number: "asc" }],
  recorded: [{ createdAt: "desc" }, { number: "desc" }],
};

/** Open orders (visible to the actor) by production state — computed from valid records only. */
async function productionViewIds(db: DbClient, actor: Actor, view: "ready" | "produced"): Promise<string[]> {
  const scope = orderScopeSql(actor, "o");
  const rows =
    view === "ready"
      ? await db.$queryRaw<{ id: string }[]>`
          SELECT o.id FROM orders o
          WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL AND ${scope}
            AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_id = o.id AND r.voided_at IS NULL), 0)
              > COALESCE((SELECT SUM(quantity) FROM deliveries d WHERE d.order_id = o.id AND d.voided_at IS NULL), 0)`
      : await db.$queryRaw<{ id: string }[]>`
          SELECT o.id FROM orders o
          WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL AND ${scope}
            AND EXISTS (SELECT 1 FROM order_groups g WHERE g.order_id = o.id)
            AND NOT EXISTS (
              SELECT 1 FROM order_groups g
              WHERE g.order_id = o.id
                AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_group_id = g.id AND r.voided_at IS NULL), 0) < g.quantity)`;
  return rows.map((r) => r.id);
}

/**
 * Department filter: orders with at least one item of the department — the
 * SAME order once (never one row per department), with its consolidated
 * invoice. A department kind (EMBROIDERY…) or a department id.
 */
function departmentFilter(department: string | undefined): Prisma.OrderWhereInput {
  if (!department) return {};
  if (isDepartmentKind(department)) return { groups: { some: { department: { kind: department } } } };
  if (/^[0-9a-f-]{36}$/i.test(department)) return { groups: { some: { departmentId: department } } };
  return {};
}

export async function listOrders(
  db: DbClient,
  actor: Actor,
  options: { query?: string; status?: OrderStatusFilter; sort?: OrderSort; page?: number; department?: string },
): Promise<{ items: OrderSummary[]; total: number; page: number; pageCount: number }> {
  // Removed orders are listed for the owner only.
  if (options.status === "archived") assertPermission(actor, "orders:archive");
  assertPermission(actor, "orders:view");
  const view = options.status === "ready" || options.status === "produced" ? await productionViewIds(db, actor, options.status) : null;
  const where: Prisma.OrderWhereInput = {
    AND: [
      orderListWhere(options.query ?? "", options.status ?? "all", hasPermission(actor, "customers:view-contact")),
      orderScope(actor, { includeArchived: options.status === "archived" }),
      departmentFilter(options.department),
      ...(view ? [{ id: { in: view } }] : []),
    ],
  };
  const total = await db.order.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / ORDERS_PAGE_SIZE));
  const page = Math.min(Math.max(1, options.page ?? 1), pageCount);

  const rows = await db.order.findMany({
    where,
    orderBy: SORTS[options.sort ?? "newest"],
    skip: (page - 1) * ORDERS_PAGE_SIZE,
    take: ORDERS_PAGE_SIZE,
    select: { ...ORDER_SUMMARY_SELECT, customer: { select: { id: true, name: true } } },
  });
  const prices = canSeeOrderPrices(actor);
  const [paidMap, production] = await Promise.all([
    prices ? paidByOrderIds(db, rows.map((r) => r.id)) : new Map<string, Cents>(),
    productionTotalsByOrder(db, rows.map((r) => r.id)),
  ]);
  return {
    items: rows.map((row) => ({ ...toOrderSummary(row, prices ? (paidMap.get(row.id) ?? 0n) : null), production: production.get(row.id) })),
    total,
    page,
    pageCount,
  };
}

export type OrderPaymentView = {
  id: string;
  amount: string;
  paidAt: string;
  method: PaymentMethod;
  notes: string | null;
  isAdvance: boolean;
  recordedByName: string;
  createdAt: Date;
  voided: null | { at: Date; byName: string; reason: string };
};

export type ItemWork = {
  workKind: string | null;
  variant: string | null;
  variantText: string | null;
  threadColor: string | null;
  saleUnit: string | null;
  pricingBasis: "UNIT" | "LINEAR_METER" | "MEASURED";
  fileWidthMm: number | null;
  fileLengthMm: number | null;
  copiesPerRow: number | null;
  rollWidthMm: number | null;
  billableLengthMm: number | null;
  /** MEASURED items: the sold decimal quantity (e.g. "2.75"). */
  measuredQuantity: string | null;
};

export type OrderDesignView = {
  id: string;
  position: number;
  name: string | null;
  label: string;
  operation: PrintOperation;
  placements: string[];
  customPlacements: string[];
  /** Pieces of the item that get this design (work, not extra pieces). */
  quantity: number;
  pressesPerUnit: number | null;
  /** quantity × pressesPerUnit; null when presses weren't planned. */
  plannedPresses: number | null;
  notes: string | null;
};

export type OrderItemService = {
  type: string;
  label: string;
  specs: ItemSpecs;
  lines: { label: string; value: string }[];
  placements: { id: string; optionId: string; label: string; quantity: number | null; notes: string | null }[];
  designs: { id: string; title: string; mimeType: string; url: string }[];
  /** Unit code (SALE_UNITS). */
  unit: string | null;
  /** Decoration item: id of the manufacturing item whose garments it works on. */
  appliesTo: string | null;
};

export type OrderDetails = OrderSummary & {
  customerPhone: string | null;
  notes: string | null;
  createdByName: string;
  /** "ORDER_TOTAL" (one agreed price, older orders) or "PER_ITEM". */
  pricing: OrderPricing;
  archived: null | { at: Date; byName: string; reason: string };
  groups: {
    id: string;
    position: number;
    name: string | null;
    /** «اسم البند» or «البند N». */
    label: string;
    quantity: number;
    material: string;
    notes: string | null;
    operations: PrintOperation[];
    description: string;
    sizes: { id: string; label: string; quantity: number }[];
    /** Per-item pricing only (decimal strings). Absent without "orders:view-prices". */
    unitPrice?: string | null;
    lineTotal?: string | null;
    /** The item's department («القسم»); null only for items created before departments existed with none left. */
    department: { id: string; name: string } | null;
    /** Work kind, material/method and linear-meter measurement (all null for garment items). */
    work: ItemWork;
    designs: OrderDesignView[];
    pressesPerUnit: number | null;
    /** Planned presses for the item (Σ designs, or quantity × item presses); null if not planned. */
    plannedPresses: number | null;
    /** Presses recorded in worker output (unit «كبسة») for this item. */
    recordedPresses: number;
    /** Multi-department item: service, specification snapshot, placements and design files. */
    service: OrderItemService | null;
  }[];
  /** Σ planned presses of the items that have a plan. */
  plannedPresses: number | null;
  recordedPresses: number;
  /** True when the order has a size breakdown. */
  sizesEnabled: boolean;
  /** ISO timestamp — sent back by the edit form for stale-edit protection. */
  updatedAt: string;
  /** Null without "payments:view" — the rows are not even loaded. */
  payments: OrderPaymentView[] | null;
  /** «كود الأوردر». */
  code: string | null;
  /** Order-level attachments (design archive). */
  attachments: { id: string; title: string; mimeType: string; url: string }[];
  /** «تعديل الفاتورة» history (only with order prices). */
  revisions: { version: number; at: Date; byName: string; totalBefore: string; totalAfter: string; paidAtChange: string; reason: string | null }[] | null;
  /** True when every item is a multi-department service item (edited with the new form). */
  multiDepartment: boolean;
};

export async function getOrderDetails(db: DbClient, actor: Actor, orderId: string): Promise<OrderDetails | null> {
  assertPermission(actor, "orders:view");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) return null;
  const prices = canSeeOrderPrices(actor);
  const showPayments = hasPermission(actor, "payments:view");
  const showPhone = hasPermission(actor, "customers:view-contact");
  // Hidden orders look exactly like missing ones.
  const order = await db.order.findFirst({
    where: { AND: [{ id: orderId }, orderScope(actor, { includeArchived: true })] },
    select: {
      ...ORDER_SUMMARY_SELECT,
      notes: true,
      updatedAt: true,
      customer: { select: { id: true, name: true, phone: showPhone } },
      createdBy: { select: { name: true } },
      pricing: true,
      archivedAt: true,
      archiveReason: true,
      archivedBy: { select: { name: true } },
      code: true,
      designLinks: { where: { orderGroupId: null }, orderBy: { position: "asc" }, select: { designAsset: { select: { id: true, title: true, mimeType: true } } } },
      revisions: prices
        ? { orderBy: { version: "desc" }, take: 30, select: { version: true, createdAt: true, totalBefore: true, totalAfter: true, paidAtChange: true, reason: true, changedBy: { select: { name: true } } } }
        : { where: { id: { in: [] } }, select: { version: true } },
      groups: {
        orderBy: { position: "asc" },
        select: {
            id: true,
            serviceType: true,
            specs: true,
            placements: { orderBy: { position: "asc" }, select: { id: true, optionId: true, label: true, quantity: true, notes: true } },
            designLinks: { orderBy: { position: "asc" }, select: { designAsset: { select: { id: true, title: true, mimeType: true } } } },
            dependsOn: { select: { source: { select: { id: true } } } },
            position: true,
            quantity: true,
            material: true,
            notes: true,
            name: true,
            unitPrice: prices,
            pressesPerUnit: true,
            workKind: true, variant: true, variantText: true, threadColor: true, saleUnit: true, pricingBasis: true, fileWidthMm: true, fileLengthMm: true, copiesPerRow: true, rollWidthMm: true, billableLengthMm: true, measuredQuantity: true,
            department: { select: { id: true, name: true } },
            designs: {
              orderBy: { position: "asc" },
              select: { id: true, position: true, name: true, operation: true, placements: true, customPlacements: true, quantity: true, pressesPerUnit: true, notes: true },
            },
            operations: { select: { operation: true } },
            sizes: { orderBy: { position: "asc" }, select: { id: true, label: true, quantity: true } },
          },
      },
      payments: {
        where: showPayments ? undefined : { id: { in: [] } },
        orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          amount: true,
          paidAt: true,
          method: true,
          notes: true,
          isAdvance: true,
          createdAt: true,
          voidedAt: true,
          voidReason: true,
          recordedBy: { select: { name: true } },
          voidedBy: { select: { name: true } },
        },
      },
    },
  });
  if (!order) return null;

  // Paid is computed from every valid payment, even when the history itself is hidden.
  const paid = prices ? await sumValidPayments(db, order.id) : null;

  // Actual presses come only from worker output recorded in presses for this item.
  const pressRows = await db.workerWorkLog.groupBy({
    by: ["orderGroupId"],
    where: { orderId: order.id, unit: "PRESS", voidedAt: null, orderGroupId: { not: null } },
    _sum: { quantity: true },
  });
  const recordedByGroup = new Map(pressRows.map((r) => [r.orderGroupId!, r._sum.quantity ?? 0]));

  const groups = order.groups.map((g) => {
    const operations = g.operations.map((o) => o.operation);
    const designs: OrderDesignView[] = g.designs.map((d) => ({
      ...d,
      label: designLabel(d.position, d.name),
      plannedPresses: d.pressesPerUnit === null ? null : d.quantity * d.pressesPerUnit,
    }));
    const planned = designs.length > 0 ? designs.filter((d) => d.plannedPresses !== null) : [];
    const plannedPresses =
      designs.length > 0
        ? planned.length > 0
          ? planned.reduce((sum, d) => sum + d.plannedPresses!, 0)
          : null
        : g.pressesPerUnit === null
          ? null
          : g.quantity * g.pressesPerUnit;
    const unitPrice = !prices || g.unitPrice === null || g.unitPrice === undefined ? null : toCents(g.unitPrice);
    return {
      id: g.id,
      position: g.position,
      name: g.name,
      label: itemLabel(g.position, g.name),
      quantity: g.quantity,
      material: g.material,
      department: g.department,
      work: {
        workKind: g.workKind,
        variant: g.variant,
        variantText: g.variantText,
        threadColor: g.threadColor,
        saleUnit: g.saleUnit,
        pricingBasis: g.pricingBasis,
        fileWidthMm: g.fileWidthMm,
        fileLengthMm: g.fileLengthMm,
        copiesPerRow: g.copiesPerRow,
        rollWidthMm: g.rollWidthMm,
        billableLengthMm: g.billableLengthMm,
        measuredQuantity: g.measuredQuantity === null ? null : formatQuantity(parseQuantity(g.measuredQuantity.toString())!),
      },
      notes: g.notes,
      operations,
      description: describeOperations(operations),
      sizes: g.sizes,
      ...(prices
        ? {
            unitPrice: unitPrice === null ? null : centsToDecimalString(unitPrice),
            lineTotal: (() => {
              const line = itemLineCents({ quantity: g.quantity, unitPriceCents: unitPrice, pricingBasis: g.pricingBasis, billableLengthMm: g.billableLengthMm, measuredQuantity: g.measuredQuantity });
              return line === null ? null : centsToDecimalString(line);
            })(),
          }
        : {}),
      designs,
      pressesPerUnit: g.pressesPerUnit,
      plannedPresses,
      recordedPresses: recordedByGroup.get(g.id) ?? 0,
      service: isItemSpecs(g.specs)
        ? {
            type: g.specs.service,
            label: SERVICE_CONFIG[g.specs.service].label,
            specs: g.specs,
            lines: specLines(g.specs),
            placements: g.placements,
            designs: g.designLinks.map((l) => ({ ...l.designAsset, url: designFileUrl(l.designAsset.id) })),
            unit: g.saleUnit,
            appliesTo: g.dependsOn?.source.id ?? null,
          }
        : null,
    };
  });
  const plannedItems = groups.filter((g) => g.plannedPresses !== null);

  return {
    ...toOrderSummary(order, paid),
    customerPhone: showPhone ? (order.customer.phone ?? null) : null,
    notes: order.notes,
    createdByName: order.createdBy.name,
    pricing: order.pricing,
    archived: order.archivedAt && order.archivedBy && order.archiveReason ? { at: order.archivedAt, byName: order.archivedBy.name, reason: order.archiveReason } : null,
    updatedAt: order.updatedAt.toISOString(),
    groups,
    plannedPresses: plannedItems.length > 0 ? plannedItems.reduce((sum, g) => sum + g.plannedPresses!, 0) : null,
    recordedPresses: groups.reduce((sum, g) => sum + g.recordedPresses, 0),
    sizesEnabled: order.groups.some((g) => g.sizes.length > 0),
    code: order.code,
    attachments: order.designLinks.map((l) => ({ ...l.designAsset, url: designFileUrl(l.designAsset.id) })),
    revisions: prices
      ? (order.revisions as { version: number; createdAt: Date; totalBefore: { toString(): string }; totalAfter: { toString(): string }; paidAtChange: { toString(): string }; reason: string | null; changedBy: { name: string } }[]).map((r) => ({
          version: r.version,
          at: r.createdAt,
          byName: r.changedBy.name,
          totalBefore: centsToDecimalString(toCents(r.totalBefore)),
          totalAfter: centsToDecimalString(toCents(r.totalAfter)),
          paidAtChange: centsToDecimalString(toCents(r.paidAtChange)),
          reason: r.reason,
        }))
      : null,
    multiDepartment: order.groups.length > 0 && order.groups.every((g) => isItemSpecs(g.specs)),
    payments: !showPayments ? null : order.payments.map((p) => ({
      id: p.id,
      amount: centsToDecimalString(toCents(p.amount)),
      paidAt: dateToString(p.paidAt),
      method: p.method,
      notes: p.notes,
      isAdvance: p.isAdvance,
      recordedByName: p.recordedBy.name,
      createdAt: p.createdAt,
      voided:
        p.voidedAt && p.voidedBy && p.voidReason
          ? { at: p.voidedAt, byName: p.voidedBy.name, reason: p.voidReason }
          : null,
    })),
  };
}

/** Values to pre-fill the edit form. */
export async function getOrderForEdit(db: DbClient, actor: Actor, orderId: string) {
  assertPermission(actor, "orders:edit");
  assertPermission(actor, "orders:view-prices");
  const details = await getOrderDetails(db, actor, orderId);
  return details;
}

/** Previously used materials, offered as suggestions next to the common list. */
export async function recentMaterials(db: DbClient, actor: Actor, limit = 15): Promise<string[]> {
  assertPermission(actor, "orders:view");
  const rows = await db.orderGroup.groupBy({
    by: ["material"],
    // "" = no material given (optional): not a suggestion.
    where: { order: orderScope(actor), material: { not: "" } },
    _count: { material: true },
    orderBy: { _count: { material: "desc" } },
    take: limit,
  });
  return rows.map((r) => r.material);
}

export type DashboardStats = {
  activeOrders: number;
  overdueOrders: number;
  /** Valid customer payments dated this (Cairo) month — null unless allowed to see company money. */
  paymentsThisMonth: string | null;
};

/** Counts only cover orders the actor may see, so hidden orders never show up as numbers. */
export async function getDashboardStats(db: DbClient, actor: Actor): Promise<DashboardStats> {
  assertPermission(actor, "dashboard:view");
  const today = todayDateString();
  const monthStart = dateFromString(`${today.slice(0, 8)}01`);
  const todayDate = dateFromString(today);

  const canSeeMoney = hasPermission(actor, "finance:view-summary");
  const canSeeOrders = hasPermission(actor, "orders:view");
  const open = { archivedAt: null, status: { in: [...OPEN_ORDER_STATUSES] } } satisfies Prisma.OrderWhereInput;
  const [activeOrders, overdueOrders, payments] = await Promise.all([
    canSeeOrders ? db.order.count({ where: { AND: [open, orderScope(actor)] } }) : 0,
    canSeeOrders ? db.order.count({ where: { AND: [open, { deliveryDate: { lt: todayDate } }, orderScope(actor)] } }) : 0,
    canSeeMoney
      ? db.orderPayment.aggregate({
          where: { voidedAt: null, paidAt: { gte: monthStart, lte: todayDate }, order: { archivedAt: null } },
          _sum: { amount: true },
        })
      : null,
  ]);
  return {
    activeOrders,
    overdueOrders,
    paymentsThisMonth: payments ? centsToDecimalString(toCents(payments._sum.amount)) : null,
  };
}

/**
 * Dashboard "today" overview — every number from real records, nothing stored:
 * status counts, open orders with pieces ready to hand over, orders that need
 * attention (overdue, or due within 3 days), today's orders and the latest
 * orders. Everything is limited to the orders the actor may see; money is only
 * included with "orders:view-prices".
 */
export async function getDashboardOverview(db: DbClient, actor: Actor) {
  assertPermission(actor, "orders:view");
  const today = todayDateString();
  const todayDate = dateFromString(today);
  const soon = dateFromString(new Date(todayDate.getTime() + 3 * 86_400_000).toISOString().slice(0, 10));
  const scope = orderScope(actor);
  const scopeSql = orderScopeSql(actor, "o");
  const visible = { AND: [{ archivedAt: null }, scope] } satisfies Prisma.OrderWhereInput;
  const open = { AND: [{ archivedAt: null, status: { in: [...OPEN_ORDER_STATUSES] } }, scope] } satisfies Prisma.OrderWhereInput;
  const select = { ...ORDER_SUMMARY_SELECT, customer: { select: { id: true, name: true } } };

  const [byStatus, readyRows, attentionRows, recentRows, readyWaitingIds, dueTodayRows] = await Promise.all([
    db.order.groupBy({ by: ["status"], where: visible, _count: { _all: true } }),
    db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM orders o
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL AND ${scopeSql}
        AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_id = o.id AND r.voided_at IS NULL), 0)
          > COALESCE((SELECT SUM(quantity) FROM deliveries d WHERE d.order_id = o.id AND d.voided_at IS NULL), 0)`,
    db.order.findMany({ where: { AND: [open, { deliveryDate: { lte: soon } }] }, orderBy: [{ deliveryDate: "asc" }, { number: "asc" }], take: 4, select }),
    db.order.findMany({ where: visible, orderBy: [{ createdAt: "desc" }, { number: "desc" }], take: 4, select }),
    // Open orders holding finished pieces the customer hasn't received yet.
    db.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM orders o
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL AND ${scopeSql}
        AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_id = o.id AND r.voided_at IS NULL), 0)
          > COALESCE((SELECT SUM(quantity) FROM deliveries d WHERE d.order_id = o.id AND d.voided_at IS NULL), 0)
      ORDER BY o.delivery_date ASC, o.number ASC
      LIMIT 4`,
    // «أوردرات النهارده»: open orders due today.
    db.order.findMany({ where: { AND: [open, { deliveryDate: todayDate }] }, orderBy: [{ number: "asc" }], take: 6, select }),
  ]);
  const readyWaitingRows = readyWaitingIds.length
    ? await db.order.findMany({ where: { AND: [{ id: { in: readyWaitingIds.map((r) => r.id) } }, scope] }, orderBy: [{ deliveryDate: "asc" }, { number: "asc" }], select })
    : [];
  const ids = [...new Set([...attentionRows, ...recentRows, ...readyWaitingRows, ...dueTodayRows].map((o) => o.id))];
  const prices = canSeeOrderPrices(actor);
  const [paid, production] = await Promise.all([prices ? paidByOrderIds(db, ids) : new Map<string, Cents>(), productionTotalsByOrder(db, ids)]);
  const summary = (row: (typeof recentRows)[number]) => ({ ...toOrderSummary(row, prices ? (paid.get(row.id) ?? 0n) : null), production: production.get(row.id) });
  const count = (status: OrderStatus) => byStatus.find((b) => b.status === status)?._count._all ?? 0;

  return {
    newCount: count("NEW"),
    inProgressCount: count("IN_PROGRESS"),
    completedCount: count("COMPLETED"),
    readyToDeliverCount: readyRows[0]?.n ?? 0,
    attention: attentionRows.map(summary),
    readyWaiting: readyWaitingRows.map(summary),
    dueToday: dueTodayRows.map(summary),
    recent: recentRows.map(summary),
  };
}

export type OrderAction = "production" | "delivery" | "payment";

const ACTION_PERMISSION = { production: "production:record", delivery: "deliveries:record", payment: "payments:record" } as const;

/**
 * Open orders on which a quick action can actually be done right now:
 * production → anything open; delivery → finished pieces still with us;
 * payment → money still owed. Searchable by customer, title or number.
 * Needs the action's own permission, and only lists orders the actor may see.
 */
export async function listOrdersForAction(db: DbClient, actor: Actor, action: OrderAction, query: string) {
  assertPermission(actor, "orders:view");
  assertPermission(actor, ACTION_PERMISSION[action]);
  const where: Prisma.OrderWhereInput = {
    AND: [{ status: { in: [...OPEN_ORDER_STATUSES] } }, orderListWhere(query, "all", hasPermission(actor, "customers:view-contact")), orderScope(actor)],
  };
  const rows = await db.order.findMany({
    where,
    orderBy: [{ deliveryDate: "asc" }, { number: "asc" }],
    take: 80,
    select: { ...ORDER_SUMMARY_SELECT, customer: { select: { id: true, name: true } } },
  });
  const ids = rows.map((r) => r.id);
  const prices = canSeeOrderPrices(actor);
  const [paid, production] = await Promise.all([prices ? paidByOrderIds(db, ids) : new Map<string, Cents>(), productionTotalsByOrder(db, ids)]);
  const items = rows.map((row) => ({ ...toOrderSummary(row, prices ? (paid.get(row.id) ?? 0n) : null), production: production.get(row.id) }));
  const fits = (o: (typeof items)[number]) => {
    const p = o.production ?? { ready: 0, delivered: 0 };
    if (action === "delivery") return p.ready > p.delivered;
    if (action === "payment") return o.money !== null && toCents(o.money.outstanding) > 0n;
    return p.ready < o.quantity;
  };
  return items.filter(fits).slice(0, 30);
}

/** Open orders the actor may see, for the "تسجيل شغل" picker, with their groups. */
export async function searchOpenOrders(db: DbClient, actor: Actor, query: string, limit = 8) {
  assertPermission(actor, "orders:view");
  const where: Prisma.OrderWhereInput = {
    AND: [{ status: { in: [...OPEN_ORDER_STATUSES] } }, orderListWhere(query, "all", hasPermission(actor, "customers:view-contact")), orderScope(actor)],
  };
  const rows = await db.order.findMany({
    where,
    orderBy: [{ deliveryDate: "asc" }, { number: "asc" }],
    take: limit,
    select: {
      id: true,
      number: true,
      title: true,
      quantity: true,
      unit: true,
      customer: { select: { name: true } },
      groups: {
        orderBy: { position: "asc" },
        select: { id: true, position: true, name: true, quantity: true, operations: { select: { operation: true } } },
      },
    },
  });
  return rows.map((o) => ({
    id: o.id,
    number: o.number,
    title: o.title,
    customerName: o.customer.name,
    quantity: o.quantity,
    unit: o.unit,
    groups: o.groups.map((g) => ({
      id: g.id,
      position: g.position,
      label: itemLabel(g.position, g.name),
      quantity: g.quantity,
      operations: g.operations.map((x) => x.operation),
      description: describeOperations(g.operations.map((x) => x.operation)),
    })),
  }));
}

export type OpenOrderOption = Awaited<ReturnType<typeof searchOpenOrders>>[number];

export { isOverdue };
