import { Prisma } from "@/generated/prisma/client";
import { hasPermission, isOwner, type Permission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, todayDateString } from "@/lib/dates";
import { monthsEndingAt, rangeParams, type DashboardRange } from "@/lib/dashboard/range";
import { unitLabel } from "@/lib/inventory/config";
import { centsToDecimalString, toCents, type Cents } from "@/lib/money";
import { DEPARTMENT_KIND_LABELS, SERVICE_CONFIG, SERVICE_TYPES, isDepartmentKind, type DepartmentKind, type ServiceType } from "@/lib/orders/services";
import type { Actor } from "./actor";
import { totalCustomerCredit } from "./customer-account-service";
import { departmentGrants, departmentMoneyOrderWhere, type DepartmentGrant } from "./department-access";
import { loadOrderFinances, summarizeBucket } from "./department-finance";
import { departmentListFilter, type DepartmentOrderFilter } from "./department-service";
import { listUnpostedInventorySources } from "./inventory-cost-posting";
import { listMovements, listOpenRequirements, listProcurements, listProducts, requirementNumbers } from "./inventory-service";
import { getDepartmentProfitability, listUnallocatedExpenses, type DepartmentProfitability } from "./management-accounting-service";
import { orderScope, orderScopeSql } from "./order-access";
import { orderListFilter } from "./order-service";
import { PERIOD_FILTERS, type OrderFilter } from "./order-filters";
import { listOverdueReceivables } from "./receivables-alert-service";
import { getReceivables } from "./reports-service";
import { supplierTotals } from "./supplier-account-service";
import { getTreasuryOverview, treasuryPeriodFlows } from "./treasury-service";

/**
 * Unified dashboard («لوحة التحكم») — ONE page, a scope selector (overall or
 * one department) and a period. Everything is read from the authoritative
 * services; nothing is stored, cached or estimated here:
 *
 *  - order KPIs are `count(where)` with the SAME filter as the order list the
 *    KPI links to (orderListFilter / departmentListFilter), so the number and
 *    its drill-down always match;
 *  - money comes from the Phase 3 services (department profitability,
 *    treasury, receivables, supplier accounts) — never recomputed here;
 *  - quantities are only added within ONE unit.
 *
 * Read-only: viewing a dashboard never writes a row (no ledger entry, no audit,
 * no cached figure). Permissions are re-checked in every service it calls.
 */

// ───────────────────────────── Scopes ─────────────────────────────

export type DashboardScope = {
  /** "all" or a department id. */
  key: string;
  name: string;
  kind: DepartmentKind | null;
  /** A department outside the five-department model (e.g. «كوفرات»), kept with its history. */
  legacy: boolean;
  isActive: boolean;
  /**
   * company: the account sees orders (orders:view) — the scope is a filter of
   *          the company order lists, within its order visibility;
   * member:  the account reaches this department only through its membership
   *          (technician, partner) — the department's own items, as granted.
   */
  mode: "company" | "member";
  grant: DepartmentGrant | null;
};

/** The scopes this actor may open, in display order. Empty = no dashboard data at all. */
export async function dashboardScopes(db: DbClient, actor: Actor): Promise<DashboardScope[]> {
  const grants = await departmentGrants(db, actor);
  if (hasPermission(actor, "orders:view")) {
    // Every department that is active OR still has items (legacy «كوفرات» history is never hidden).
    const depts = await db.department.findMany({
      where: { OR: [{ isActive: true }, { items: { some: {} } }] },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, kind: true, isActive: true },
    });
    return [
      { key: "all", name: "جميع الأقسام", kind: null, legacy: false, isActive: true, mode: "company", grant: null },
      ...depts.map((d) => ({
        key: d.id,
        name: d.name,
        kind: isDepartmentKind(d.kind) ? d.kind : null,
        legacy: d.kind === null,
        isActive: d.isActive,
        mode: "company" as const,
        grant: grants.find((g) => g.departmentId === d.id) ?? null,
      })),
    ];
  }
  if (grants.length === 0) return [];
  const kinds = await db.department.findMany({ where: { id: { in: grants.map((g) => g.departmentId) } }, select: { id: true, kind: true } });
  return grants.map((g) => {
    const kind = kinds.find((k) => k.id === g.departmentId)?.kind ?? null;
    return { key: g.departmentId, name: g.name, kind: isDepartmentKind(kind) ? kind : null, legacy: kind === null, isActive: g.isActive, mode: "member" as const, grant: g };
  });
}

/** Work types («نوع الشغل») selectable inside a department scope (limited by a restricted grant). */
export function scopeWorkTypes(scope: DashboardScope): ServiceType[] {
  if (!scope.kind) return [];
  const all = SERVICE_TYPES.filter((t) => SERVICE_CONFIG[t].department === scope.kind);
  const restricted = scope.mode === "member" && scope.grant && scope.grant.workTypes.length > 0 ? scope.grant.workTypes : null;
  return restricted ? all.filter((t) => restricted.includes(t)) : all;
}

// ───────────────────────────── Types ─────────────────────────────

export type Kpi = {
  key: OrderFilter | "total";
  label: string;
  value: number;
  /** "period" KPIs follow the date filter; "current" ones are as of today. */
  basis: "period" | "current";
  href: string;
  tone?: "danger" | "warning" | "success";
};

export type UnitQty = { unit: string; label: string; qty: number };
export type ServiceRow = { service: string; label: string; unit: string; unitLabel: string; items: number; ordered: number; ready: number; delivered: number; pending: number; meters: string | null };

export type MoneyKpi = { key: string; label: string; value: string; basis: "period" | "current"; href?: string; note?: string; tone?: "danger" | "warning" | "success" };

export type DepartmentPerformance = {
  departmentId: string | null;
  name: string;
  legacy: boolean;
  openOrders: number;
  openItems: number;
  delayedOrders: number;
  pending: UnitQty[];
  producedInPeriod: UnitQty[];
  money: null | { invoiced: string; revenue: string; directCosts: string; grossProfit: string; margin: string | null; directExpenses: string; fixedCosts: string; allocatedExpenses: string; netResult: string; ordersRecognised: number; ordersCostsClosed: number };
  href: string;
};

export type Alert = { key: string; level: "danger" | "warning" | "info"; text: string; href: string };

export type Dashboard = {
  today: string;
  range: DashboardRange;
  scope: Omit<DashboardScope, "grant">;
  scopes: Omit<DashboardScope, "grant">[];
  workTypes: { key: string; label: string }[];
  workType: string | null;
  access: { money: boolean; profit: boolean; treasury: boolean; inventory: boolean; inventoryCosts: boolean; costs: boolean };
  orders: {
    kpis: Kpi[];
    /** Invoice items («بنود») of open orders — a different count from orders. */
    items: { open: number; notStarted: number; inProduction: number; ready: number; delivered: number };
    workload: { pending: UnitQty[]; readyNotDelivered: UnitQty[] };
    services: ServiceRow[];
    attention: { id: string; number: number; title: string; customer: string; deliveryDate: string; overdue: boolean; href: string }[];
  };
  production: { finished: UnitQty[]; operations: UnitQty[]; delivered: UnitQty[]; placementHandovers: number; garmentHandovers: number };
  department: null | {
    stages: { label: string; items: number }[];
    placements: { label: string; required: number; produced: number; handedOver: number }[];
    sizes: { label: string; ordered: number; ready: number; pending: number }[];
    garments: { sourceItems: number; dependentPieces: number; handedOver: number } | null;
    requirements: { product: string; unit: string; unitLabel: string; required: string; reserved: string; consumed: string; toProcure: string; availableNow: string; order: string; href: string }[];
    money: null | { workValue: string; collected: string | null; outstanding: string | null; unreliableItems: number };
  };
  finance: null | {
    kpis: MoneyKpi[];
    provisional: { recognised: number; provisional: number } | null;
    profitability: DepartmentProfitability | null;
    negativeAccounts: { id: string; name: string; balance: string; href: string }[];
    unresolved: { key: string; label: string; count: number; href: string }[];
    trend: { month: string; revenue: string; directCosts: string; grossProfit: string; netResult: string }[] | null;
    cash: { month: string; receipts: string; payments: string }[] | null;
  };
  inventory: null | {
    products: number;
    stock: { unit: string; label: string; onHand: string; reserved: string; available: string }[];
    low: { id: string; name: string; available: string; minStock: string | null; unitLabel: string }[];
    outOfStock: number;
    openRequirements: number;
    toProcure: { unit: string; label: string; qty: string }[];
    procurements: { ordered: number; partial: number };
    recentMovements: { id: string; date: string; type: string; product: string; quantity: string; unitLabel: string }[];
    valuation: string | null;
    unknownCostProducts: number | null;
  };
  departments: { rows: DepartmentPerformance[]; reconciles: DepartmentProfitability["reconciles"] | null; unallocated: DepartmentProfitability["unallocated"] | null } | null;
  alerts: Alert[];
};

// ───────────────────────────── Helpers ─────────────────────────────

const money = (c: Cents) => centsToDecimalString(c);
const can = (actor: Actor, ...p: Permission[]) => p.some((x) => hasPermission(actor, x));

/** Unit an item's production quantities are counted in (pieces are never added to meters). */
const COUNT_UNIT_SQL = Prisma.sql`CASE WHEN g.measured_quantity IS NOT NULL THEN 'LOT' WHEN g.pricing_basis = 'LINEAR_METER' THEN 'COPY' ELSE COALESCE(g.sale_unit, o.unit::text) END`;
const EXTRA_UNITS: Record<string, string> = { LOT: "دفعة", COPY: "نسخة" };
export const countUnitLabel = (u: string) => EXTRA_UNITS[u] ?? unitLabel(u);

function byUnit(rows: { unit: string; qty: number | bigint | string | null }[]): UnitQty[] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.unit, (m.get(r.unit) ?? 0) + Number(r.qty ?? 0));
  return [...m.entries()].filter(([, q]) => q !== 0).map(([unit, qty]) => ({ unit, label: countUnitLabel(unit), qty })).sort((a, b) => b.qty - a.qty);
}

/** SQL condition on `orders o` + `order_groups g`: the items this scope covers. */
function itemScopeSql(actor: Actor, scope: DashboardScope, workTypes: readonly string[]): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`o.archived_at IS NULL`];
  if (scope.mode === "company") parts.push(orderScopeSql(actor, "o"));
  else if (!scope.grant!.includeHidden) parts.push(Prisma.sql`o.hidden_from_departments = false`);
  if (scope.key !== "all") parts.push(Prisma.sql`g.department_id = ${scope.key}::uuid`);
  if (workTypes.length > 0) parts.push(Prisma.sql`g.service_type IN (${Prisma.join([...workTypes])})`);
  return Prisma.join(parts, " AND ");
}

function effectiveWorkTypes(scope: DashboardScope, workType: string | null): string[] {
  if (workType) return [workType];
  return scope.mode === "member" && scope.grant ? [...scope.grant.workTypes] : [];
}

// ───────────────────────────── Main ─────────────────────────────

export const KPI_FILTERS: { key: OrderFilter; label: string; tone?: Kpi["tone"]; costs?: boolean }[] = [
  { key: "received", label: "أوردرات جديدة (استلام في الفترة)" },
  { key: "open", label: "أوردرات شغّالة" },
  { key: "NEW", label: "لسه مبدأتش" },
  { key: "IN_PROGRESS", label: "تحت التنفيذ" },
  { key: "materials", label: "مستنية خامات", tone: "warning" },
  { key: "overdue", label: "متأخرة عن ميعاد التسليم", tone: "danger" },
  { key: "ready", label: "فيها قطع جاهزة للتسليم", tone: "success" },
  { key: "partial", label: "اتسلّم جزء منها" },
  { key: "delivered", label: "اتسلّمت بالكامل في الفترة", tone: "success" },
  { key: "costs", label: "تكاليفها مش مقفولة", tone: "warning", costs: true },
  { key: "cost-review", label: "تكاليف محتاجة مراجعة", tone: "danger", costs: true },
];

export async function getDashboard(db: DbClient, actor: Actor, input: { scope?: string; range: DashboardRange; workType?: string | null; today?: string }): Promise<Dashboard | null> {
  const today = input.today ?? todayDateString();
  const scopes = await dashboardScopes(db, actor);
  if (scopes.length === 0) return null;
  const scope = scopes.find((s) => s.key === input.scope) ?? scopes[0]!;
  const range = input.range;
  const allowedWork = scopeWorkTypes(scope);
  const workType = input.workType && (allowedWork as string[]).includes(input.workType) ? input.workType : null;
  const workTypes = effectiveWorkTypes(scope, workType);
  const dept = scope.key === "all" ? null : scope.key;
  const company = scope.mode === "company";
  const isAll = scope.key === "all";

  // What this viewer may see (each is ALSO enforced inside the service it gates).
  const profit = can(actor, "finance:reports", "finance:department-profit");
  const treasury = can(actor, "treasury:view", "treasury:manage");
  const inventory = hasPermission(actor, "inventory:view");
  const inventoryCosts = isOwner(actor) || hasPermission(actor, "inventory:view-costs");
  const costs = hasPermission(actor, "costs:view");
  const memberMoney = scope.mode === "member" && !!scope.grant?.canViewMoney;
  const access = { money: company ? profit || hasPermission(actor, "finance:view-summary") : memberMoney, profit, treasury, inventory, inventoryCosts, costs };

  // ── Order KPIs: count(where) with the drill-down's own filter ──
  const qs = (o: Record<string, string>) => {
    const s = new URLSearchParams(o).toString();
    return s ? `?${s}` : "";
  };
  const kpiWhere = async (filter: OrderFilter): Promise<{ where: Prisma.OrderWhereInput; href: string }> => {
    const period: Record<string, string> = (PERIOD_FILTERS as readonly string[]).includes(filter) ? { from: range.from, to: range.to } : {};
    if (company) {
      const where = await orderListFilter(db, actor, { status: filter, department: dept ?? undefined, workTypes, ...period });
      return { where, href: `/orders${qs({ ...(filter !== "all" ? { status: filter } : {}), ...(dept ? { department: dept } : {}), ...(workType ? { work: workType } : {}), ...period })}` };
    }
    const grant = workType ? { ...scope.grant!, workTypes: [workType] } : scope.grant!;
    const where = await departmentListFilter(db, grant, filter === "COMPLETED" ? "completed" : (filter as DepartmentOrderFilter), period);
    return { where, href: `/departments/${scope.key}/orders${qs({ filter: filter === "open" ? "open" : filter, ...(workType ? { work: workType } : {}), ...period })}` };
  };
  const kpiDefs = KPI_FILTERS.filter((k) => !k.costs || costs);
  const [totalDef, ...defs] = await Promise.all([kpiWhere("all"), ...kpiDefs.map((k) => kpiWhere(k.key))]);
  const counts = await Promise.all([db.order.count({ where: totalDef!.where }), ...defs.map((d) => db.order.count({ where: d.where }))]);
  const kpis: Kpi[] = [
    { key: "total", label: "إجمالي الأوردرات (غير المحذوفة)", value: counts[0]!, basis: "current", href: totalDef!.href },
    ...kpiDefs.map((k, i) => ({ key: k.key, label: k.label, value: counts[i + 1]!, basis: (PERIOD_FILTERS as readonly string[]).includes(k.key) ? ("period" as const) : ("current" as const), href: defs[i]!.href, ...(k.tone ? { tone: k.tone } : {}) })),
  ];

  // ── Items, workload and production (one unit at a time) ──
  const itemScope = itemScopeSql(actor, scope, workTypes);
  const between = Prisma.sql`BETWEEN ${dateFromString(range.from)}::date AND ${dateFromString(range.to)}::date`;
  const [openItems, finished, operations, delivered, placementHand, garmentHand] = await Promise.all([
    db.$queryRaw<{ id: string; quantity: number; service: string | null; unit: string; meters: string | null; ready: bigint; delivered: bigint; worked: bigint }[]>`
      SELECT g.id, g.quantity, g.service_type AS service, ${COUNT_UNIT_SQL} AS unit,
             CASE WHEN g.billable_length_mm IS NOT NULL THEN (g.billable_length_mm / 1000.0)::numeric(14,3)::text END AS meters,
             COALESCE((SELECT SUM(r.quantity) FROM production_ready r WHERE r.order_group_id = g.id AND r.voided_at IS NULL), 0) AS ready,
             COALESCE((SELECT SUM(d.quantity) FROM deliveries d WHERE d.order_group_id = g.id AND d.voided_at IS NULL), 0) AS delivered,
             COALESCE((SELECT MAX(x.s) FROM (SELECT SUM(p.quantity) AS s FROM production_stage_progress p WHERE p.order_group_id = g.id AND p.voided_at IS NULL GROUP BY p.operation) x), 0) AS worked
      FROM order_groups g JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope}`,
    db.$queryRaw<{ unit: string; qty: bigint }[]>`
      SELECT ${COUNT_UNIT_SQL} AS unit, SUM(r.quantity) AS qty FROM production_ready r JOIN order_groups g ON g.id = r.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE r.voided_at IS NULL AND r.ready_date ${between} AND o.status <> 'CANCELLED' AND ${itemScope} GROUP BY 1`,
    db.$queryRaw<{ unit: string; qty: bigint }[]>`
      SELECT ${COUNT_UNIT_SQL} AS unit, SUM(p.quantity) AS qty FROM production_stage_progress p JOIN order_groups g ON g.id = p.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE p.voided_at IS NULL AND p.work_date ${between} AND o.status <> 'CANCELLED' AND ${itemScope} GROUP BY 1`,
    db.$queryRaw<{ unit: string; qty: bigint }[]>`
      SELECT ${COUNT_UNIT_SQL} AS unit, SUM(d.quantity) AS qty FROM deliveries d JOIN order_groups g ON g.id = d.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE d.voided_at IS NULL AND d.delivered_at ${between} AND ${itemScope} GROUP BY 1`,
    db.$queryRaw<{ qty: bigint | null }[]>`
      SELECT SUM(h.quantity) AS qty FROM placement_handovers h JOIN order_groups g ON g.id = h.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE h.voided_at IS NULL AND h.handed_at ${between} AND ${itemScope}`,
    db.$queryRaw<{ qty: bigint | null }[]>`
      SELECT SUM(h.quantity) AS qty FROM item_handovers h JOIN item_dependencies dep ON dep.id = h.dependency_id JOIN order_groups g ON g.id = dep.source_group_id JOIN orders o ON o.id = g.order_id
      WHERE h.voided_at IS NULL AND h.handed_at ${between} AND ${itemScope}`,
  ]);
  const items = { open: openItems.length, notStarted: 0, inProduction: 0, ready: 0, delivered: 0 };
  const pending: { unit: string; qty: number }[] = [];
  const readyWaiting: { unit: string; qty: number }[] = [];
  const services = new Map<string, ServiceRow & { metersMilli: bigint }>();
  for (const it of openItems) {
    const ready = Number(it.ready), dlv = Number(it.delivered), worked = Number(it.worked);
    if (dlv >= it.quantity) items.delivered += 1;
    else if (ready >= it.quantity) items.ready += 1;
    else if (worked > 0 || ready > 0 || dlv > 0) items.inProduction += 1;
    else items.notStarted += 1;
    pending.push({ unit: it.unit, qty: Math.max(0, it.quantity - ready) });
    readyWaiting.push({ unit: it.unit, qty: Math.max(0, ready - dlv) });
    const key = `${it.service ?? "LEGACY"}|${it.unit}`;
    const s = services.get(key) ?? { service: it.service ?? "LEGACY", label: it.service && it.service in SERVICE_CONFIG ? SERVICE_CONFIG[it.service as ServiceType].label : "بنود قديمة", unit: it.unit, unitLabel: countUnitLabel(it.unit), items: 0, ordered: 0, ready: 0, delivered: 0, pending: 0, meters: null, metersMilli: 0n };
    s.items += 1;
    s.ordered += it.quantity;
    s.ready += Math.min(ready, it.quantity);
    s.delivered += Math.min(dlv, it.quantity);
    s.pending += Math.max(0, it.quantity - ready);
    if (it.meters) s.metersMilli += BigInt(Math.round(Number(it.meters) * 1000));
    services.set(key, s);
  }
  const serviceRows: ServiceRow[] = [...services.values()]
    .map(({ metersMilli, ...s }) => ({ ...s, meters: metersMilli > 0n ? (Number(metersMilli) / 1000).toFixed(3).replace(/\.?0+$/, "") : null }))
    .sort((a, b) => b.pending - a.pending);

  // ── Attention: open orders overdue or due within 3 days ──
  const soon = new Date(dateFromString(today).getTime() + 3 * 86_400_000);
  const openDef = defs[kpiDefs.findIndex((k) => k.key === "open")]!;
  const attentionRows = await db.order.findMany({
    where: { AND: [openDef.where, { deliveryDate: { lte: soon } }] },
    orderBy: [{ deliveryDate: "asc" }, { number: "asc" }],
    take: 8,
    select: { id: true, number: true, title: true, deliveryDate: true, customer: { select: { name: true } } },
  });
  const attention = attentionRows.map((o) => ({
    id: o.id,
    number: o.number,
    title: o.title,
    customer: o.customer.name,
    deliveryDate: dateToString(o.deliveryDate),
    overdue: dateToString(o.deliveryDate) < today,
    href: company ? `/orders/${o.id}` : `/departments/${scope.key}/orders/${o.id}`,
  }));

  // ── Department detail panels ──
  const department = dept ? await departmentPanels(db, actor, scope, itemScope, workTypes, range) : null;

  // ── Money ──
  const finance = company ? await financeSection(db, actor, { scope, range, today, profit, treasury, isAll }) : null;

  // ── Inventory (overall view) ──
  const inv = inventory && isAll ? await inventorySection(db, actor, inventoryCosts) : null;

  // ── Department comparison (overall view) ──
  const departments = isAll && company ? await departmentRows(db, actor, scopes, itemScope, range, finance?.profitability ?? null, today) : null;

  // ── Alerts ──
  const alerts: Alert[] = [];
  const k = (key: string) => kpis.find((x) => x.key === key);
  if ((k("overdue")?.value ?? 0) > 0) alerts.push({ key: "overdue", level: "danger", text: `${k("overdue")!.value} أوردر متأخر عن ميعاد التسليم`, href: k("overdue")!.href });
  for (const n of finance?.negativeAccounts ?? []) alerts.push({ key: `neg-${n.id}`, level: "danger", text: `رصيد «${n.name}» بالسالب (${n.balance} ج.م) — راجع الحركات`, href: n.href });
  if ((k("materials")?.value ?? 0) > 0) alerts.push({ key: "materials", level: "warning", text: `${k("materials")!.value} أوردر مستني خامات`, href: k("materials")!.href });
  if ((k("cost-review")?.value ?? 0) > 0) alerts.push({ key: "cost-review", level: "warning", text: `${k("cost-review")!.value} أوردر تكاليفه محتاجة مراجعة`, href: k("cost-review")!.href });
  for (const u of finance?.unresolved ?? []) if (u.count > 0) alerts.push({ key: `unresolved-${u.key}`, level: "warning", text: `${u.label}: ${u.count}`, href: u.href });
  if (inv && inv.low.length > 0) alerts.push({ key: "low-stock", level: "info", text: `${inv.low.length} صنف تحت الحد الأدنى في المخزن`, href: "/inventory?low=1" });

  const strip = ({ grant, ...s }: DashboardScope) => {
    void grant;
    return s;
  };
  return {
    today,
    range,
    scope: strip(scope),
    scopes: scopes.map(strip),
    workTypes: allowedWork.map((t) => ({ key: t, label: SERVICE_CONFIG[t].label })),
    workType,
    access,
    orders: { kpis, items, workload: { pending: byUnit(pending), readyNotDelivered: byUnit(readyWaiting) }, services: serviceRows, attention },
    production: { finished: byUnit(finished), operations: byUnit(operations), delivered: byUnit(delivered), placementHandovers: Number(placementHand[0]?.qty ?? 0), garmentHandovers: Number(garmentHand[0]?.qty ?? 0) },
    department: department ? { ...department, money: memberMoney ? await memberMoneyPanel(db, scope, range) : null } : null,
    finance,
    inventory: inv,
    departments,
    alerts,
  };
}

// ───────────────────────────── Department panels ─────────────────────────────

async function departmentPanels(db: DbClient, actor: Actor, scope: DashboardScope, itemScope: Prisma.Sql, workTypes: readonly string[], range: DashboardRange) {
  void range;
  const [stages, placements, sizes, garments, reqRows] = await Promise.all([
    // Current workflow stage of each open item: the first stage not completed.
    db.$queryRaw<{ label: string; items: bigint }[]>`
      SELECT COALESCE(cur.label, 'خلصت كل المراحل') AS label, COUNT(*) AS items FROM order_groups g JOIN orders o ON o.id = g.order_id
      LEFT JOIN LATERAL (SELECT s.label FROM item_workflow_stages s WHERE s.order_group_id = g.id AND s.status <> 'COMPLETED' ORDER BY s.position LIMIT 1) cur ON TRUE
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND EXISTS (SELECT 1 FROM item_workflow_stages s2 WHERE s2.order_group_id = g.id) AND ${itemScope}
      GROUP BY 1 ORDER BY 2 DESC`,
    // Placement progress («الأماكن»): pieces required per placement vs produced vs handed over.
    db.$queryRaw<{ label: string; required: bigint; produced: bigint; handed: bigint }[]>`
      SELECT pl.label,
             SUM(COALESCE(pl.quantity, g.quantity)) AS required,
             SUM(COALESCE((SELECT SUM(p.quantity) FROM production_stage_progress p WHERE p.placement_id = pl.id AND p.voided_at IS NULL), 0)) AS produced,
             SUM(COALESCE((SELECT SUM(h.quantity) FROM placement_handovers h WHERE h.placement_id = pl.id AND h.voided_at IS NULL), 0)) AS handed
      FROM order_item_placements pl JOIN order_groups g ON g.id = pl.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope}
      GROUP BY pl.label ORDER BY 2 DESC LIMIT 12`,
    // Sizes still to produce (open items with a size breakdown).
    db.$queryRaw<{ label: string; ordered: bigint; ready: bigint }[]>`
      SELECT sz.label, SUM(sz.quantity) AS ordered,
             SUM(COALESCE((SELECT SUM(r.quantity) FROM production_ready r WHERE r.order_group_size_id = sz.id AND r.voided_at IS NULL), 0)) AS ready
      FROM order_group_sizes sz JOIN order_groups g ON g.id = sz.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope}
      GROUP BY sz.label ORDER BY MIN(sz.position)`,
    // Manufactured garments handed to decoration items (manufacturing → embroidery / printing).
    db.$queryRaw<{ sources: bigint; pieces: bigint | null; handed: bigint | null }[]>`
      SELECT COUNT(DISTINCT dep.source_group_id) AS sources,
             SUM(dg.quantity) AS pieces,
             SUM(COALESCE((SELECT SUM(h.quantity) FROM item_handovers h WHERE h.dependency_id = dep.id AND h.voided_at IS NULL), 0)) AS handed
      FROM item_dependencies dep JOIN order_groups g ON g.id = dep.source_group_id JOIN order_groups dg ON dg.id = dep.dependent_group_id JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope}`,
    db.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM material_requirements r JOIN order_groups g ON g.id = r.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE r.status = 'OPEN' AND o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope}`,
  ]);
  void workTypes;
  void actor;
  const reqIds = reqRows.map((r) => r.id);
  const requirements: NonNullable<Dashboard["department"]>["requirements"] = [];
  if (reqIds.length > 0) {
    const [nums, reqs] = await Promise.all([
      requirementNumbers(db, reqIds),
      db.materialRequirement.findMany({ where: { id: { in: reqIds } }, select: { id: true, productId: true, sizeLabel: true, orderId: true, product: { select: { name: true, unit: true } }, order: { select: { number: true } } } }),
    ]);
    const balances = await db.stockBalance.findMany({ where: { productId: { in: [...new Set(reqs.map((r) => r.productId))] } } });
    const milli = (v: bigint) => (Number(v) / 1000).toString();
    for (const r of reqs) {
      const n = nums.get(r.id)!;
      if (n.consumed >= n.required) continue;
      const b = balances.find((x) => x.productId === r.productId && x.sizeLabel === r.sizeLabel);
      const free = b ? BigInt(Math.round(Number(b.onHand) * 1000)) - BigInt(Math.round(Number(b.reserved) * 1000)) : 0n;
      requirements.push({
        product: r.sizeLabel ? `${r.product.name} — ${r.sizeLabel}` : r.product.name,
        unit: r.product.unit,
        unitLabel: unitLabel(r.product.unit),
        required: milli(n.required),
        reserved: milli(n.reserved),
        consumed: milli(n.consumed),
        toProcure: milli(n.toProcure),
        availableNow: milli(free > 0n ? free : 0n),
        order: `#${String(r.order.number).padStart(4, "0")}`,
        href: scope.mode === "company" ? `/orders/${r.orderId}` : `/departments/${scope.key}/orders/${r.orderId}`,
      });
    }
  }
  const g = garments[0];
  return {
    stages: stages.map((s) => ({ label: s.label, items: Number(s.items) })),
    placements: placements.map((p) => ({ label: p.label, required: Number(p.required), produced: Number(p.produced), handedOver: Number(p.handed) })),
    sizes: sizes.map((s) => ({ label: s.label, ordered: Number(s.ordered), ready: Number(s.ready), pending: Math.max(0, Number(s.ordered) - Number(s.ready)) })).filter((s) => s.ordered > 0),
    garments: g && Number(g.sources) > 0 ? { sourceItems: Number(g.sources), dependentPieces: Number(g.pieces ?? 0), handedOver: Number(g.handed ?? 0) } : null,
    requirements: requirements.slice(0, 20),
  };
}

/**
 * A department member with the money switch: the department's priced WORK of
 * orders received in the period (item level, never the whole invoice) and,
 * with the collections switch, its allocated share of collections.
 */
async function memberMoneyPanel(db: DbClient, scope: DashboardScope, range: DashboardRange) {
  const grant = scope.grant!;
  const finances = await loadOrderFinances(db, { AND: [departmentMoneyOrderWhere(grant.departmentId, grant.includeHidden), { status: { not: "CANCELLED" }, receivedDate: { gte: dateFromString(range.from), lte: dateFromString(range.to) } }] });
  const s = summarizeBucket(finances, grant.departmentId);
  return {
    workValue: money(s.workValue),
    collected: grant.canViewCollections ? money(s.collected) : null,
    outstanding: grant.canViewCollections ? money(s.outstanding) : null,
    unreliableItems: s.unreliableItems,
  };
}

// ───────────────────────────── Finance ─────────────────────────────

async function financeSection(
  db: DbClient,
  actor: Actor,
  o: { scope: DashboardScope; range: DashboardRange; today: string; profit: boolean; treasury: boolean; isAll: boolean },
): Promise<Dashboard["finance"]> {
  const { range, profit, treasury, isAll, scope } = o;
  const prices = hasPermission(actor, "orders:view-prices");
  const summary = hasPermission(actor, "finance:view-summary");
  if (!profit && !treasury && !(prices && summary)) return null;
  const rq = new URLSearchParams({ period: "custom", from: range.from, to: range.to }).toString();
  const kpis: MoneyKpi[] = [];
  const unresolved: { key: string; label: string; count: number; href: string }[] = [];

  const months = monthsEndingAt(o.today, 6);
  const [invoiced, prof, trend, tr, cash, receivables, overdue, payables, credit, unposted, unallocated] = await Promise.all([
    prices && (summary || profit) && isAll
      ? db.order.aggregate({ where: { AND: [orderScope(actor), { archivedAt: null, status: { not: "CANCELLED" }, receivedDate: { gte: dateFromString(range.from), lte: dateFromString(range.to) } }] }, _sum: { totalPrice: true }, _count: { _all: true } })
      : null,
    profit ? getDepartmentProfitability(db, actor, range) : null,
    profit ? Promise.all(months.map((m) => getDepartmentProfitability(db, actor, m, { balances: false }))) : null,
    treasury && isAll ? getTreasuryOverview(db, actor, range) : null,
    treasury && isAll ? Promise.all(months.map((m) => treasuryPeriodFlows(db, m))) : null,
    hasPermission(actor, "finance:reports") && isAll ? getReceivables(db, actor) : null,
    prices && hasPermission(actor, "payments:view") && isAll ? listOverdueReceivables(db, actor) : null,
    hasPermission(actor, "suppliers:view-balances") && isAll ? supplierTotals(db) : null,
    can(actor, "customers:view-balances", "finance:reports") && isAll ? totalCustomerCredit(db) : null,
    can(actor, "costs:close", "finance:reports") && isAll ? listUnpostedInventorySources(db) : null,
    can(actor, "allocations:configure", "finance:reports") && isAll ? listUnallocatedExpenses(db, range) : null,
  ]);

  const line = !isAll && prof ? prof.departments.find((d) => d.departmentId === scope.key) ?? null : null;
  if (isAll && invoiced) kpis.push({ key: "invoiced", label: "مبيعات مفوترة (أوردرات اتستلمت في الفترة)", value: money(toCents(invoiced._sum.totalPrice)), basis: "period", href: `/orders?status=received&from=${range.from}&to=${range.to}`, note: `${invoiced._count._all} أوردر — قيمة الفواتير، مش فلوس اتحصّلت ولا إيراد معترف به` });
  if (line) kpis.push({ key: "invoiced", label: "مبيعات القسم المفوترة (بنود القسم)", value: line.invoicedRevenue, basis: "period", href: `/accounts/departments?${rq}`, note: "قيمة بنود القسم بس — مش إجمالي الفاتورة" });
  if (prof) {
    const c = isAll ? prof.company : null;
    const src = line ?? null;
    const rev = c ? c.revenue : src?.revenue ?? "0.00";
    const dc = c ? c.directCosts : src?.directCosts ?? "0.00";
    const gp = c ? c.grossProfit : src?.grossProfit ?? "0.00";
    const href = `/accounts/departments?${rq}`;
    kpis.push({ key: "revenue", label: "إيراد معترف به (تسليم كامل)", value: rev, basis: "period", href, note: "بيتحسب لما الأوردر يتسلم كله — التسليم الجزئي مش إيراد" });
    kpis.push({ key: "directCosts", label: "تكاليف مباشرة فعلية", value: dc, basis: "period", href });
    kpis.push({ key: "grossProfit", label: "مجمل الربح", value: gp, basis: "period", href, tone: toCents(gp) < 0n ? "danger" : undefined });
    const margin = c ? (toCents(c.revenue) === 0n ? null : ((Number(toCents(c.grossProfit)) / Number(toCents(c.revenue))) * 100).toFixed(2)) : src?.margin ?? null;
    kpis.push({ key: "margin", label: "هامش مجمل الربح", value: margin === null ? "—" : `${margin}%`, basis: "period", href });
    if (c) {
      kpis.push({ key: "fixed", label: "تكاليف ثابتة", value: c.fixedCosts, basis: "period", href: `/accounts/budget` });
      kpis.push({ key: "operating", label: "مصاريف تشغيل إضافية", value: c.operatingExpenses, basis: "period", href: `/accounts/expenses?${rq}` });
      kpis.push({ key: "net", label: "صافي النتيجة الإدارية", value: c.netResult, basis: "period", href, tone: toCents(c.netResult) < 0n ? "danger" : undefined, note: toCents(c.capitalPurchases) > 0n ? `مشتريات معدات ${c.capitalPurchases} ج.م مش داخلة (أصول — من غير إهلاك)` : undefined });
    } else if (src) {
      kpis.push({ key: "deptExpenses", label: "مصاريف القسم + الثابتة", value: money(toCents(src.directExpenses) + toCents(src.fixedCosts)), basis: "period", href });
      kpis.push({ key: "allocated", label: "مصاريف عامة موزعة على القسم", value: src.allocatedExpenses, basis: "period", href });
      kpis.push({ key: "net", label: "صافي نتيجة القسم", value: src.netResult, basis: "period", href, tone: toCents(src.netResult) < 0n ? "danger" : undefined });
    }
  }
  const negativeAccounts: { id: string; name: string; balance: string; href: string }[] = [];
  if (tr) {
    kpis.push({ key: "cash", label: "الفلوس المتاحة (خزنة + بنوك + محافظ)", value: tr.total ?? "غير مكتمل", basis: "current", href: "/treasury", note: tr.complete ? "رصيد فعلي — مش شامل اللي عند العملاء" : "فيه دفعات لسه مش متحدد حسابها — مش رصيد نهائي", tone: tr.total && toCents(tr.total) < 0n ? "danger" : undefined });
    kpis.push({ key: "cashIn", label: "فلوس دخلت في الفترة", value: tr.period.receipts, basis: "period", href: `/treasury/ledger?from=${range.from}&to=${range.to}` });
    kpis.push({ key: "cashOut", label: "فلوس خرجت في الفترة", value: tr.period.payments, basis: "period", href: `/treasury/ledger?from=${range.from}&to=${range.to}` });
    for (const a of tr.accounts) if (toCents(a.balance) < 0n) negativeAccounts.push({ id: a.id, name: a.name, balance: a.balance, href: `/treasury/ledger?accountId=${a.id}` });
    if (tr.unattributed.length > 0) unresolved.push({ key: "unattributed", label: "دفعات من غير حساب خزنة", count: tr.unattributed.length, href: "/treasury#unattributed" });
  }
  if (receivables) {
    kpis.push({ key: "receivables", label: "لينا عند العملاء", value: receivables.total, basis: "current", href: "/accounts/receivables", note: `${receivables.orderCount} أوردر — مش فلوس في الخزنة` });
    if (receivables.needsDecision.length > 0) unresolved.push({ key: "needs-decision", label: "فلوس عملاء محتاجة قرار (زيادة أو أوردر ملغي)", count: receivables.needsDecision.length, href: "/accounts/receivables" });
  }
  if (overdue) kpis.push({ key: "overdue", label: `متأخر تحصيله (أكتر من 10 أيام بعد التسليم)`, value: money(overdue.reduce((s, r) => s + toCents(r.remaining), 0n)), basis: "current", href: "/orders/overdue-payments", note: `${overdue.length} أوردر`, tone: overdue.length > 0 ? "danger" : undefined });
  if (payables) {
    let owed = 0n, cr = 0n;
    for (const t of payables.values()) {
      owed += t.balance;
      cr += t.credit;
    }
    kpis.push({ key: "payables", label: "علينا للموردين", value: money(owed), basis: "current", href: "/accounts/payables", note: "التزام — مبيخصمش من الخزنة غير لما يتدفع" });
    if (cr > 0n) kpis.push({ key: "supplierCredit", label: "رصيد دائن لينا عند موردين", value: money(cr), basis: "current", href: "/suppliers" });
  }
  if (credit !== null && credit > 0n) kpis.push({ key: "customerCredit", label: "رصيد دائن للعملاء عندنا", value: money(credit), basis: "current", href: "/customers" });
  if (unposted) unresolved.push({ key: "unposted", label: "حركات مخزن تكلفتها مش متسجلة", count: unposted.length, href: "/accounts/close" });
  if (unallocated) unresolved.push({ key: "unallocated-expenses", label: "مصاريف عامة في الفترة لسه متوزعتش على الأقسام", count: unallocated.length, href: `/accounts/departments?${rq}` });

  return {
    kpis,
    provisional: prof && isAll ? { recognised: prof.company.ordersRecognised, provisional: prof.company.ordersProvisional } : line ? { recognised: line.ordersRecognised, provisional: line.ordersRecognised - line.ordersCostsClosed } : null,
    profitability: prof,
    negativeAccounts,
    unresolved,
    trend: trend
      ? trend.map((t, i) => {
          if (isAll) return { month: months[i]!.month, revenue: t.company.revenue, directCosts: t.company.directCosts, grossProfit: t.company.grossProfit, netResult: t.company.netResult };
          const l = t.departments.find((d) => d.departmentId === scope.key);
          return { month: months[i]!.month, revenue: l?.revenue ?? "0.00", directCosts: l?.directCosts ?? "0.00", grossProfit: l?.grossProfit ?? "0.00", netResult: l?.netResult ?? "0.00" };
        })
      : null,
    cash: cash ? cash.map((c, i) => ({ month: months[i]!.month, receipts: money(toCents(c.receipts) + toCents(c.supplierRefunds)), payments: money(toCents(c.payments) + toCents(c.customerRefunds)) })) : null,
  };
}

// ───────────────────────────── Inventory ─────────────────────────────

async function inventorySection(db: DbClient, actor: Actor, costs: boolean): Promise<Dashboard["inventory"]> {
  const [products, reqs, procs, moves] = await Promise.all([listProducts(db, actor), listOpenRequirements(db, actor), listProcurements(db, actor, { open: true }), listMovements(db, actor, { page: 1 })]);
  const milli = (s: string) => BigInt(Math.round(Number(s) * 1000));
  const show = (v: bigint) => (Number(v) / 1000).toString();
  const stock = new Map<string, { onHand: bigint; reserved: bigint; available: bigint }>();
  let outOfStock = 0;
  let value = 0n;
  let unknown = 0;
  for (const p of products) {
    const s = stock.get(p.unit) ?? { onHand: 0n, reserved: 0n, available: 0n };
    s.onHand += milli(p.onHand);
    s.reserved += milli(p.reserved);
    s.available += milli(p.available);
    stock.set(p.unit, s);
    if (milli(p.onHand) <= 0n && p.availability === "STOCK") outOfStock += 1;
    if (costs && p.value) value += toCents(p.value);
  }
  if (costs) unknown = await db.stockBalance.count({ where: { avgCost: null, onHand: { gt: 0 }, product: { isActive: true } } });
  const toProcure = new Map<string, bigint>();
  let openReq = 0;
  for (const r of reqs) {
    openReq += 1;
    const t = milli(r.toProcure);
    if (t > 0n) toProcure.set(r.product.unit, (toProcure.get(r.product.unit) ?? 0n) + t);
  }
  return {
    products: products.length,
    stock: [...stock.entries()].filter(([, s]) => s.onHand !== 0n || s.reserved !== 0n).map(([unit, s]) => ({ unit, label: unitLabel(unit), onHand: show(s.onHand), reserved: show(s.reserved), available: show(s.available) })),
    low: products.filter((p) => p.low).slice(0, 8).map((p) => ({ id: p.id, name: p.name, available: p.available, minStock: p.minStock, unitLabel: unitLabel(p.unit) })),
    outOfStock,
    openRequirements: openReq,
    toProcure: [...toProcure.entries()].map(([unit, q]) => ({ unit, label: unitLabel(unit), qty: show(q) })),
    procurements: { ordered: procs.filter((p) => p.status === "ORDERED").length, partial: procs.filter((p) => p.status === "PARTIAL").length },
    recentMovements: moves.items.slice(0, 6).map((m) => ({ id: m.id, date: m.date, type: m.type, product: m.product.name, quantity: m.quantity, unitLabel: unitLabel(m.unit) })),
    valuation: costs ? money(value) : null,
    unknownCostProducts: costs ? unknown : null,
  };
}

// ───────────────────────────── Department comparison ─────────────────────────────

async function departmentRows(db: DbClient, actor: Actor, scopes: DashboardScope[], itemScope: Prisma.Sql, range: DashboardRange, prof: DepartmentProfitability | null, today: string): Promise<Dashboard["departments"]> {
  const between = Prisma.sql`BETWEEN ${dateFromString(range.from)}::date AND ${dateFromString(range.to)}::date`;
  const todayD = dateFromString(today);
  const [ops, pend, made] = await Promise.all([
    db.$queryRaw<{ dept: string | null; orders: bigint; items: bigint; delayed: bigint }[]>`
      SELECT g.department_id AS dept, COUNT(DISTINCT o.id) AS orders, COUNT(*) AS items,
             COUNT(DISTINCT o.id) FILTER (WHERE o.delivery_date < ${todayD}::date) AS delayed
      FROM order_groups g JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope} GROUP BY 1`,
    db.$queryRaw<{ dept: string | null; unit: string; qty: bigint }[]>`
      SELECT g.department_id AS dept, ${COUNT_UNIT_SQL} AS unit,
             SUM(GREATEST(g.quantity - COALESCE((SELECT SUM(r.quantity) FROM production_ready r WHERE r.order_group_id = g.id AND r.voided_at IS NULL), 0), 0)) AS qty
      FROM order_groups g JOIN orders o ON o.id = g.order_id
      WHERE o.status IN ('NEW', 'IN_PROGRESS') AND ${itemScope} GROUP BY 1, 2`,
    db.$queryRaw<{ dept: string | null; unit: string; qty: bigint }[]>`
      SELECT g.department_id AS dept, ${COUNT_UNIT_SQL} AS unit, SUM(r.quantity) AS qty
      FROM production_ready r JOIN order_groups g ON g.id = r.order_group_id JOIN orders o ON o.id = g.order_id
      WHERE r.voided_at IS NULL AND r.ready_date ${between} AND o.status <> 'CANCELLED' AND ${itemScope} GROUP BY 1, 2`,
  ]);
  void actor;
  const rq = new URLSearchParams({ period: "custom", from: range.from, to: range.to }).toString();
  const rows: DepartmentPerformance[] = scopes
    .filter((s) => s.key !== "all")
    .map((s) => {
      const op = ops.find((x) => x.dept === s.key);
      const line = prof?.departments.find((d) => d.departmentId === s.key);
      return {
        departmentId: s.key,
        name: s.name,
        legacy: s.legacy,
        openOrders: Number(op?.orders ?? 0),
        openItems: Number(op?.items ?? 0),
        delayedOrders: Number(op?.delayed ?? 0),
        pending: byUnit(pend.filter((p) => p.dept === s.key)),
        producedInPeriod: byUnit(made.filter((p) => p.dept === s.key)),
        money: line ? { invoiced: line.invoicedRevenue, revenue: line.revenue, directCosts: line.directCosts, grossProfit: line.grossProfit, margin: line.margin, directExpenses: line.directExpenses, fixedCosts: line.fixedCosts, allocatedExpenses: line.allocatedExpenses, netResult: line.netResult, ordersRecognised: line.ordersRecognised, ordersCostsClosed: line.ordersCostsClosed } : null,
        href: `/dashboard?scope=${s.key}${rangeParams(range).range ? `&${new URLSearchParams(rangeParams(range)).toString()}` : ""}`,
      };
    });
  // Items with no department (older orders): shown, never dropped.
  const none = ops.find((x) => x.dept === null);
  if (none) rows.push({ departmentId: null, name: "بنود من غير قسم", legacy: true, openOrders: Number(none.orders), openItems: Number(none.items), delayedOrders: Number(none.delayed), pending: byUnit(pend.filter((p) => p.dept === null)), producedInPeriod: byUnit(made.filter((p) => p.dept === null)), money: null, href: `/orders?status=open` });
  void rq;
  return { rows, reconciles: prof?.reconciles ?? null, unallocated: prof?.unallocated ?? null };
}

export { DEPARTMENT_KIND_LABELS };
