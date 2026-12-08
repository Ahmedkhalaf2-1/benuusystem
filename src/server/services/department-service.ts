import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { OrderStatus, QuantityUnit } from "@/generated/prisma/enums";
import { assertPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString, todayDateString } from "@/lib/dates";
import { itemLineCents } from "@/lib/orders/work-kinds";
import { AppError } from "@/lib/errors";
import { centsToDecimalString, toCents } from "@/lib/money";
import { itemLabel, OPEN_ORDER_STATUSES } from "@/lib/orders/labels";
import { UNALLOCATED, type ShareStatus } from "@/lib/finance/allocation";
import type { DepartmentOption } from "@/lib/departments/suggest";
import type { Actor } from "./actor";
import { orderStateWhere, type OrderFilter } from "./order-filters";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { departmentGrants, departmentItemWhere, departmentMoneyOrderWhere, departmentOrderWhere, grantItemFilter, requireDepartment, type DepartmentGrant } from "./department-access";
import { DEPARTMENT_KINDS, SERVICE_CONFIG, SERVICE_TYPES, specLines, type DepartmentKind } from "@/lib/orders/services";
import { designFileUrl } from "./design-service";
import { loadOrderFinances, summarizeBucket, type DepartmentFinanceSummary, type OrderFinance } from "./department-finance";
import { loadGroupProgress, recordReady, recordStageProgress, type GroupProgress } from "./production-service";
import type { RecordReadyPayload, RecordStagePayload } from "@/lib/validations/production";

/**
 * Department dashboards and department-scoped order views («الأقسام»).
 *
 * Every response here is an explicit ALLOWLIST built from the department's
 * own items. It never contains: the whole-order total, other departments'
 * items' details, customer phone numbers, order notes, whole-order payments,
 * costs or wages.
 *
 * Department money (each part behind its own switch):
 * - work value: the department's priced work (its items, or its owner-split
 *   share of a shared item) — never revenue;
 * - allocated collections: the department's pro-rata share of each valid
 *   customer payment (src/server/services/department-finance.ts) — derived,
 *   labelled as allocated, never a payment to a partner.
 */

import type { ItemWorkStatus } from "@/lib/departments/labels";
export type { ItemWorkStatus } from "@/lib/departments/labels";

/** How collections are attributed (shown with every collections figure). */
export const COLLECTIONS_BASIS = "PRO_RATA_OF_PRICED_WORK" as const;

type ItemCounters = { quantity: number; worked: number; ready: number; delivered: number };

export function workStatus(orderStatus: OrderStatus, c: ItemCounters): ItemWorkStatus {
  if (orderStatus === "CANCELLED") return "CANCELLED";
  if (c.delivered >= c.quantity) return "DELIVERED";
  if (c.ready >= c.quantity) return "READY";
  if (c.worked > 0 || c.ready > 0 || c.delivered > 0) return "IN_PRODUCTION";
  return "NOT_STARTED";
}

/** Valid ready / delivered / most-advanced-step counts per item (pieces are never added across steps). */
export async function itemCounters(db: DbClient, items: { id: string; quantity: number }[]): Promise<Map<string, ItemCounters>> {
  const ids = items.map((i) => i.id);
  const out = new Map<string, ItemCounters>(items.map((i) => [i.id, { quantity: i.quantity, worked: 0, ready: 0, delivered: 0 }]));
  if (ids.length === 0) return out;
  const [stages, ready, delivered] = await Promise.all([
    db.productionStageProgress.groupBy({ by: ["orderGroupId", "operation", "designId"], where: { orderGroupId: { in: ids }, voidedAt: null }, _sum: { quantity: true } }),
    db.productionReady.groupBy({ by: ["orderGroupId"], where: { orderGroupId: { in: ids }, voidedAt: null }, _sum: { quantity: true } }),
    db.delivery.groupBy({ by: ["orderGroupId"], where: { orderGroupId: { in: ids }, voidedAt: null }, _sum: { quantity: true } }),
  ]);
  for (const s of stages) {
    const c = out.get(s.orderGroupId)!;
    c.worked = Math.max(c.worked, s._sum.quantity ?? 0);
  }
  for (const r of ready) out.get(r.orderGroupId)!.ready = r._sum.quantity ?? 0;
  for (const d of delivered) out.get(d.orderGroupId)!.delivered = d._sum.quantity ?? 0;
  return out;
}

export type DepartmentCollections = {
  basis: typeof COLLECTIONS_BASIS;
  /** The department's allocated share of valid customer payments. NOT paid to anyone. */
  collected: string;
  /** Work value − allocated collections. */
  outstanding: string;
  orders: Record<ShareStatus, number>;
};

export type DepartmentMoney = {
  /** The department's priced work on non-cancelled orders. NOT money collected. */
  workValue: string;
  /** Department items whose value can't be allocated reliably (no item price, or a stale owner split). */
  unreliableItems: number;
  /** Null without the collections switch. */
  collections: DepartmentCollections | null;
};

export type DepartmentStats = {
  orders: { total: number; active: number; completed: number; cancelled: number };
  items: { total: number; byStatus: Record<ItemWorkStatus, number> };
  /** Pieces of active orders' items not yet ready. */
  pendingPieces: number;
  /** Ready, not yet delivered. */
  readyNotDelivered: number;
  /** Null without the money switch. */
  money: DepartmentMoney | null;
};

/** Work statistics of a department (or of items with no department when `departmentId` is null). */
async function computeWorkStats(db: DbClient, departmentId: string | null, includeHidden: boolean, workTypes: readonly string[] = []): Promise<Omit<DepartmentStats, "money">> {
  const itemWhere = departmentId ? departmentItemWhere(departmentId, includeHidden, workTypes) : { departmentId: null, order: { archivedAt: null } };
  const orderWhere = departmentId ? departmentOrderWhere(departmentId, includeHidden, workTypes) : { archivedAt: null, groups: { some: { departmentId: null } } };
  const [byStatus, items] = await Promise.all([
    db.order.groupBy({ by: ["status"], where: orderWhere, _count: { _all: true } }),
    db.orderGroup.findMany({ where: itemWhere, select: { id: true, quantity: true, order: { select: { status: true } } } }),
  ]);
  const count = (s: OrderStatus) => byStatus.find((r) => r.status === s)?._count._all ?? 0;
  const counters = await itemCounters(db, items);
  const statusCount: Record<ItemWorkStatus, number> = { NOT_STARTED: 0, IN_PRODUCTION: 0, READY: 0, DELIVERED: 0, CANCELLED: 0 };
  let pendingPieces = 0;
  let readyNotDelivered = 0;
  for (const item of items) {
    const c = counters.get(item.id)!;
    statusCount[workStatus(item.order.status, c)] += 1;
    if (OPEN_ORDER_STATUSES.includes(item.order.status)) {
      pendingPieces += Math.max(0, c.quantity - c.ready);
      readyNotDelivered += Math.max(0, c.ready - c.delivered);
    }
  }
  return {
    orders: { total: byStatus.reduce((s, r) => s + r._count._all, 0), active: count("NEW") + count("IN_PROGRESS"), completed: count("COMPLETED"), cancelled: count("CANCELLED") },
    items: { total: items.length, byStatus: statusCount },
    pendingPieces,
    readyNotDelivered,
  };
}

/**
 * Work statistics of EVERY department (and of items with no department, key
 * null) in one batched pass — 4 queries instead of ~6 per department. Same
 * rules as computeWorkStats (non-archived orders; owner view includes orders
 * hidden from departments).
 */
async function computeAllWorkStats(db: DbClient): Promise<Map<string | null, Omit<DepartmentStats, "money">>> {
  const items = await db.orderGroup.findMany({ where: { order: { archivedAt: null } }, select: { id: true, quantity: true, departmentId: true, orderId: true, order: { select: { status: true } } } });
  const counters = await itemCounters(db, items);
  const out = new Map<string | null, Omit<DepartmentStats, "money"> & { orderStatus: Map<string, OrderStatus> }>();
  for (const item of items) {
    let s = out.get(item.departmentId);
    if (!s) {
      s = { orders: { total: 0, active: 0, completed: 0, cancelled: 0 }, items: { total: 0, byStatus: { NOT_STARTED: 0, IN_PRODUCTION: 0, READY: 0, DELIVERED: 0, CANCELLED: 0 } }, pendingPieces: 0, readyNotDelivered: 0, orderStatus: new Map() };
      out.set(item.departmentId, s);
    }
    const c = counters.get(item.id)!;
    s.items.total += 1;
    s.items.byStatus[workStatus(item.order.status, c)] += 1;
    if (OPEN_ORDER_STATUSES.includes(item.order.status)) {
      s.pendingPieces += Math.max(0, c.quantity - c.ready);
      s.readyNotDelivered += Math.max(0, c.ready - c.delivered);
    }
    s.orderStatus.set(item.orderId, item.order.status);
  }
  const result = new Map<string | null, Omit<DepartmentStats, "money">>();
  for (const [key, s] of out) {
    const statuses = [...s.orderStatus.values()];
    const count = (st: OrderStatus) => statuses.filter((x) => x === st).length;
    result.set(key, {
      orders: { total: statuses.length, active: count("NEW") + count("IN_PROGRESS"), completed: count("COMPLETED"), cancelled: count("CANCELLED") },
      items: s.items,
      pendingPieces: s.pendingPieces,
      readyNotDelivered: s.readyNotDelivered,
    });
  }
  return result;
}

const EMPTY_WORK: Omit<DepartmentStats, "money"> = { orders: { total: 0, active: 0, completed: 0, cancelled: 0 }, items: { total: 0, byStatus: { NOT_STARTED: 0, IN_PRODUCTION: 0, READY: 0, DELIVERED: 0, CANCELLED: 0 } }, pendingPieces: 0, readyNotDelivered: 0 };

function toMoney(summary: DepartmentFinanceSummary, withCollections: boolean): DepartmentMoney {
  return {
    workValue: centsToDecimalString(summary.workValue),
    unreliableItems: summary.unreliableItems,
    collections: withCollections
      ? { basis: COLLECTIONS_BASIS, collected: centsToDecimalString(summary.collected), outstanding: centsToDecimalString(summary.outstanding), orders: summary.orders }
      : null,
  };
}

/** Money of one department as the grant allows (null without the money switch). */
async function departmentFinance(db: DbClient, grant: DepartmentGrant): Promise<{ summary: DepartmentFinanceSummary; finances: OrderFinance[] } | null> {
  if (!grant.canViewMoney) return null;
  const finances = await loadOrderFinances(db, departmentMoneyOrderWhere(grant.departmentId, grant.includeHidden));
  return { summary: summarizeBucket(finances, grant.departmentId), finances };
}

// ───────────────────────────── Lists ─────────────────────────────

/** The departments this actor may open (navigation, department chooser). */
export async function listMyDepartments(db: DbClient, actor: Actor): Promise<DepartmentGrant[]> {
  return departmentGrants(db, actor);
}

/** Operational kinds that have an ACTIVE department (the multi-department order form). */
export async function listActiveDepartmentKinds(db: DbClient, actor: Actor): Promise<DepartmentKind[]> {
  if (!isOwner(actor)) assertPermission(actor, "orders:view");
  const rows = await db.department.findMany({ where: { isActive: true, kind: { not: null } }, select: { kind: true } });
  return DEPARTMENT_KINDS.filter((k) => rows.some((r) => r.kind === k));
}

/** Active departments offered in the order form (names only). */
export async function listDepartmentOptions(db: DbClient, actor: Actor): Promise<DepartmentOption[]> {
  if (!isOwner(actor)) assertPermission(actor, "orders:view");
  return db.department.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, key: true, name: true } });
}

// ───────────────────────────── Department dashboard ─────────────────────────────

/** One department item as a department member sees it. */
export type DepartmentItemRow = {
  id: string;
  label: string;
  quantity: number;
  ready: number;
  delivered: number;
  status: ItemWorkStatus;
};

export type DepartmentOrderMoney = {
  /** The department's priced work in this order (its items / split shares). */
  value: string;
  /** Collections switch only. */
  collected?: string;
  outstanding?: string;
  status?: ShareStatus;
};

export type DepartmentOrderRow = {
  orderId: string;
  number: number;
  title: string;
  customerName: string;
  receivedDate: string;
  deliveryDate: string;
  orderStatus: OrderStatus;
  overdue: boolean;
  unit: QuantityUnit;
  /** This department's items only. */
  items: DepartmentItemRow[];
  /** Money switch only. Never the order total. */
  money?: DepartmentOrderMoney;
};

export type DepartmentActivity = {
  kind: "STAGE" | "READY" | "DELIVERY";
  at: Date;
  quantity: number;
  orderId: string;
  orderNumber: number;
  itemLabel: string;
};

export type CollectionHistoryRow = { paidAt: string; orderId: string; orderNumber: number; orderTitle: string; amount: string; isAdvance: boolean };

export type DepartmentDashboard = {
  department: { id: string; name: string; isActive: boolean };
  access: { canViewMoney: boolean; canRecordProduction: boolean; canViewCollections: boolean; canViewSettlements: boolean };
  stats: DepartmentStats;
  recentOrders: DepartmentOrderRow[];
  activity: DepartmentActivity[];
  /** Latest allocated collections (collections switch only). */
  collectionHistory: CollectionHistoryRow[] | null;
};

const ROW_ORDER_SELECT = {
  id: true,
  number: true,
  title: true,
  status: true,
  unit: true,
  receivedDate: true,
  deliveryDate: true,
  customer: { select: { name: true } },
} as const;

function orderMoney(summary: DepartmentFinanceSummary | undefined, orderId: string, grant: DepartmentGrant): DepartmentOrderMoney | undefined {
  if (!summary) return undefined;
  const m = summary.perOrder.get(orderId);
  const value = m?.value ?? 0n;
  const collected = m?.collected ?? 0n;
  return {
    value: centsToDecimalString(value),
    ...(grant.canViewCollections ? { collected: centsToDecimalString(collected), outstanding: centsToDecimalString(value - collected), status: m?.status ?? "UNPAID" } : {}),
  };
}

async function buildOrderRows(
  db: DbClient,
  grant: DepartmentGrant,
  orders: { id: string; number: number; title: string; status: OrderStatus; unit: QuantityUnit; receivedDate: Date; deliveryDate: Date; customer: { name: string } }[],
  summary?: DepartmentFinanceSummary,
): Promise<DepartmentOrderRow[]> {
  const items = await db.orderGroup.findMany({
    where: { ...grantItemFilter(grant.departmentId, grant.workTypes), orderId: { in: orders.map((o) => o.id) } },
    orderBy: { position: "asc" },
    select: { id: true, orderId: true, position: true, name: true, quantity: true },
  });
  const counters = await itemCounters(db, items);
  const today = todayDateString();
  return orders.map((o) => {
    const deliveryDate = dateToString(o.deliveryDate);
    const money = orderMoney(summary, o.id, grant);
    return {
      orderId: o.id,
      number: o.number,
      title: o.title,
      customerName: o.customer.name,
      receivedDate: dateToString(o.receivedDate),
      deliveryDate,
      orderStatus: o.status,
      overdue: OPEN_ORDER_STATUSES.includes(o.status) && deliveryDate < today,
      unit: o.unit,
      items: items
        .filter((i) => i.orderId === o.id)
        .map((i) => {
          const c = counters.get(i.id)!;
          return { id: i.id, label: itemLabel(i.position, i.name), quantity: i.quantity, ready: c.ready, delivered: c.delivered, status: workStatus(o.status, c) };
        }),
      ...(money ? { money } : {}),
    };
  });
}

function historyRows(summary: DepartmentFinanceSummary, limit: number): CollectionHistoryRow[] {
  return summary.history.slice(0, limit).map((h) => ({ paidAt: h.paidAt, orderId: h.orderId, orderNumber: h.orderNumber, orderTitle: h.orderTitle, amount: centsToDecimalString(h.amount), isAdvance: h.isAdvance }));
}

export async function getDepartmentDashboard(db: DbClient, actor: Actor, departmentId: string): Promise<DepartmentDashboard> {
  const grant = await requireDepartment(db, actor, departmentId, "work");
  const hidden = grant.includeHidden;
  const wt = grant.workTypes;
  const [work, finance, recent, stage, ready, delivered] = await Promise.all([
    computeWorkStats(db, departmentId, hidden, wt),
    departmentFinance(db, grant),
    db.order.findMany({ where: departmentOrderWhere(departmentId, hidden, wt), orderBy: [{ receivedDate: "desc" }, { createdAt: "desc" }, { number: "desc" }], take: 6, select: ROW_ORDER_SELECT }),
    db.productionStageProgress.findMany({ where: { voidedAt: null, orderGroup: departmentItemWhere(departmentId, hidden, wt) }, orderBy: { createdAt: "desc" }, take: 8, select: ACTIVITY_SELECT }),
    db.productionReady.findMany({ where: { voidedAt: null, orderGroup: departmentItemWhere(departmentId, hidden, wt) }, orderBy: { createdAt: "desc" }, take: 8, select: ACTIVITY_SELECT }),
    db.delivery.findMany({ where: { voidedAt: null, orderGroup: departmentItemWhere(departmentId, hidden, wt) }, orderBy: { createdAt: "desc" }, take: 8, select: ACTIVITY_SELECT }),
  ]);
  const activity = [
    ...stage.map((r) => toActivity("STAGE", r)),
    ...ready.map((r) => toActivity("READY", r)),
    ...delivered.map((r) => toActivity("DELIVERY", r)),
  ]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, 10);
  return {
    department: { id: grant.departmentId, name: grant.name, isActive: grant.isActive },
    access: { canViewMoney: grant.canViewMoney, canRecordProduction: grant.canRecordProduction, canViewCollections: grant.canViewCollections, canViewSettlements: grant.canViewSettlements },
    stats: { ...work, money: finance ? toMoney(finance.summary, grant.canViewCollections) : null },
    recentOrders: await buildOrderRows(db, grant, recent, finance?.summary),
    activity,
    collectionHistory: finance && grant.canViewCollections ? historyRows(finance.summary, 15) : null,
  };
}

const ACTIVITY_SELECT = {
  createdAt: true,
  quantity: true,
  orderId: true,
  orderGroup: { select: { position: true, name: true, order: { select: { number: true } } } },
} as const;

function toActivity(kind: DepartmentActivity["kind"], r: { createdAt: Date; quantity: number; orderId: string; orderGroup: { position: number; name: string | null; order: { number: number } } }): DepartmentActivity {
  return { kind, at: r.createdAt, quantity: r.quantity, orderId: r.orderId, orderNumber: r.orderGroup.order.number, itemLabel: itemLabel(r.orderGroup.position, r.orderGroup.name) };
}

/** Full allocated-collections history of a department (collections switch). */
export async function getDepartmentCollections(db: DbClient, actor: Actor, departmentId: string): Promise<{ department: DepartmentGrant; money: DepartmentMoney; history: CollectionHistoryRow[] }> {
  const grant = await requireDepartment(db, actor, departmentId, "collections");
  const finance = (await departmentFinance(db, grant))!;
  return { department: grant, money: toMoney(finance.summary, true), history: historyRows(finance.summary, 500) };
}

// ───────────────────────────── Department orders ─────────────────────────────

export type DepartmentOrderFilter = "open" | "completed" | "all" | Exclude<OrderFilter, "all" | "open" | "COMPLETED">;
export const DEPARTMENT_ORDERS_PAGE_SIZE = 20;

export async function listDepartmentOrders(
  db: DbClient,
  actor: Actor,
  departmentId: string,
  options: { filter?: DepartmentOrderFilter; page?: number; query?: string; from?: string; to?: string; work?: string } = {},
): Promise<{ department: DepartmentGrant; items: DepartmentOrderRow[]; total: number; page: number; pageCount: number }> {
  const grant = await requireDepartment(db, actor, departmentId, "work");
  const filter = options.filter ?? "open";
  // A work-type filter only narrows what the grant reaches (never widens a restricted grant).
  const narrowed = options.work && (grant.workTypes.length === 0 || grant.workTypes.includes(options.work)) ? { ...grant, workTypes: [options.work] } : grant;
  const where = await departmentListFilter(db, narrowed, filter, options);
  const total = await db.order.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / DEPARTMENT_ORDERS_PAGE_SIZE));
  const page = Math.min(Math.max(1, options.page ?? 1), pageCount);
  const orders = await db.order.findMany({
    where,
    orderBy: filter === "completed" || filter === "all" || filter === "received" || filter === "delivered" ? [{ receivedDate: "desc" }, { createdAt: "desc" }, { number: "desc" }] : [{ deliveryDate: "asc" }, { number: "asc" }],
    skip: (page - 1) * DEPARTMENT_ORDERS_PAGE_SIZE,
    take: DEPARTMENT_ORDERS_PAGE_SIZE,
    select: ROW_ORDER_SELECT,
  });
  let summary: DepartmentFinanceSummary | undefined;
  if (grant.canViewMoney && orders.length > 0) {
    summary = summarizeBucket(await loadOrderFinances(db, { id: { in: orders.map((o) => o.id) } }), departmentId);
  }
  return { department: grant, items: await buildOrderRows(db, grant, orders, summary), total, page, pageCount };
}

/**
 * The filter of a department order list (and of the department dashboard KPI
 * that links to it): the grant's items + the shared order state
 * (src/server/services/order-filters.ts) + search. Same query for count and list.
 */
export async function departmentListFilter(
  db: DbClient,
  grant: DepartmentGrant,
  filter: DepartmentOrderFilter,
  options: { query?: string; from?: string; to?: string } = {},
): Promise<Prisma.OrderWhereInput> {
  const state: OrderFilter = filter === "completed" ? "COMPLETED" : filter;
  const range = options.from && options.to && isValidDateString(options.from) && isValidDateString(options.to) ? { from: options.from, to: options.to } : undefined;
  const q = (options.query ?? "").trim().slice(0, 100);
  const numberMatch = /^#?0*(\d{1,9})$/.exec(q);
  return {
    AND: [
      departmentOrderWhere(grant.departmentId, grant.includeHidden, grant.workTypes),
      await orderStateWhere(db, state, { range, workTypes: grant.workTypes }),
      q
        ? {
            OR: [
              ...(numberMatch ? [{ number: Number(numberMatch[1]) }] : []),
              { title: { contains: q, mode: "insensitive" as const } },
              { customer: { name: { contains: q, mode: "insensitive" as const } } },
            ],
          }
        : {},
    ],
  };
}

/** One department item with its production detail (no money unless allowed). */
export type DepartmentOrderItem = GroupProgress & {
  material: string;
  notes: string | null;
  status: ItemWorkStatus;
  /** Operational specifications (no money): service lines, placements, design files. */
  specs: { label: string; value: string }[];
  designFiles: { id: string; title: string; mimeType: string; url: string }[];
  /** Money switch only: unit price, and this department's part of the item's value (null = can't be allocated reliably). */
  unitPrice?: string | null;
  value?: string | null;
  /** True when the owner split this item's value with other departments. */
  split?: boolean;
};

export type DepartmentOrderDetails = {
  department: DepartmentGrant;
  order: { id: string; number: number; title: string; customerName: string; receivedDate: string; deliveryDate: string; status: OrderStatus; overdue: boolean; unit: QuantityUnit };
  items: DepartmentOrderItem[];
  /** Money switch only: shares of OTHER departments' items split to this department (label + share). */
  sharedWork?: { label: string; value: string }[];
  /** Money switch only. NOT the order total. */
  money?: DepartmentOrderMoney & { allocations?: { paidAt: string; amount: string; isAdvance: boolean }[] };
};

/**
 * One order as the department sees it: header + ONLY its items. NOT_FOUND when
 * the order is hidden, archived, hidden from departments (non-owners) or has
 * no item of this department.
 */
export async function getDepartmentOrder(db: DbClient, actor: Actor, departmentId: string, orderId: string): Promise<DepartmentOrderDetails> {
  // Phase 3: order details are their own permission (the list needs only «work»).
  const grant = await requireDepartment(db, actor, departmentId, "details");
  if (typeof orderId !== "string" || !/^[0-9a-f-]{36}$/i.test(orderId)) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const order = await db.order.findFirst({ where: { AND: [{ id: orderId }, departmentOrderWhere(departmentId, grant.includeHidden, grant.workTypes)] }, select: ROW_ORDER_SELECT });
  if (!order) throw new AppError("NOT_FOUND", "الأوردر مش موجود");
  const money = grant.canViewMoney;
  const [progress, rows, finance] = await Promise.all([
    loadGroupProgress(db, order.id),
    db.orderGroup.findMany({
      where: { orderId: order.id, ...grantItemFilter(departmentId, grant.workTypes) },
      select: {
        id: true,
        material: true,
        notes: true,
        unitPrice: money,
        specs: true,
        placements: { orderBy: { position: "asc" }, select: { id: true, label: true, quantity: true } },
        designLinks: { orderBy: { position: "asc" }, select: { designAsset: { select: { id: true, title: true, mimeType: true } } } },
      },
    }),
    money ? loadOrderFinances(db, { id: order.id }) : Promise.resolve([]),
  ]);
  const f = finance[0];
  const extra = new Map(rows.map((r) => [r.id, r]));
  const partFor = (itemId: string): { value: bigint | null; split: boolean } => {
    const a = f?.items.find((i) => i.id === itemId)?.attribution;
    if (!a || a.kind === "unallocated") return { value: null, split: false };
    if (a.kind === "department") return { value: a.departmentId === departmentId ? a.value : 0n, split: false };
    return { value: a.parts.filter((p) => p.departmentId === departmentId).reduce((s, p) => s + p.value, 0n), split: true };
  };
  const items = progress
    .filter((g) => g.departmentId === departmentId && extra.has(g.id))
    .map((g): DepartmentOrderItem => {
      const r = extra.get(g.id)! as { material: string; notes: string | null; unitPrice?: { toString(): string } | null; specs: unknown; placements: { id: string; label: string; quantity: number | null }[]; designLinks: { designAsset: { id: string; title: string; mimeType: string } }[] };
      const worked = Math.max(0, ...Object.values(g.stage).map((x) => x ?? 0), ...Object.values(g.design));
      const part = money ? partFor(g.id) : null;
      return {
        ...g,
        material: r.material,
        notes: r.notes,
        specs: specLines(r.specs),
        designFiles: r.designLinks.map((l) => ({ ...l.designAsset, url: designFileUrl(l.designAsset.id) })),
        status: workStatus(order.status, { quantity: g.quantity, worked, ready: g.ready, delivered: g.delivered }),
        ...(part
          ? { unitPrice: r.unitPrice == null || f?.pricing !== "PER_ITEM" ? null : centsToDecimalString(toCents(r.unitPrice)), value: part.value === null ? null : centsToDecimalString(part.value), split: part.split }
          : {}),
      };
    });
  let result: DepartmentOrderDetails = {
    department: grant,
    order: {
      id: order.id,
      number: order.number,
      title: order.title,
      customerName: order.customer.name,
      receivedDate: dateToString(order.receivedDate),
      deliveryDate: dateToString(order.deliveryDate),
      status: order.status,
      overdue: OPEN_ORDER_STATUSES.includes(order.status) && dateToString(order.deliveryDate) < todayDateString(),
      unit: order.unit,
    },
    items,
  };
  if (money && f) {
    const sharedWork = f.items
      .filter((i) => i.departmentId !== departmentId && i.attribution.kind === "split" && i.attribution.parts.some((p) => p.departmentId === departmentId))
      .map((i) => ({ label: itemLabel(i.position, i.name), value: centsToDecimalString((i.attribution as { parts: { departmentId: string; value: bigint }[] }).parts.filter((p) => p.departmentId === departmentId).reduce((s, p) => s + p.value, 0n)) }));
    const summary = summarizeBucket([f], departmentId);
    const m = orderMoney(summary, order.id, grant)!;
    const allocations = grant.canViewCollections ? (summary.perOrder.get(order.id)?.allocations ?? []).map((a) => ({ paidAt: a.paidAt, amount: centsToDecimalString(a.amount), isAdvance: a.isAdvance })) : undefined;
    result = { ...result, sharedWork, money: { ...m, ...(allocations ? { allocations } : {}) } };
  }
  return result;
}

// ───────────────────────────── Department production (members) ─────────────────────────────

/** Department items as the production form needs them: progress only, no money. */
export function productionGroups(items: DepartmentOrderItem[]): GroupProgress[] {
  return items.map((item) => {
    const g: Partial<DepartmentOrderItem> = { ...item };
    delete g.unitPrice;
    delete g.value;
    delete g.split;
    delete g.material;
    delete g.notes;
    delete g.status;
    delete g.specs;
    delete g.designFiles;
    return g as GroupProgress;
  });
}

/** «تسجيل إنتاج» from a department view: membership-authorized, the department's items only, audited. */
export function recordDepartmentStage(db: PrismaClient, actor: Actor, departmentId: string, payload: RecordStagePayload) {
  return recordStageProgress(db, actor, payload, { departmentId });
}

export function recordDepartmentReady(db: PrismaClient, actor: Actor, departmentId: string, payload: RecordReadyPayload) {
  return recordReady(db, actor, payload, { departmentId });
}

// ───────────────────────────── Owner overview ─────────────────────────────

export type DepartmentOverviewRow = {
  id: string;
  name: string;
  isActive: boolean;
  members: number;
  stats: DepartmentStats & { money: DepartmentMoney };
};

export type DepartmentsOverview = {
  departments: DepartmentOverviewRow[];
  /** Items with no department (should stay empty; never hidden). */
  unassigned: Omit<DepartmentStats, "money">;
  /** Value and collections that can't be attributed reliably to a department. */
  unallocated: { value: string; collected: string };
  /**
   * Reconciliation (non-archived orders):
   *   Σ department values + unallocated value = Σ order totals (non-cancelled)
   *   Σ department collections + unallocated collections = Σ valid customer payments
   */
  totals: {
    departmentsValue: string;
    ordersTotal: string;
    departmentsCollected: string;
    paymentsTotal: string;
    valueBalanced: boolean;
    collectionsBalanced: boolean;
  };
};

export async function getDepartmentsOverview(db: DbClient, actor: Actor): Promise<DepartmentsOverview> {
  if (!isOwner(actor)) throw new AppError("FORBIDDEN");
  const departments = await db.department.findMany({
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true, isActive: true, _count: { select: { members: true } } },
  });
  // Totals only (no history rows are shown here), so the lean load is enough.
  const [finances, allWork] = await Promise.all([loadOrderFinances(db, { archivedAt: null }, { lean: true }), computeAllWorkStats(db)]);
  const work = departments.map((d) => allWork.get(d.id) ?? EMPTY_WORK);
  const unassigned = allWork.get(null) ?? EMPTY_WORK;
  let depValue = 0n;
  let depCollected = 0n;
  const rows = departments.map((d, i) => {
    const s = summarizeBucket(finances, d.id);
    depValue += s.workValue;
    depCollected += s.collected;
    return { id: d.id, name: d.name, isActive: d.isActive, members: d._count.members, stats: { ...work[i]!, money: toMoney(s, true) } };
  });
  const un = summarizeBucket(finances, UNALLOCATED);
  const ordersTotal = finances.filter((f) => f.status !== "CANCELLED").reduce((s, f) => s + f.total, 0n);
  const paymentsTotal = finances.reduce((s, f) => s + f.paid, 0n);
  return {
    departments: rows,
    unassigned,
    unallocated: { value: centsToDecimalString(un.workValue), collected: centsToDecimalString(un.collected) },
    totals: {
      departmentsValue: centsToDecimalString(depValue),
      ordersTotal: centsToDecimalString(ordersTotal),
      departmentsCollected: centsToDecimalString(depCollected),
      paymentsTotal: centsToDecimalString(paymentsTotal),
      valueBalanced: depValue + un.workValue === ordersTotal,
      collectionsBalanced: depCollected + un.collected === paymentsTotal,
    },
  };
}

// ───────────────────────────── Owner: departments & memberships ─────────────────────────────

const SOURCE = "web:departments";

function requireOwner(actor: Actor) {
  assertPermission(actor, "users:manage");
  if (!isOwner(actor)) throw new AppError("FORBIDDEN");
}

/** Owner, or a delegated manager (users:delegate) — bounded by delegateDepartmentCheck. */
function requireMembershipManager(actor: Actor) {
  if (isOwner(actor)) return;
  assertPermission(actor, "users:delegate");
}

/**
 * A delegate changes a STAFF account's access only to a department they
 * belong to, and only with switches / work types they hold there themselves.
 */
async function delegateDepartmentCheck(tx: DbClient, actor: Actor, userId: string, departmentId: string, wanted?: Record<string, unknown> & { workTypes?: string[] }) {
  if (isOwner(actor)) return;
  const target = await tx.user.findUnique({ where: { id: userId }, select: { role: true, permissions: true } });
  if (!target || target.role !== "STAFF") throw new AppError("FORBIDDEN", "حسابات الشركاء بيديرها المالك بس");
  if (target.permissions.includes("users:delegate")) throw new AppError("FORBIDDEN", "مينفعش تعدّل حساب مدير تاني");
  const mine = (await departmentGrants(tx, actor)).find((g) => g.departmentId === departmentId);
  if (!mine) throw new AppError("FORBIDDEN", "مالكش دخول على القسم ده");
  if (!wanted) return;
  const flags = mine as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(wanted)) {
    if (k === "workTypes" || k === "userId" || k === "departmentId" || k === "canViewWork") continue;
    if (v === true && flags[k] !== true) throw new AppError("FORBIDDEN", "مينفعش تدي صلاحية في القسم مش معاك إنت");
  }
  if (mine.workTypes.length > 0 && (!wanted.workTypes?.length || wanted.workTypes.some((t) => !mine.workTypes.includes(t)))) throw new AppError("FORBIDDEN", "مينفعش تدي أنواع شغل مش معاك");
}

const nameSchema = z.string({ error: "اكتب اسم القسم" }).trim().min(2, "اكتب اسم القسم").max(80, "الاسم طويل جدًا");

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field]: [message] } });
}

/** Adds a department (no code change needed). Owner only, audited. */
export async function createDepartment(db: PrismaClient, actor: Actor, payload: { name: unknown }) {
  requireOwner(actor);
  const parsed = nameSchema.safeParse(payload.name);
  if (!parsed.success) bad("name", parsed.error.issues[0]!.message);
  const name = parsed.data;
  return db.$transaction(async (tx) => {
    if (await tx.department.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true } })) bad("name", "في قسم بنفس الاسم");
    const last = await tx.department.aggregate({ _max: { sortOrder: true } });
    const dep = await tx.department.create({ data: { name, sortOrder: (last._max.sortOrder ?? 0) + 1, createdById: actor.id }, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.DEPARTMENT_CREATED, entityType: "Department", entityId: dep.id, metadata: { name, source: SOURCE } });
    return { departmentId: dep.id };
  });
}

/** Rename / activate / deactivate. A deactivated department keeps its items; members lose access to it. */
export async function updateDepartment(db: PrismaClient, actor: Actor, payload: { departmentId: unknown; name?: unknown; isActive?: unknown }) {
  requireOwner(actor);
  const id = z.uuid().safeParse(payload.departmentId);
  if (!id.success) throw new AppError("NOT_FOUND", "القسم مش موجود");
  return db.$transaction(async (tx) => {
    const before = await tx.department.findUnique({ where: { id: id.data }, select: { name: true, isActive: true } });
    if (!before) throw new AppError("NOT_FOUND", "القسم مش موجود");
    const data: { name?: string; isActive?: boolean } = {};
    if (payload.name !== undefined) {
      const parsed = nameSchema.safeParse(payload.name);
      if (!parsed.success) bad("name", parsed.error.issues[0]!.message);
      if (parsed.data !== before.name) {
        if (await tx.department.findFirst({ where: { id: { not: id.data }, name: { equals: parsed.data, mode: "insensitive" } }, select: { id: true } })) bad("name", "في قسم بنفس الاسم");
        data.name = parsed.data;
      }
    }
    if (payload.isActive !== undefined) {
      if (typeof payload.isActive !== "boolean") bad("isActive", "قيمة غير صحيحة");
      if (payload.isActive !== before.isActive) data.isActive = payload.isActive;
    }
    if (Object.keys(data).length === 0) return { changed: false };
    await tx.department.update({ where: { id: id.data }, data });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.DEPARTMENT_UPDATED,
      entityType: "Department",
      entityId: id.data,
      metadata: { changes: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, { from: before[k as keyof typeof before], to: v }])), source: SOURCE },
    });
    return { changed: true };
  });
}

export type MembershipView = {
  departmentId: string;
  departmentName: string;
  departmentActive: boolean;
  canViewWork: boolean;
  canViewMoney: boolean;
  canRecordProduction: boolean;
  canViewCollections: boolean;
  canViewSettlements: boolean;
  canViewOrderDetails: boolean;
  canRecordDelivery: boolean;
  canViewCosts: boolean;
  canViewAccounting: boolean;
  canViewPurchases: boolean;
  canViewExpenses: boolean;
  canViewInventory: boolean;
  /** Department operational kind (decides which work types can be chosen). */
  departmentKind: string | null;
  workTypes: string[];
};

/** Departments with their members (owner screen). */
export async function listDepartmentsForAdmin(db: DbClient, actor: Actor) {
  requireOwner(actor);
  return db.department.findMany({
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: {
      id: true,
      key: true,
      kind: true,
      name: true,
      isActive: true,
      members: { orderBy: { user: { name: "asc" } }, select: { canViewWork: true, canViewMoney: true, canRecordProduction: true, canViewCollections: true, canViewSettlements: true, workTypes: true, user: { select: { id: true, name: true, role: true, isActive: true } } } },
      _count: { select: { items: true } },
    },
  });
}

/** One account's department access (users page). */
export async function getAccountDepartments(db: DbClient, actor: Actor, userId: string): Promise<{ all: { id: string; name: string; isActive: boolean; kind: string | null }[]; memberships: MembershipView[] }> {
  requireMembershipManager(actor);
  const [all, rows] = await Promise.all([
    db.department.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, isActive: true, kind: true } }),
    z.uuid().safeParse(userId).success
      ? db.departmentMember.findMany({ where: { userId }, select: { canViewWork: true, canViewMoney: true, canRecordProduction: true, canViewCollections: true, canViewSettlements: true, workTypes: true, canViewOrderDetails: true, canRecordDelivery: true, canViewCosts: true, canViewAccounting: true, canViewPurchases: true, canViewExpenses: true, canViewInventory: true, department: { select: { id: true, name: true, isActive: true, sortOrder: true, kind: true } } } })
      : Promise.resolve([]),
  ]);
  return {
    all,
    memberships: rows
      .sort((a, b) => a.department.sortOrder - b.department.sortOrder)
      .map((r) => ({
        departmentId: r.department.id,
        departmentName: r.department.name,
        departmentActive: r.department.isActive,
        canViewWork: r.canViewWork,
        canViewMoney: r.canViewMoney,
        canRecordProduction: r.canRecordProduction,
        canViewCollections: r.canViewCollections,
        canViewSettlements: r.canViewSettlements,
        canViewOrderDetails: r.canViewOrderDetails,
        canRecordDelivery: r.canRecordDelivery,
        canViewCosts: r.canViewCosts,
        canViewAccounting: r.canViewAccounting,
        canViewPurchases: r.canViewPurchases,
        canViewExpenses: r.canViewExpenses,
        canViewInventory: r.canViewInventory,
        departmentKind: r.department.kind,
        workTypes: r.workTypes,
      })),
  };
}

const membershipSchema = z.object({
  userId: z.uuid(),
  departmentId: z.uuid(),
  canViewWork: z.boolean(),
  canViewMoney: z.boolean(),
  canRecordProduction: z.boolean(),
  /** Allocated customer collections (takes effect only with canViewMoney). */
  canViewCollections: z.boolean().default(false),
  /** Own partner settlement for this department. */
  canViewSettlements: z.boolean().default(false),
  /** Phase 3 per-department permissions (all off unless granted). */
  // Default ON: opening the department order page was part of «work» before this switch existed.
  canViewOrderDetails: z.boolean().default(true),
  canRecordDelivery: z.boolean().default(false),
  canViewCosts: z.boolean().default(false),
  canViewAccounting: z.boolean().default(false),
  canViewPurchases: z.boolean().default(false),
  canViewExpenses: z.boolean().default(false),
  canViewInventory: z.boolean().default(false),
  /** Work-type restriction (service types); empty = all the department's items. */
  workTypes: z.array(z.enum(SERVICE_TYPES)).max(SERVICE_TYPES.length).default([]),
});

/** The account a membership is changed for: STAFF or PARTNER, never an owner, never yourself. */
async function memberTarget(tx: DbClient, actor: Actor, userId: string) {
  if (userId === actor.id) throw new AppError("FORBIDDEN", "مينفعش تعدّل صلاحيات حسابك إنت.");
  const user = await tx.user.findUnique({ where: { id: userId }, select: { role: true, email: true } });
  if (!user) throw new AppError("NOT_FOUND", "الحساب مش موجود");
  if (user.role !== "STAFF" && user.role !== "PARTNER") throw new AppError("FORBIDDEN", "حساب المدير بيشوف كل الأقسام دايمًا.");
  return user;
}

/**
 * Grants or changes an account's access to a department. Work, money and
 * production recording are independent switches; work off = no access at all
 * (the row is kept so the owner can switch it back on). Owner only, audited.
 */
export async function setDepartmentMembership(db: PrismaClient, actor: Actor, payload: unknown) {
  requireMembershipManager(actor);
  const parsed = membershipSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "البيانات المرسلة غير صحيحة");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const user = await memberTarget(tx, actor, input.userId);
    await delegateDepartmentCheck(tx, actor, input.userId, input.departmentId, input);
    const dep = await tx.department.findUnique({ where: { id: input.departmentId }, select: { name: true, kind: true } });
    if (!dep) throw new AppError("NOT_FOUND", "القسم مش موجود");
    const workTypes = [...new Set(input.workTypes)].sort();
    // Work types must belong to the department's operational kind (departments without a kind: any).
    if (dep.kind && workTypes.some((t) => SERVICE_CONFIG[t].department !== dep.kind)) {
      throw new AppError("VALIDATION_ERROR", "نوع شغل مش تبع القسم ده", { fieldErrors: { workTypes: ["نوع شغل مش تبع القسم ده"] } });
    }
    // Department money is the value of all its items: never shown to a work-type-restricted account.
    if (workTypes.length > 0 && (input.canViewMoney || input.canViewCollections)) {
      throw new AppError("VALIDATION_ERROR", "الحساب المحدود بأنواع شغل مايشوفش فلوس القسم — اقفل «قيمة الشغل» و«التحصيل» الأول", { fieldErrors: { workTypes: ["مينفعش مع فلوس القسم"] } });
    }
    const before = await tx.departmentMember.findUnique({
      where: { departmentId_userId: { departmentId: input.departmentId, userId: input.userId } },
      select: { canViewWork: true, canViewMoney: true, canRecordProduction: true, canViewCollections: true, canViewSettlements: true, workTypes: true, canViewOrderDetails: true, canRecordDelivery: true, canViewCosts: true, canViewAccounting: true, canViewPurchases: true, canViewExpenses: true, canViewInventory: true },
    });
    const after = {
      canViewOrderDetails: input.canViewOrderDetails,
      canRecordDelivery: input.canRecordDelivery,
      canViewCosts: input.canViewCosts,
      canViewAccounting: input.canViewAccounting,
      canViewPurchases: input.canViewPurchases,
      canViewExpenses: input.canViewExpenses,
      canViewInventory: input.canViewInventory,
      canViewWork: input.canViewWork,
      canViewMoney: input.canViewMoney,
      canRecordProduction: input.canRecordProduction,
      canViewCollections: input.canViewCollections,
      canViewSettlements: input.canViewSettlements,
      workTypes,
    };
    if (before && (Object.keys(after) as (keyof typeof after)[]).every((k) => (k === "workTypes" ? [...before.workTypes].sort().join(",") === workTypes.join(",") : before[k] === after[k]))) return { changed: false };
    await tx.departmentMember.upsert({
      where: { departmentId_userId: { departmentId: input.departmentId, userId: input.userId } },
      create: { departmentId: input.departmentId, userId: input.userId, grantedById: actor.id, ...after },
      update: { ...after, grantedById: actor.id },
    });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.DEPARTMENT_ACCESS_CHANGED,
      entityType: "User",
      entityId: input.userId,
      metadata: { email: user.email, role: user.role, departmentId: input.departmentId, department: dep.name, before, after, source: SOURCE },
    });
    return { changed: true };
  });
}

/** Removes an account's access to a department entirely. Applies on the next request. */
export async function revokeDepartmentMembership(db: PrismaClient, actor: Actor, payload: { userId: unknown; departmentId: unknown }) {
  requireMembershipManager(actor);
  const userId = z.uuid().safeParse(payload.userId);
  const departmentId = z.uuid().safeParse(payload.departmentId);
  if (!userId.success || !departmentId.success) throw new AppError("NOT_FOUND", "الحساب مش موجود");
  return db.$transaction(async (tx) => {
    const user = await memberTarget(tx, actor, userId.data);
    await delegateDepartmentCheck(tx, actor, userId.data, departmentId.data);
    const { count } = await tx.departmentMember.deleteMany({ where: { userId: userId.data, departmentId: departmentId.data } });
    if (count === 0) return { changed: false };
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.DEPARTMENT_ACCESS_REVOKED,
      entityType: "User",
      entityId: userId.data,
      metadata: { email: user.email, role: user.role, departmentId: departmentId.data, source: SOURCE },
    });
    return { changed: true };
  });
}

// ───────────────────────────── Phase 3: per-department money views ─────────────────────────────

export type DepartmentFinanceView = {
  costs: string | null;
  purchases: { total: string; count: number } | null;
  expenses: string | null;
  accounting: { invoiced: string; directCosts: string; gross: string } | null;
};

/**
 * The department's figures for a month, each behind ITS OWN switch on the
 * membership (owner: all): direct costs, inventory purchases, the
 * department's own expenses, and a simple invoiced − direct-costs line.
 * Never another department's numbers.
 */
export async function getDepartmentFinanceView(db: DbClient, actor: Actor, departmentId: string, range: { from: string; to: string }): Promise<DepartmentFinanceView> {
  const grant = await requireDepartment(db, actor, departmentId, "work");
  const between = { gte: dateFromString(range.from), lte: dateFromString(range.to) };
  const money = (v: { toString(): string } | null | undefined) => centsToDecimalString(toCents(v ?? 0));
  const costsSum = async () => (await db.orderCost.aggregate({ where: { departmentId, voidedAt: null, isDraft: false, costDate: between }, _sum: { amount: true } }))._sum.amount;
  const out: DepartmentFinanceView = { costs: null, purchases: null, expenses: null, accounting: null };
  if (grant.canViewCosts) out.costs = money(await costsSum());
  if (grant.canViewPurchases) {
    const rows = await db.stockMovement.aggregate({ where: { type: "PURCHASE_RECEIPT", movementDate: between, procurement: { departmentId } }, _sum: { totalCost: true }, _count: { _all: true } });
    out.purchases = { total: grant.canViewMoney ? money(rows._sum.totalCost) : "—", count: rows._count._all };
  }
  if (grant.canViewExpenses) out.expenses = money((await db.generalExpense.aggregate({ where: { departmentId, voidedAt: null, expenseDate: between }, _sum: { amount: true } }))._sum.amount);
  if (grant.canViewAccounting) {
    const items = await db.orderGroup.findMany({ where: { departmentId, order: { archivedAt: null, status: { not: "CANCELLED" }, receivedDate: between } }, select: { quantity: true, unitPrice: true, pricingBasis: true, billableLengthMm: true, measuredQuantity: true } });
    const invoiced = items.reduce((s, g) => s + (itemLineCents({ quantity: g.quantity, unitPriceCents: g.unitPrice === null ? null : toCents(g.unitPrice), pricingBasis: g.pricingBasis, billableLengthMm: g.billableLengthMm, measuredQuantity: g.measuredQuantity }) ?? 0n), 0n);
    const direct = toCents((await costsSum()) ?? 0);
    out.accounting = { invoiced: centsToDecimalString(invoiced), directCosts: centsToDecimalString(direct), gross: centsToDecimalString(invoiced - direct) };
  }
  return out;
}
