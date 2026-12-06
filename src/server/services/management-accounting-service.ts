import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, monthRange } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { UNALLOCATED } from "@/lib/finance/allocation";
import { percentToBasisPoints, percent2, splitExact } from "@/lib/finance/exact-split";
import { centsToDecimalString, formatMoney, MAX_CENTS, parseMoney, toCents, type Cents } from "@/lib/money";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { loadOrderFinances } from "./department-finance";
import { laborCostByOrderItems } from "./labor-service";
import { assertPeriodOpen } from "./period-lock";

/**
 * Management accounting (Phase 3): department profitability, general expense
 * allocation, fixed costs & monthly budget. Management figures — NOT statutory
 * statements. Everything is derived from the existing records; the only
 * stored results are explicit allocation SNAPSHOTS and budget lines.
 *
 * Recognition (default management policy, same as the monthly closing):
 *  an order's revenue and ALL its direct costs belong to the period of its last
 *  valid physical delivery (status COMPLETED). Partial deliveries are not
 *  revenue (no reliable partial attribution); open work is work in progress.
 */

const money = (c: Cents) => centsToDecimalString(c);

export const ALLOCATION_METHODS = ["EQUAL", "PERCENT", "REVENUE", "DIRECT_COST", "MANUAL"] as const;
export type AllocationMethod = (typeof ALLOCATION_METHODS)[number];
export const ALLOCATION_METHOD_LABELS: Record<AllocationMethod, string> = {
  EQUAL: "بالتساوي على الأقسام النشطة",
  PERCENT: "بنسب ثابتة متحددة",
  REVENUE: "حسب إيراد القسم في الشهر",
  DIRECT_COST: "حسب التكاليف المباشرة للقسم في الشهر",
  MANUAL: "يدوي (مبلغ لكل قسم)",
};

type Range = { from: string; to: string };

// ───────────────────────────── Department profitability ─────────────────────────────

export type DepartmentLine = {
  departmentId: string;
  name: string;
  legacy: boolean;
  invoicedRevenue: Cents;
  revenue: Cents;
  directCosts: Cents;
  grossProfit: Cents;
  directExpenses: Cents;
  fixedCosts: Cents;
  allocatedExpenses: Cents;
  netResult: Cents;
  ordersRecognised: number;
  ordersCostsClosed: number;
  receivables: Cents;
  payables: Cents;
};

export type DepartmentProfitability = {
  range: Range;
  policy: string;
  departments: (Omit<DepartmentLine, Exclude<keyof DepartmentLine, "departmentId" | "name" | "legacy" | "ordersRecognised" | "ordersCostsClosed">> & Record<"invoicedRevenue" | "revenue" | "directCosts" | "grossProfit" | "directExpenses" | "fixedCosts" | "allocatedExpenses" | "netResult" | "receivables" | "payables", string> & { margin: string | null })[];
  /** Amounts that belong to no department (shown, never hidden or spread silently). */
  unallocated: { revenue: string; directCosts: string; labor: string; generalExpenses: string; fixedCosts: string };
  company: {
    revenue: string; directCosts: string; grossProfit: string; operatingExpenses: string; fixedCosts: string; netResult: string; capitalPurchases: string;
    /** Orders recognised in the period (delivery-based) and how many of them still have open costs (provisional result). */
    ordersRecognised: number; ordersProvisional: number;
  };
  /** Σ departments + unallocated = company, line by line (must all be true). */
  reconciles: { revenue: boolean; directCosts: boolean; expenses: boolean; net: boolean };
};

function canSeeDepartments(actor: Actor) {
  if (!hasPermission(actor, "finance:reports")) assertPermission(actor, "finance:department-profit");
}

/**
 * Profit per department for a period. Revenue by ITEM department (the
 * existing value attribution); direct costs by item / department / explicit
 * shared-cost allocation; expenses by owner department or explicit allocation
 * snapshot. Anything without a legitimate attribution stays «غير موزع».
 */
export async function getDepartmentProfitability(db: DbClient, actor: Actor, range: Range, opts: { balances?: boolean } = {}): Promise<DepartmentProfitability> {
  canSeeDepartments(actor);
  const from = dateFromString(range.from);
  const to = dateFromString(range.to);
  const departments = await db.department.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, kind: true, isActive: true } });
  const lines = new Map<string, DepartmentLine>(
    departments.map((d) => [d.id, { departmentId: d.id, name: d.name, legacy: d.kind === null, invoicedRevenue: 0n, revenue: 0n, directCosts: 0n, grossProfit: 0n, directExpenses: 0n, fixedCosts: 0n, allocatedExpenses: 0n, netResult: 0n, ordersRecognised: 0, ordersCostsClosed: 0, receivables: 0n, payables: 0n }]),
  );
  const un = { revenue: 0n, directCosts: 0n, labor: 0n, generalExpenses: 0n, fixedCosts: 0n };

  // Recognised orders: completed, last valid delivery inside the period.
  const lastDeliveries = await db.delivery.groupBy({ by: ["orderId"], where: { voidedAt: null, order: { status: "COMPLETED", archivedAt: null } }, _max: { deliveredAt: true } });
  const recognisedIds = lastDeliveries.filter((d) => d._max.deliveredAt && d._max.deliveredAt >= from && d._max.deliveredAt <= to).map((d) => d.orderId);
  const [finances, invoiced, costs, labor, costStatus] = await Promise.all([
    loadOrderFinances(db, { id: { in: recognisedIds } }, { lean: true }),
    loadOrderFinances(db, { archivedAt: null, status: { not: "CANCELLED" }, receivedDate: { gte: from, lte: to } }, { lean: true }),
    db.orderCost.findMany({
      where: { orderId: { in: recognisedIds }, voidedAt: null, isDraft: false },
      select: { amount: true, departmentId: true, orderId: true, orderGroup: { select: { departmentId: true } }, allocations: { where: { voidedAt: null }, select: { departmentId: true, amount: true } } },
    }),
    // Labour is a direct cost: always included (as order totals only), so the result never depends on who looks.
    laborCostByOrderItems(db, recognisedIds),
    db.order.findMany({ where: { id: { in: recognisedIds } }, select: { id: true, costStatus: true } }),
  ]);
  const closed = new Set(costStatus.filter((o) => o.costStatus === "CLOSED").map((o) => o.id));
  const add = (deptId: string | null, field: "revenue" | "directCosts" | "invoicedRevenue", v: Cents) => {
    const line = deptId ? lines.get(deptId) : undefined;
    if (line) line[field] += v;
    else if (field !== "invoicedRevenue") un[field] += v;
  };
  const singleDept = new Map<string, string | null>();
  for (const f of finances) {
    const depts = [...f.buckets.keys()].filter((k) => k !== UNALLOCATED);
    singleDept.set(f.orderId, depts.length === 1 && !f.buckets.has(UNALLOCATED) ? depts[0]! : null);
    for (const [key, b] of f.buckets) add(key === UNALLOCATED ? null : key, "revenue", b.value);
    for (const d of depts) {
      lines.get(d)!.ordersRecognised += 1;
      if (closed.has(f.orderId)) lines.get(d)!.ordersCostsClosed += 1;
    }
  }
  for (const f of invoiced) for (const [key, b] of f.buckets) add(key === UNALLOCATED ? null : key, "invoicedRevenue", b.value);
  for (const c of costs) {
    const amount = toCents(c.amount);
    const dept = c.orderGroup?.departmentId ?? c.departmentId;
    if (dept) add(dept, "directCosts", amount);
    else if (c.allocations.length > 0) for (const a of c.allocations) add(a.departmentId, "directCosts", toCents(a.amount));
    else add(singleDept.get(c.orderId) ?? null, "directCosts", amount); // a one-department order owns its shared costs
  }
  // Labour: a single-department order owns all of it; otherwise each share goes to the department of the
  // ITEM the worker logged. Order-level labour of a multi-department order stays «غير موزع» (visible).
  const itemDept = new Map(
    (await db.orderGroup.findMany({ where: { orderId: { in: recognisedIds } }, select: { id: true, departmentId: true } })).map((g) => [g.id, g.departmentId]),
  );
  for (const [orderId, l] of labor) {
    const d = singleDept.get(orderId);
    for (const [itemId, cents] of l.byItem) {
      const dep = d ?? itemDept.get(itemId) ?? null;
      if (dep && lines.has(dep)) lines.get(dep)!.directCosts += cents;
      else un.labor += cents;
    }
    if (l.orderLevel === 0n) continue;
    if (d) lines.get(d)!.directCosts += l.orderLevel;
    else un.labor += l.orderLevel;
  }

  // Expenses of the period (capital purchases are kept out of operating results).
  const expenses = await db.generalExpense.findMany({
    where: { voidedAt: null, expenseDate: { gte: from, lte: to } },
    select: { amount: true, isFixed: true, isCapital: true, departmentId: true, allocations: { where: { voidedAt: null }, select: { departmentId: true, amount: true } } },
  });
  let operating = 0n, fixed = 0n, capital = 0n;
  for (const e of expenses) {
    const amount = toCents(e.amount);
    if (e.isCapital) { capital += amount; continue; }
    if (e.isFixed) fixed += amount; else operating += amount;
    if (e.departmentId && lines.has(e.departmentId)) {
      const l = lines.get(e.departmentId)!;
      if (e.isFixed) l.fixedCosts += amount; else l.directExpenses += amount;
    } else if (e.allocations.length > 0) {
      for (const a of e.allocations) lines.get(a.departmentId)!.allocatedExpenses += toCents(a.amount);
    } else if (e.isFixed) un.fixedCosts += amount;
    else un.generalExpenses += amount;
  }

  // Attributable balances: single-department orders' receivables; booked supplier costs tagged to a department.
  // (Current balances, not period figures: skipped when only the period result is needed, e.g. trends.)
  const withBalances = opts.balances !== false;
  const open = withBalances ? await loadOrderFinances(db, { archivedAt: null, status: { not: "CANCELLED" } }, { lean: true }) : [];
  for (const f of open) {
    const depts = [...f.buckets.keys()].filter((k) => k !== UNALLOCATED);
    if (depts.length !== 1 || f.buckets.has(UNALLOCATED)) continue;
    const owed = f.total - f.paid;
    if (owed > 0n) lines.get(depts[0]!)!.receivables += owed;
  }
  const unpaid = !withBalances ? [] : await db.$queryRaw<{ dept: string; owed: string }[]>`
    SELECT COALESCE(g.department_id, c.department_id) AS dept,
           SUM(c.amount - COALESCE((SELECT SUM(p.amount) FROM outgoing_payments p WHERE p.order_cost_id = c.id AND p.voided_at IS NULL), 0))::text AS owed
    FROM order_costs c LEFT JOIN order_groups g ON g.id = c.order_group_id
    WHERE c.voided_at IS NULL AND c.is_draft = false AND c.supplier_id IS NOT NULL AND COALESCE(g.department_id, c.department_id) IS NOT NULL
    GROUP BY 1`;
  for (const u of unpaid) if (lines.has(u.dept) && toCents(u.owed) > 0n) lines.get(u.dept)!.payables += toCents(u.owed);

  for (const l of lines.values()) {
    l.grossProfit = l.revenue - l.directCosts;
    l.netResult = l.grossProfit - l.directExpenses - l.fixedCosts - l.allocatedExpenses;
  }
  const all = [...lines.values()];
  const sum = (f: (l: DepartmentLine) => Cents) => all.reduce((s, l) => s + f(l), 0n);

  // Company totals computed independently from the records (not from the lines).
  const companyRevenue = finances.reduce((s, f) => s + [...f.buckets.values()].reduce((x, b) => x + b.value, 0n), 0n);
  const companyCosts = costs.reduce((s, c) => s + toCents(c.amount), 0n) + [...labor.values()].reduce((s, l) => s + l.orderLevel + [...l.byItem.values()].reduce((a, b) => a + b, 0n), 0n);
  const companyNet = companyRevenue - companyCosts - operating - fixed;
  const deptNet = sum((l) => l.netResult) + un.revenue - un.directCosts - un.labor - un.generalExpenses - un.fixedCosts;
  return {
    range,
    policy: "DELIVERY",
    departments: all
      .filter((l) => !l.legacy || l.revenue !== 0n || l.directCosts !== 0n || l.directExpenses !== 0n || l.fixedCosts !== 0n || l.allocatedExpenses !== 0n || l.invoicedRevenue !== 0n || departments.find((d) => d.id === l.departmentId)?.isActive)
      .map((l) => ({
        ...l,
        invoicedRevenue: money(l.invoicedRevenue), revenue: money(l.revenue), directCosts: money(l.directCosts), grossProfit: money(l.grossProfit), directExpenses: money(l.directExpenses),
        fixedCosts: money(l.fixedCosts), allocatedExpenses: money(l.allocatedExpenses), netResult: money(l.netResult), receivables: money(l.receivables), payables: money(l.payables),
        margin: percent2(l.grossProfit, l.revenue),
      })),
    unallocated: { revenue: money(un.revenue), directCosts: money(un.directCosts), labor: money(un.labor), generalExpenses: money(un.generalExpenses), fixedCosts: money(un.fixedCosts) },
    company: {
      revenue: money(companyRevenue), directCosts: money(companyCosts), grossProfit: money(companyRevenue - companyCosts), operatingExpenses: money(operating), fixedCosts: money(fixed), netResult: money(companyNet), capitalPurchases: money(capital),
      ordersRecognised: recognisedIds.length, ordersProvisional: recognisedIds.filter((id) => !closed.has(id)).length,
    },
    reconciles: {
      revenue: sum((l) => l.revenue) + un.revenue === companyRevenue,
      directCosts: sum((l) => l.directCosts) + un.directCosts + un.labor === companyCosts,
      expenses: sum((l) => l.directExpenses + l.fixedCosts + l.allocatedExpenses) + un.generalExpenses + un.fixedCosts === operating + fixed,
      net: deptNet === companyNet,
    },
  };
}

// ───────────────────────────── Settings & expense allocation ─────────────────────────────

const POLICY_KEY = "expense_allocation_policy";
export type AllocationPolicy = { method: Exclude<AllocationMethod, "MANUAL">; percents: Record<string, string> };
/** Proposed default until the owner chooses: by department revenue of the expense's month. */
export const DEFAULT_POLICY: AllocationPolicy = { method: "REVENUE", percents: {} };

export async function getAllocationPolicy(db: DbClient): Promise<AllocationPolicy & { configured: boolean }> {
  const row = await db.financeSetting.findUnique({ where: { key: POLICY_KEY } });
  return row ? { ...(row.value as AllocationPolicy), configured: true } : { ...DEFAULT_POLICY, configured: false };
}

export async function setAllocationPolicy(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "allocations:configure");
  const input = z.object({ method: z.enum(["EQUAL", "PERCENT", "REVENUE", "DIRECT_COST"]), percents: z.record(z.string(), z.string()).default({}) }).safeParse(payload);
  if (!input.success) throw new AppError("VALIDATION_ERROR", "اختار طريقة التوزيع", { fieldErrors: { method: ["اختار طريقة التوزيع"] } });
  if (input.data.method === "PERCENT") checkPercents(input.data.percents);
  return db.$transaction(async (tx) => {
    const before = await tx.financeSetting.findUnique({ where: { key: POLICY_KEY } });
    await tx.financeSetting.upsert({ where: { key: POLICY_KEY }, create: { key: POLICY_KEY, value: input.data, updatedById: actor.id }, update: { value: input.data, updatedById: actor.id } });
    // Never touches existing allocation snapshots (closed months keep theirs).
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.FINANCE_SETTING_CHANGED, entityType: "FinanceSetting", entityId: POLICY_KEY, metadata: { before: before?.value ?? null, after: input.data } });
  });
}

function checkPercents(percents: Record<string, string>): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const [dept, text] of Object.entries(percents)) {
    if (!text || text.trim() === "" || text.trim() === "0") continue;
    const bp = percentToBasisPoints(text);
    if (bp === null) throw new AppError("VALIDATION_ERROR", "النسبة لازم تكون رقم من 0 لـ 100 (لحد رقمين عشريين)", { fieldErrors: { [`percents.${dept}`]: ["نسبة غير صحيحة"] } });
    out.set(dept, bp);
  }
  const total = [...out.values()].reduce((s, b) => s + b, 0n);
  if (total !== 10000n) throw new AppError("VALIDATION_ERROR", `مجموع النسب ${Number(total) / 100}% — لازم يبقى 100% بالظبط`, { fieldErrors: { percents: ["المجموع لازم 100%"] } });
  return out;
}

const allocateBody = z.object({
  expenseId: z.uuid(),
  method: z.enum(ALLOCATION_METHODS),
  percents: z.record(z.string(), z.string()).optional(),
  manual: z.record(z.string(), z.string()).optional(),
});

/** Department weights for a method, from the expense's own month (reproducible: stored with the snapshot). */
async function weightsFor(db: DbClient, actor: Actor, method: AllocationMethod, month: Range, input: z.output<typeof allocateBody>, policy: AllocationPolicy) {
  const depts = await db.department.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true } });
  if (method === "EQUAL") return { depts, weights: depts.map(() => 1n), basis: { departments: depts.map((d) => d.id) } };
  if (method === "PERCENT") {
    const bp = checkPercents(input.percents ?? policy.percents);
    return { depts, weights: depts.map((d) => bp.get(d.id) ?? 0n), basis: { percents: Object.fromEntries([...bp].map(([k, v]) => [k, Number(v) / 100])) } };
  }
  if (method === "MANUAL") return { depts, weights: [], basis: { manual: input.manual ?? {} } };
  const report = await getDepartmentProfitability(db, actor, month);
  const pick = (id: string) => {
    const l = report.departments.find((x) => x.departmentId === id);
    const v = l ? toCents(method === "REVENUE" ? l.revenue : l.directCosts) : 0n;
    return v > 0n ? v : 0n;
  };
  return { depts, weights: depts.map((d) => pick(d.id)), basis: { month, by: method, values: Object.fromEntries(depts.map((d) => [d.id, money(pick(d.id))])) } };
}

/**
 * Allocates ONE general expense over departments and stores the snapshot
 * (Σ = the expense exactly; deterministic rounding). Re-allocating keeps the
 * previous snapshot (voided) — only while the expense's month is open. Moves
 * no money: the treasury effect is the expense PAYMENT, counted once.
 */
export async function allocateExpense(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "allocations:configure");
  const parsed = allocateBody.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اختار طريقة التوزيع", { fieldErrors: { method: ["اختار طريقة التوزيع"] } });
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM general_expenses WHERE id = ${input.expenseId}::uuid FOR UPDATE`;
    if (!rows[0]) throw new AppError("NOT_FOUND", "المصروف مش موجود");
    const e = await tx.generalExpense.findUniqueOrThrow({ where: { id: input.expenseId }, select: { amount: true, expenseDate: true, departmentId: true, isCapital: true, voidedAt: true } });
    if (e.voidedAt) throw new AppError("CONFLICT", "المصروف ده ملغي");
    if (e.departmentId) throw new AppError("CONFLICT", "المصروف ده تبع قسم بعينه — مش محتاج توزيع");
    if (e.isCapital) throw new AppError("CONFLICT", "شراء معدات/أصول مش بيتوزع كمصروف تشغيل — محتاج قرار محاسب الأول");
    const date = dateToString(e.expenseDate);
    await assertPeriodOpen(tx, date, "توزيع المصروف");
    const amount = toCents(e.amount);
    const policy = await getAllocationPolicy(tx);
    const { depts, weights, basis } = await weightsFor(tx, actor, input.method, monthRange(date), input, policy);
    let parts: Cents[] | null;
    if (input.method === "MANUAL") {
      parts = depts.map((d) => {
        const v = parseMoney(input.manual?.[d.id] ?? "0");
        if (v === null || v < 0n || v > MAX_CENTS) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`manual.${d.id}`]: ["مبلغ غير صحيح"] } });
        return v;
      });
      const total = parts.reduce((s, p) => s + p, 0n);
      if (total !== amount) throw new AppError("VALIDATION_ERROR", `مجموع التوزيع ${formatMoney(total)} لازم يساوي المصروف ${formatMoney(amount)}`, { fieldErrors: { manual: ["المجموع لازم يساوي المصروف"] } });
    } else {
      parts = splitExact(amount, weights);
      if (!parts) throw new AppError("VALIDATION_ERROR", input.method === "REVENUE" ? "مفيش إيراد للأقسام في شهر المصروف — اختار طريقة تانية" : "مفيش أساس للتوزيع بالطريقة دي — اختار طريقة تانية", { fieldErrors: { method: ["مفيش أساس للتوزيع"] } });
    }
    await tx.expenseAllocation.updateMany({ where: { expenseId: input.expenseId, voidedAt: null }, data: { voidedAt: new Date() } });
    const data = depts.map((d, i) => ({ expenseId: input.expenseId, departmentId: d.id, amount: centsToDecimalString(parts![i]!), method: input.method, basis, setById: actor.id })).filter((r) => r.amount !== "0.00");
    await tx.expenseAllocation.createMany({ data });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.EXPENSE_ALLOCATED, entityType: "GeneralExpense", entityId: input.expenseId, metadata: { method: input.method, amount: money(amount), parts: data.map((r) => ({ departmentId: r.departmentId, amount: r.amount })), basis } });
    return { parts: data.length };
  });
}

/** General (non-department, non-capital) expenses of a period still without an allocation. */
export async function listUnallocatedExpenses(db: DbClient, range: Range) {
  return db.generalExpense.findMany({
    where: { voidedAt: null, departmentId: null, isCapital: false, expenseDate: { gte: dateFromString(range.from), lte: dateFromString(range.to) }, allocations: { none: { voidedAt: null } } },
    orderBy: { expenseDate: "asc" },
    select: { id: true, description: true, amount: true, expenseDate: true, isFixed: true, categoryOption: { select: { name: true } } },
  });
}

// ───────────────────────────── Fixed costs & budget ─────────────────────────────

const budgetBody = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "اختار الشهر"),
  categoryId: z.uuid("اختار البند"),
  departmentId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
  description: z.string().trim().max(200).default(""),
  amount: z.string().transform((v, ctx) => {
    const c = parseMoney(v.trim());
    if (c === null || c < 0n || c > MAX_CENTS) {
      ctx.addIssue({ code: "custom", message: "اكتب المبلغ المخطط" });
      return z.NEVER;
    }
    return c;
  }),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
});

/** Saves (creates or replaces) one budget line. A budget is a plan: never an expense, never money. */
export async function saveBudgetLine(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "budgets:manage");
  const parsed = budgetBody.safeParse(payload);
  if (!parsed.success) {
    const fe: Record<string, string[]> = {};
    for (const i of parsed.error.issues) (fe[i.path.join(".") || "_form"] ??= []).push(i.message);
    throw new AppError("VALIDATION_ERROR", "راجع البند", { fieldErrors: fe });
  }
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const existing = await tx.budgetLine.findFirst({ where: { month: input.month, categoryId: input.categoryId, departmentId: input.departmentId ?? null, description: input.description } });
    const row = existing
      ? await tx.budgetLine.update({ where: { id: existing.id }, data: { amount: centsToDecimalString(input.amount), notes: input.notes } })
      : await tx.budgetLine.create({ data: { month: input.month, categoryId: input.categoryId, departmentId: input.departmentId ?? null, description: input.description, amount: centsToDecimalString(input.amount), notes: input.notes, createdById: actor.id } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.BUDGET_LINE_SAVED, entityType: "BudgetLine", entityId: row.id, metadata: { month: input.month, categoryId: input.categoryId, departmentId: input.departmentId ?? null, before: existing ? existing.amount.toString() : null, after: money(input.amount) } });
    return { id: row.id };
  });
}

export type BudgetMonth = {
  month: string;
  rows: { categoryId: string; category: string; kind: string; departmentId: string | null; departmentName: string | null; budget: string; actual: string; paid: string; unpaid: string; variance: string; budgetLineIds: string[] }[];
  totals: { budget: string; actual: string; paid: string; unpaid: string; variance: string };
};

/**
 * «الموازنة والتكاليف الثابتة» for a month: planned (budget lines) vs actually
 * incurred (expenses dated in the month) vs paid (their payments). An incurred
 * cost not yet paid is NOT cash out; paying it is never a second expense.
 */
export async function getBudgetMonth(db: DbClient, actor: Actor, month: string): Promise<BudgetMonth> {
  if (!hasPermission(actor, "budgets:manage")) assertPermission(actor, "expenses:view");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError("VALIDATION_ERROR", "اختار الشهر");
  const range = monthRange(`${month}-01`);
  const [lines, expenses, categories, departments] = await Promise.all([
    db.budgetLine.findMany({ where: { month } }),
    db.generalExpense.findMany({ where: { voidedAt: null, expenseDate: { gte: dateFromString(range.from), lte: dateFromString(range.to) } }, select: { amount: true, categoryOptionId: true, category: true, departmentId: true, payments: { where: { voidedAt: null }, select: { amount: true } } } }),
    db.expenseCategoryOption.findMany({ select: { id: true, name: true, kind: true, legacyCode: true } }),
    db.department.findMany({ select: { id: true, name: true } }),
  ]);
  const legacyToOption = new Map(categories.filter((c) => c.kind !== "CAPITAL").map((c) => [c.legacyCode, c.id]));
  const rows = new Map<string, { categoryId: string; departmentId: string | null; budget: Cents; actual: Cents; paid: Cents; ids: string[] }>();
  const key = (c: string, d: string | null) => `${c}|${d ?? ""}`;
  const at = (c: string, d: string | null) => {
    const k = key(c, d);
    if (!rows.has(k)) rows.set(k, { categoryId: c, departmentId: d, budget: 0n, actual: 0n, paid: 0n, ids: [] });
    return rows.get(k)!;
  };
  for (const l of lines) {
    const r = at(l.categoryId, l.departmentId);
    r.budget += toCents(l.amount);
    r.ids.push(l.id);
  }
  for (const e of expenses) {
    const cat = e.categoryOptionId ?? legacyToOption.get(e.category) ?? legacyToOption.get("OTHER")!;
    const r = at(cat, e.departmentId);
    r.actual += toCents(e.amount);
    r.paid += e.payments.reduce((s, p) => s + toCents(p.amount), 0n);
  }
  const catName = new Map(categories.map((c) => [c.id, c]));
  const deptName = new Map(departments.map((d) => [d.id, d.name]));
  const out = [...rows.values()].map((r) => ({
    categoryId: r.categoryId, category: catName.get(r.categoryId)?.name ?? "—", kind: catName.get(r.categoryId)?.kind ?? "OPERATING", departmentId: r.departmentId, departmentName: r.departmentId ? (deptName.get(r.departmentId) ?? null) : null,
    budget: money(r.budget), actual: money(r.actual), paid: money(r.paid), unpaid: money(r.actual - r.paid), variance: money(r.budget - r.actual), budgetLineIds: r.ids,
  }));
  const t = (f: (r: { budget: Cents; actual: Cents; paid: Cents }) => Cents) => [...rows.values()].reduce((s, r) => s + f(r), 0n);
  return {
    month,
    rows: out.sort((a, b) => a.category.localeCompare(b.category, "ar")),
    totals: { budget: money(t((r) => r.budget)), actual: money(t((r) => r.actual)), paid: money(t((r) => r.paid)), unpaid: money(t((r) => r.actual - r.paid)), variance: money(t((r) => r.budget - r.actual)) },
  };
}

export async function listExpenseCategories(db: DbClient) {
  return db.expenseCategoryOption.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, kind: true } });
}
