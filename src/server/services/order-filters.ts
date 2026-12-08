import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, todayDateString } from "@/lib/dates";
import { OPEN_ORDER_STATUSES } from "@/lib/orders/labels";
import { isDepartmentKind } from "@/lib/orders/services";

/**
 * ONE definition of every order state used by the dashboards AND by the order
 * lists they drill down to (`/orders`, `/departments/[id]/orders`). A KPI is
 * `count(where)` and its drill-down lists the same `where`, so the two always
 * reconcile. Scope (who may see which order) is added by the caller.
 *
 * Current-state filters (as of today): open, NEW, IN_PROGRESS, overdue,
 * materials, producing, ready, produced, partial, costs, cost-review.
 * Period filters: received (receiving date) and delivered (date of the
 * delivery that completed the order). Everything excludes archived orders.
 */
export const ORDER_FILTERS = [
  "all",
  "open",
  "NEW",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
  "overdue",
  "materials",
  "producing",
  "ready",
  "produced",
  "partial",
  "costs",
  "cost-review",
  "received",
  "delivered",
] as const;
export type OrderFilter = (typeof ORDER_FILTERS)[number];

export const ORDER_FILTER_LABELS: Record<OrderFilter, string> = {
  all: "الكل",
  open: "شغّالة",
  NEW: "جديدة",
  IN_PROGRESS: "تحت التنفيذ",
  COMPLETED: "اتسلّمت",
  CANCELLED: "ملغي",
  overdue: "متأخرة في التسليم",
  materials: "مستنية خامات",
  producing: "تحت الإنتاج",
  ready: "جاهزة للتسليم",
  produced: "خلصت إنتاج",
  partial: "اتسلّم جزء منها",
  costs: "تكاليفها مش مقفولة",
  "cost-review": "تكاليف محتاجة مراجعة",
  received: "اتسجلت في الفترة",
  delivered: "اتسلّمت بالكامل في الفترة",
};

/** Filters that need a date range (from/to). */
export const PERIOD_FILTERS: readonly OrderFilter[] = ["received", "delivered"];

export function isOrderFilter(value: unknown): value is OrderFilter {
  return typeof value === "string" && (ORDER_FILTERS as readonly string[]).includes(value);
}

export type DateRange = { from: string; to: string };

const OPEN = { status: { in: [...OPEN_ORDER_STATUSES] } } satisfies Prisma.OrderWhereInput;

/** Open orders holding finished pieces not yet handed to the customer. */
async function readyIds(db: DbClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o
    WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL
      AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_id = o.id AND r.voided_at IS NULL), 0)
        > COALESCE((SELECT SUM(quantity) FROM deliveries d WHERE d.order_id = o.id AND d.voided_at IS NULL), 0)`;
  return rows.map((r) => r.id);
}

/** Open orders whose production started (valid stage or ready records) but isn't finished yet. */
async function producingIds(db: DbClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o
    WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL
      AND (EXISTS (SELECT 1 FROM production_stage_progress p WHERE p.order_id = o.id AND p.voided_at IS NULL)
        OR EXISTS (SELECT 1 FROM production_ready r WHERE r.order_id = o.id AND r.voided_at IS NULL))
      AND EXISTS (
        SELECT 1 FROM order_groups g
        WHERE g.order_id = o.id
          AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_group_id = g.id AND r.voided_at IS NULL), 0) < g.quantity)`;
  return rows.map((r) => r.id);
}

/** Open orders whose every item is fully produced (ready). */
async function producedIds(db: DbClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o
    WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL
      AND EXISTS (SELECT 1 FROM order_groups g WHERE g.order_id = o.id)
      AND NOT EXISTS (
        SELECT 1 FROM order_groups g
        WHERE g.order_id = o.id
          AND COALESCE((SELECT SUM(quantity) FROM production_ready r WHERE r.order_group_id = g.id AND r.voided_at IS NULL), 0) < g.quantity)`;
  return rows.map((r) => r.id);
}

/**
 * Open orders waiting for material: an OPEN requirement not yet covered by
 * what was consumed (net of reversals / returns) plus what is reserved from
 * stock — the same arithmetic as `requirementNumbers` (inventory-service).
 */
async function materialIds(db: DbClient, workTypes?: readonly string[]): Promise<string[]> {
  const wt = workTypes && workTypes.length > 0 ? Prisma.sql`AND g.service_type IN (${Prisma.join([...workTypes])})` : Prisma.empty;
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT o.id FROM orders o
    JOIN material_requirements r ON r.order_id = o.id AND r.status = 'OPEN'
    JOIN order_groups g ON g.id = r.order_group_id
    WHERE o.status IN ('NEW', 'IN_PROGRESS') AND o.archived_at IS NULL ${wt}
      AND r.required > r.reserved + COALESCE((
        SELECT -SUM(m.quantity) FROM stock_movements m
        WHERE m.requirement_id = r.id AND m.type IN ('CONSUMPTION', 'POS_SALE', 'REVERSAL', 'RETURN')), 0)`;
  return rows.map((r) => r.id);
}

/**
 * The state condition of a filter (no scope, archived orders excluded).
 * `range` is required by the period filters and ignored by the others.
 */
export async function orderStateWhere(db: DbClient, filter: OrderFilter, opts: { range?: DateRange; today?: string; workTypes?: readonly string[] } = {}): Promise<Prisma.OrderWhereInput> {
  const today = dateFromString(opts.today ?? todayDateString());
  const notArchived = { archivedAt: null } satisfies Prisma.OrderWhereInput;
  const between = (r: DateRange | undefined) => (r ? { gte: dateFromString(r.from), lte: dateFromString(r.to) } : undefined);
  switch (filter) {
    case "all":
      return notArchived;
    case "open":
      return { ...notArchived, ...OPEN };
    case "NEW":
    case "IN_PROGRESS":
    case "COMPLETED":
    case "CANCELLED":
      return { ...notArchived, status: filter };
    case "overdue":
      return { ...notArchived, ...OPEN, deliveryDate: { lt: today } };
    case "materials":
      return { ...notArchived, ...OPEN, id: { in: await materialIds(db, opts.workTypes) } };
    case "producing":
      return { ...notArchived, ...OPEN, id: { in: await producingIds(db) } };
    case "ready":
      return { ...notArchived, ...OPEN, id: { in: await readyIds(db) } };
    case "produced":
      return { ...notArchived, ...OPEN, id: { in: await producedIds(db) } };
    case "partial":
      return { ...notArchived, ...OPEN, deliveries: { some: { voidedAt: null } } };
    case "costs":
      return { ...notArchived, status: { not: "CANCELLED" }, costStatus: { in: ["PENDING", "IN_PROGRESS", "NEEDS_REVIEW"] } };
    case "cost-review":
      return { ...notArchived, status: { not: "CANCELLED" }, costStatus: "NEEDS_REVIEW" };
    case "received":
      return { ...notArchived, ...(opts.range ? { receivedDate: between(opts.range) } : {}) };
    case "delivered":
      return { ...notArchived, status: "COMPLETED", ...(opts.range ? { deliveredOn: between(opts.range) } : {}) };
  }
}

/**
 * Orders with at least ONE item of the department (kind or id) and, when
 * given, of one of the work types — the same item must match both. An order
 * with several departments appears once (never one row per department).
 */
export function itemFilter(department?: string | null, workTypes?: readonly string[] | null): Prisma.OrderWhereInput {
  const item: Prisma.OrderGroupWhereInput = {};
  if (department) {
    if (isDepartmentKind(department)) item.department = { kind: department };
    else if (/^[0-9a-f-]{36}$/i.test(department)) item.departmentId = department;
    else return { id: { in: [] } };
  }
  if (workTypes && workTypes.length > 0) item.serviceType = { in: [...workTypes] };
  return Object.keys(item).length > 0 ? { groups: { some: item } } : {};
}
