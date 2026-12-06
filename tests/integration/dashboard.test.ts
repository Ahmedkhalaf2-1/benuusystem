import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { ROLE_TEMPLATE_CONFIG } from "@/lib/auth/role-templates";
import { resolveRange } from "@/lib/dashboard/range";
import { monthRange, previousMonthRange, todayDateString } from "@/lib/dates";
import { toCents } from "@/lib/money";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { recordOrderCost } from "@/server/services/cost-service";
import { collectCustomerPayment } from "@/server/services/customer-account-service";
import { getDashboard, type Dashboard } from "@/server/services/dashboard-service";
import { listDepartmentOrders, type DepartmentOrderFilter } from "@/server/services/department-service";
import { recordExpense } from "@/server/services/expense-service";
import { buildFinancialCsv } from "@/server/services/financial-export-service";
import { consumeMaterial, createProcurement, createProduct, listOpenRequirements, receivePurchase } from "@/server/services/inventory-service";
import { getDepartmentProfitability } from "@/server/services/management-accounting-service";
import { buildOperationalCsv } from "@/server/services/operational-export-service";
import { listOrders, createOrder, type OrderStatusFilter } from "@/server/services/order-service";
import { recordDelivery, recordReady, recordStageProgress } from "@/server/services/production-service";
import { createAccount, getTreasuryOverview } from "@/server/services/treasury-service";
import { paySupplier } from "@/server/services/supplier-account-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/**
 * Phase 4 — unified dashboard acceptance tests (numbers = Phase 4 prompt §19).
 * Real services, real PostgreSQL, no mocks.
 */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = todayDateString();
const MONTH = monthRange(TODAY);
const PREV = previousMonthRange(TODAY);
const daysAgo = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
// A day inside this month that is not in the future (yesterday when possible).
const EARLIER_THIS_MONTH = daysAgo(1) >= MONTH.from ? daysAgo(1) : TODAY;
const month = resolveRange({ range: "month" });

/** Every key and string value of a JSON-able value (leak scans). */
function flatten(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (v === null || v === undefined || v instanceof Date) return;
    if (Array.isArray(v)) return v.forEach(walk);
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        walk(x);
      }
      return;
    }
    out.push(String(v));
  };
  walk(value);
  return out;
}

describe.skipIf(!hasTestDatabase)("Phase 4 — unified dashboard (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (c: string, code: string) => string;
  let dept: (kind: string) => string;
  let supplier: string;
  let cash: string;

  beforeAll(async () => {
    migrateTestDatabase();
    db = createTestPrisma();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase(db);
    await createFirstOwnerAdmin(db, OWNER);
    owner = await db.user.findFirstOrThrow({ where: { role: "OWNER_ADMIN" }, select: { id: true, role: true, permissions: true } });
    const options = await db.optionValue.findMany({ select: { id: true, category: true, code: true } });
    opt = (c, code) => options.find((o) => o.category === c && o.code === code)!.id;
    const ds = await db.department.findMany({ select: { id: true, kind: true, key: true } });
    dept = (k) => ds.find((d) => d.kind === k || d.key === k)!.id;
    supplier = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
    cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "50000", countDate: daysAgo(120), basis: "START_OF_DAY", confirmed: true })).id;
  });

  const garmentSpec = () => ({ productType: opt("PRODUCT_TYPE", "HOODIE"), fit: opt("FIT", "OVERSIZE"), fabricType: opt("FABRIC_TYPE", "MILTON"), fabricColor: opt("FABRIC_COLOR", "NAVY") });
  const embSpec = () => ({ threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] });
  const dtfSpec = () => ({ pass: opt("DTF_PASS", "PASS_6_80") });

  /** GHE: 100 hoodies × 500 + 100 embroidery × 20 + 100 DTF × 50 = 57,000 (one invoice, three departments). */
  const ghe = async (extra: Record<string, unknown> = {}) => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "GHE", phone: "" }, title: "يونيفورم GHE", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31",
      groups: [
        { clientKey: "h", serviceType: "GARMENT", name: "هودي", quantity: "100", unitPrice: "500", spec: garmentSpec() },
        { serviceType: "EMBROIDERY", quantity: "100", unitPrice: "20", spec: embSpec(), placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }], appliesTo: "h" },
        { serviceType: "DTF", quantity: "100", unitPrice: "50", spec: dtfSpec(), placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }], appliesTo: "h" },
      ] as never,
      ...extra,
    });
    return orderId;
  };

  /** A decoration order (no manufacturing link), fully produced and delivered on `day`. */
  const delivered = async (items: { t: "EMBROIDERY" | "DTF"; q: string; p: string }[], day = EARLIER_THIS_MONTH, extra: Record<string, unknown> = {}) => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "" }, title: "تزيين", productType: "x", pricing: "items", unit: "PIECE", receivedDate: day, deliveryDate: "2099-12-31",
      groups: items.map((i) => ({ serviceType: i.t, quantity: i.q, unitPrice: i.p, spec: i.t === "EMBROIDERY" ? embSpec() : dtfSpec(), placements: [{ optionId: opt("PLACEMENT", i.t === "EMBROIDERY" ? "LEFT_CHEST" : "UPPER_BACK") }] })) as never,
      ...extra,
    });
    await completeGates(db, owner, orderId);
    const groups = await db.orderGroup.findMany({ where: { orderId }, include: { placements: true } });
    for (const g of groups) {
      await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: g.serviceType === "EMBROIDERY" ? "EMBROIDERY" : "DTF", quantity: String(g.quantity), workDate: day, idempotencyKey: randomUUID() });
      await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), readyDate: day, idempotencyKey: randomUUID(), confirmAllOperations: true });
      await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), deliveredAt: day, idempotencyKey: randomUUID() });
    }
    return { orderId, groups };
  };

  /** A decoration order produced but not (fully) delivered. */
  const inProduction = async (qty: number, ready: number, deliver: number, extra: Record<string, unknown> = {}) => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل 2", phone: "" }, title: "DTF", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31",
      groups: [{ serviceType: "DTF", quantity: String(qty), unitPrice: "10", spec: dtfSpec(), placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] }] as never,
      ...extra,
    });
    await completeGates(db, owner, orderId);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: true } });
    if (ready > 0) {
      await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: "DTF", quantity: String(ready), workDate: TODAY, idempotencyKey: randomUUID() });
      await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: String(ready), readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    }
    if (deliver > 0) await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: String(deliver), deliveredAt: TODAY, idempotencyKey: randomUUID() });
    return { orderId, groupId: g.id };
  };

  const dash = (actor: Actor, scope?: string, range = month, workType?: string) => getDashboard(db, actor, { scope, range, workType });
  const kpi = (d: Dashboard, key: string) => d.orders.kpis.find((k) => k.key === key)?.value;
  const money = (d: Dashboard, key: string) => d.finance?.kpis.find((k) => k.key === key)?.value;

  /** Opens a KPI's drill-down exactly like the page does and returns the number of records listed. */
  async function drill(actor: Actor, href: string): Promise<number> {
    const url = new URL(href, "http://x");
    const p = Object.fromEntries(url.searchParams);
    if (url.pathname === "/orders") {
      return (await listOrders(db, actor, { status: (p.status ?? "all") as OrderStatusFilter, department: p.department, workTypes: p.work ? [p.work] : undefined, from: p.from, to: p.to })).total;
    }
    const m = /^\/departments\/([^/]+)\/orders$/.exec(url.pathname);
    if (m) return (await listDepartmentOrders(db, actor, m[1]!, { filter: (p.filter ?? "open") as DepartmentOrderFilter, from: p.from, to: p.to, work: p.work })).total;
    throw new Error(`unexpected drill-down ${href}`);
  }

  const staff = (permissions: string[]) => createTestUser(db, "STAFF", undefined, permissions) as Promise<Actor>;
  const member = (userId: string, departmentId: string, o: { money?: boolean; collections?: boolean; workTypes?: string[] } = {}) =>
    db.departmentMember.create({ data: { userId, departmentId, canViewWork: true, canViewMoney: o.money ?? false, canViewCollections: o.collections ?? false, canRecordProduction: true, workTypes: o.workTypes ?? [], grantedById: owner.id } });

  // ─── 1, 2, 3 ───

  it("1–2. a multi-department order counts once overall, and once in each of its departments with only that department's items", async () => {
    await ghe();
    const all = (await dash(owner))!;
    expect(kpi(all, "total")).toBe(1);
    expect(kpi(all, "received")).toBe(1);
    expect(kpi(all, "open")).toBe(1);
    expect(all.orders.items.open).toBe(3); // three invoice items — a different count from orders
    for (const k of ["MANUFACTURING", "EMBROIDERY", "PRINTING"]) {
      const d = (await dash(owner, dept(k)))!;
      expect(d.scope.key).toBe(dept(k));
      expect(kpi(d, "total")).toBe(1);
      expect(d.orders.items.open).toBe(1);
      expect(d.orders.services).toHaveLength(1);
    }
    expect(kpi((await dash(owner, dept("PAPER_PRINTING")))!, "total")).toBe(0);
    // Department performance lists each department's open order — the overall total still says 1.
    const rows = all.departments!.rows.filter((r) => r.openOrders > 0).map((r) => r.departmentId).sort();
    expect(rows).toEqual([dept("MANUFACTURING"), dept("EMBROIDERY"), dept("PRINTING")].sort());
  });

  it("3, 11, 14, 16. department revenue is item-level and not duplicated; invoiced ≠ recognised; departments + unallocated = company; provisional is flagged", async () => {
    await ghe(); // invoiced, not delivered: no revenue
    await delivered([{ t: "EMBROIDERY", q: "10", p: "100" }, { t: "DTF", q: "10", p: "50" }]); // 1,000 + 500, recognised
    const all = (await dash(owner))!;
    expect(money(all, "invoiced")).toBe("58500.00"); // 57,000 + 1,500 received this month
    expect(money(all, "revenue")).toBe("1500.00"); // only the fully delivered order
    const line = (k: string) => all.departments!.rows.find((r) => r.departmentId === dept(k))!.money!;
    expect(line("EMBROIDERY").revenue).toBe("1000.00");
    expect(line("PRINTING").revenue).toBe("500.00");
    expect(line("MANUFACTURING").revenue).toBe("0.00");
    expect(line("MANUFACTURING").invoiced).toBe("50000.00");
    expect(all.departments!.reconciles).toEqual({ revenue: true, directCosts: true, expenses: true, net: true });
    const sum = all.departments!.rows.reduce((s, r) => s + (r.money ? toCents(r.money.netResult) : 0n), 0n);
    const u = all.departments!.unallocated!;
    expect(sum + toCents(u.revenue) - toCents(u.directCosts) - toCents(u.labor) - toCents(u.generalExpenses) - toCents(u.fixedCosts)).toBe(toCents(money(all, "net")!));
    // 16. Its costs are still open → provisional.
    expect(all.finance!.provisional).toEqual({ recognised: 1, provisional: 1 });
    // Department scope shows the department's item value, never the whole invoice.
    const emb = (await dash(owner, dept("EMBROIDERY")))!;
    expect(money(emb, "invoiced")).toBe("3000.00"); // 2,000 (GHE embroidery) + 1,000
    expect(money(emb, "revenue")).toBe("1000.00");
  });

  // ─── 4, 5, 6, 7, 8 ───

  it("4. date filters use business dates: receiving date for new orders, delivery date for completions — never the entry timestamp", async () => {
    // Recorded today, received (business date) last month.
    await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "قديم", phone: "" }, title: "متأخر التسجيل", productType: "x", pricing: "items", unit: "PIECE", receivedDate: PREV.from, deliveryDate: "2099-12-31", groups: [{ serviceType: "DTF", quantity: "5", unitPrice: "10", spec: dtfSpec(), placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] }] as never });
    await delivered([{ t: "DTF", q: "2", p: "10" }], PREV.to);
    const thisMonth = (await dash(owner, "all", resolveRange({ range: "month" })))!;
    const prev = (await dash(owner, "all", resolveRange({ range: "prev" })))!;
    expect(kpi(thisMonth, "received")).toBe(0);
    expect(kpi(prev, "received")).toBe(2);
    expect(kpi(thisMonth, "delivered")).toBe(0);
    expect(kpi(prev, "delivered")).toBe(1);
    expect(prev.production.delivered).toEqual([{ unit: "PIECE", label: "قطعة", qty: 2 }]);
    expect(thisMonth.production.delivered).toEqual([]);
    // Custom range = exactly from..to; today only = today.
    expect(kpi((await dash(owner, "all", resolveRange({ range: "custom", from: PREV.to, to: PREV.to })))!, "delivered")).toBe(1);
    expect(kpi((await dash(owner, "all", resolveRange({ range: "today" })))!, "received")).toBe(0);
  });

  it("5, 6, 8. delayed and ready-for-delivery counts; production and delivery figures stay independent", async () => {
    await inProduction(50, 40, 10, { receivedDate: daysAgo(10), deliveryDate: daysAgo(2) }); // late, 30 ready waiting, partly delivered
    await inProduction(20, 0, 0); // not late
    const d = (await dash(owner))!;
    expect(kpi(d, "overdue")).toBe(1);
    expect(kpi(d, "ready")).toBe(1);
    expect(kpi(d, "partial")).toBe(1);
    expect(d.orders.attention).toHaveLength(1);
    expect(d.orders.attention[0]!.overdue).toBe(true);
    // Finished 40, delivered 10 — two separate figures, never 50.
    expect(d.production.finished).toEqual([{ unit: "PIECE", label: "قطعة", qty: 40 }]);
    expect(d.production.delivered).toEqual([{ unit: "PIECE", label: "قطعة", qty: 10 }]);
    expect(d.orders.workload.pending).toEqual([{ unit: "PIECE", label: "قطعة", qty: 30 }]); // 10 + 20 not yet produced
    expect(d.orders.workload.readyNotDelivered).toEqual([{ unit: "PIECE", label: "قطعة", qty: 30 }]);
  });

  it("7, 18. every KPI's drill-down lists exactly the records it counts (overall, department, work type and member views)", async () => {
    await ghe();
    await inProduction(50, 40, 10, { receivedDate: daysAgo(10), deliveryDate: daysAgo(2) });
    await delivered([{ t: "EMBROIDERY", q: "3", p: "10" }]);
    await db.order.updateMany({ where: {}, data: { costStatus: "NEEDS_REVIEW" } });
    const views = [await dash(owner), await dash(owner, dept("PRINTING")), await dash(owner, dept("PRINTING"), month, "DTF"), await dash(owner, dept("EMBROIDERY"))];
    for (const v of views) for (const k of v!.orders.kpis) expect(await drill(owner, k.href), `${v!.scope.name} · ${k.key}`).toBe(k.value);
    expect(kpi(views[0]!, "cost-review")).toBe(3);
    // A department member (no company order access) drills into the department's own list.
    const tech = await staff([]);
    await member(tech.id, dept("PRINTING"), { workTypes: ["DTF"] });
    const t = (await dash(tech))!;
    expect(t.scope.mode).toBe("member");
    for (const k of t.orders.kpis) {
      expect(k.href.startsWith(`/departments/${dept("PRINTING")}/orders`)).toBe(true);
      expect(await drill(tech, k.href), `member · ${k.key}`).toBe(k.value);
    }
  });

  // ─── 9, 10 ───

  it("9, 10. inventory requirements reconcile with their source records; quantities of different units are never added together", async () => {
    const orderId = await ghe();
    const fabric = (await createProduct(db, owner, { name: "قماش", classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK", minStock: "500" })).productId;
    const thread = (await createProduct(db, owner, { name: "خيط", classification: "RAW_MATERIAL", unit: "KG", availability: "STOCK" })).productId;
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: fabric, supplierId: supplier, unitCost: "100", quantity: "120.5" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: thread, supplierId: supplier, unitCost: "300", quantity: "2.25" });
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId, serviceType: "GARMENT" } });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g.id, productId: fabric, quantity: "20" });
    await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: fabric, supplierId: supplier, quantity: "50", unitCost: "100" });
    const d = (await dash(owner))!;
    const inv = d.inventory!;
    expect(inv.stock.map((s) => [s.unit, s.onHand]).sort()).toEqual([["KG", "2.25"], ["METER", "100.5"]]);
    expect(inv.low.map((l) => l.name)).toEqual(["قماش"]);
    expect(inv.openRequirements).toBe((await listOpenRequirements(db, owner)).length);
    expect(inv.procurements).toEqual({ ordered: 1, partial: 0 });
    expect(inv.valuation).toBe("10725.00"); // 100.5 × 100 + 2.25 × 300
    expect(d.alerts.some((a) => a.key === "low-stock")).toBe(true);
    // An inventory clerk without cost permission sees quantities only.
    const clerk = await staff(["inventory:view", "orders:view"]);
    const c = (await dash(clerk))!;
    expect(c.inventory!.valuation).toBeNull();
    expect(c.finance).toBeNull();
  });

  // ─── 12, 13, 24 ───

  it("12, 13, 24. receivables are not cash; supplier liabilities don't reduce cash until paid; a negative balance raises a clear warning", async () => {
    const orderId = await ghe();
    await collectCustomerPayment(db, owner, { idempotencyKey: randomUUID(), customerId: (await db.order.findUniqueOrThrow({ where: { id: orderId } })).customerId, amount: "20000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ orderId, amount: "20000" }] });
    let d = (await dash(owner))!;
    expect(money(d, "cash")).toBe("70000.00"); // 50,000 + 20,000 collected — never + 57,000
    expect(money(d, "receivables")).toBe("37000.00");
    // A 42,000 purchase on credit: payable grows, cash doesn't move.
    const fabric = (await createProduct(db, owner, { name: "قماش", classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK" })).productId;
    const receipt = await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: fabric, supplierId: supplier, unitCost: "120", quantity: "350" });
    d = (await dash(owner))!;
    expect(money(d, "payables")).toBe("42000.00");
    expect(money(d, "cash")).toBe("70000.00");
    // Paying 10,000 lowers cash once and the payable to 32,000.
    const proc = await db.procurement.findFirstOrThrow({ where: { productId: fabric } });
    await paySupplier(db, owner, { idempotencyKey: randomUUID(), supplierId: supplier, amount: "10000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ target: { kind: "purchase", id: proc.id }, amount: "10000" }] });
    d = (await dash(owner))!;
    expect(money(d, "payables")).toBe("32000.00");
    expect(money(d, "cash")).toBe("60000.00");
    expect(receipt).toBeTruthy();
    // 24. An expense paid from a small wallet drives it negative: shown, linked, never hidden in the total.
    const wallet = (await createAccount(db, owner, { name: "محفظة", type: "WALLET", openingBalance: "100", countDate: daysAgo(120), basis: "START_OF_DAY", confirmed: true })).id;
    await recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", description: "شحن", amount: "300", expenseDate: TODAY, payStatus: "FULL", method: "VODAFONE_CASH", accountId: wallet } as never);
    d = (await dash(owner))!;
    expect(d.finance!.negativeAccounts).toEqual([{ id: wallet, name: "محفظة", balance: "-200.00", href: `/treasury/ledger?accountId=${wallet}` }]);
    expect(d.alerts.find((a) => a.key === `neg-${wallet}`)?.level).toBe("danger");
    expect(money(d, "cash")).toBe("59800.00"); // 60,000 + 100 − 300: the negative account is inside the total, and flagged
  });

  // ─── 15, 17 ───

  it("15, 17. unallocated amounts stay visible; dashboards read closed historical months without changing them", async () => {
    await delivered([{ t: "DTF", q: "2", p: "100" }], PREV.to);
    await recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", description: "إدارة", amount: "90", expenseDate: PREV.to, payStatus: "CREDIT", method: "CASH" } as never);
    const prev = resolveRange({ range: "prev" });
    let d = (await dash(owner, "all", prev))!;
    expect(d.departments!.unallocated!.generalExpenses).toBe("90.00");
    expect(d.finance!.unresolved.find((u) => u.key === "unallocated-expenses")?.count).toBe(1);
    // Close the previous month (stored snapshot), then read it again.
    await db.monthlyClose.create({ data: { month: PREV.from.slice(0, 7), status: "CLOSED", basis: "DELIVERY", snapshot: {}, lockedAt: new Date(), lockedById: owner.id, confirmedById: owner.id } });
    const before = await db.monthlyClose.findUniqueOrThrow({ where: { month: PREV.from.slice(0, 7) } });
    d = (await dash(owner, "all", prev))!;
    expect(money(d, "revenue")).toBe("200.00");
    expect(await db.monthlyClose.findUniqueOrThrow({ where: { month: PREV.from.slice(0, 7) } })).toEqual(before);
    // The closed month still refuses late entries — viewing never opened it.
    await expect(recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", amount: "10", expenseDate: PREV.to, payStatus: "CREDIT", method: "CASH" } as never)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // ─── 19, 20, 21 ───

  it("19. a technician's dashboard has its work only — no financial field anywhere in the response", async () => {
    await ghe();
    await inProduction(10, 0, 0);
    const tech = await staff([]);
    await member(tech.id, dept("PRINTING"), { workTypes: ["DTF"], money: true });
    const d = (await dash(tech))!;
    expect(d.scopes.map((s) => s.key)).toEqual([dept("PRINTING")]);
    expect(d.finance).toBeNull();
    expect(d.inventory).toBeNull();
    expect(d.departments).toBeNull();
    expect(d.department!.money).toBeNull(); // a work-type restricted grant never carries money
    expect(d.access).toMatchObject({ money: false, profit: false, treasury: false });
    const keys = flatten(d);
    for (const k of ["totalPrice", "revenue", "grossProfit", "netResult", "workValue", "unitPrice", "receivables", "payables", "valuation"]) expect(keys, k).not.toContain(k);
    expect(kpi(d, "total")).toBe(2);
    expect(d.orders.kpis.some((x) => x.key === "costs")).toBe(false);
  });

  it("20, 21. partners see only their departments (a requested foreign scope falls back); unauthorized dashboards and reports are refused", async () => {
    await ghe();
    const partner = (await createTestUser(db, "PARTNER")) as Actor;
    await member(partner.id, dept("EMBROIDERY"), { money: true, collections: true });
    const p = (await dash(partner, dept("MANUFACTURING")))!;
    expect(p.scopes.map((s) => s.key)).toEqual([dept("EMBROIDERY")]);
    expect(p.scope.key).toBe(dept("EMBROIDERY"));
    expect(p.department!.money!.workValue).toBe("2000.00"); // its items only — never the 57,000 invoice
    expect(p.finance).toBeNull();
    expect(flatten(p)).not.toContain("57000.00");
    // No access at all → no dashboard data.
    expect(await dash(await staff([]))).toBeNull();
    // Reports and exports need their own permissions.
    const sales = await staff(ROLE_TEMPLATE_CONFIG.SALES.permissions);
    await expect(getDepartmentProfitability(db, sales, MONTH)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(buildFinancialCsv(db, sales, "department-profit", MONTH)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(buildOperationalCsv(db, partner, "orders", {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(buildOperationalCsv(db, sales, "material-consumption", MONTH)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await dash(sales))!.finance).toBeNull();
  });

  // ─── 22 ───

  it("22. exports follow the screen's filter and the viewer's columns; formula injection is neutralised", async () => {
    await ghe({ customer: { mode: "new", name: "=HYPERLINK(\"x\")", phone: "" } });
    await inProduction(10, 0, 0, { receivedDate: daysAgo(10), deliveryDate: daysAgo(3) });
    const ownerCsv = (await buildOperationalCsv(db, owner, "orders", { status: "overdue" })).body;
    expect(ownerCsv.split("\r\n")).toHaveLength(2); // header + the one overdue order
    expect(ownerCsv.split("\r\n")[0]).toContain("إجمالي الفاتورة");
    const all = (await buildOperationalCsv(db, owner, "orders", {})).body;
    expect(all).toContain("'=HYPERLINK");
    expect(all).toContain("57000.00");
    // A staff member with orders but no prices: same rows, no money columns, only visible orders.
    const viewer = await staff(["orders:view"]);
    await db.order.updateMany({ data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    const v = (await buildOperationalCsv(db, viewer, "orders", {})).body;
    expect(v.split("\r\n")[0]).not.toContain("إجمالي الفاتورة");
    expect(v).not.toContain("57000.00");
    expect(v.split("\r\n")).toHaveLength(3);
    // Department filter = the same order once.
    expect((await buildOperationalCsv(db, owner, "orders", { department: "EMBROIDERY" })).body.split("\r\n")).toHaveLength(2);
    await expect(buildOperationalCsv(db, owner, "production", {})).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  // ─── 23, 25 ───

  it("23. an empty system produces a valid dashboard of zeros", async () => {
    const d = (await dash(owner))!;
    expect(d.orders.kpis.every((k) => k.value === 0)).toBe(true);
    expect(d.orders.items).toEqual({ open: 0, notStarted: 0, inProduction: 0, ready: 0, delivered: 0 });
    expect(d.production).toEqual({ finished: [], operations: [], delivered: [], placementHandovers: 0, garmentHandovers: 0 });
    expect(money(d, "revenue")).toBe("0.00");
    expect(money(d, "margin")).toBe("—");
    expect(d.finance!.trend).toHaveLength(6);
    expect(d.inventory!.stock).toEqual([]);
    expect(d.alerts).toEqual([]);
  });

  it("25. legacy «كوفرات» activity is not omitted: its own scope, row, revenue and drill-down", async () => {
    const covers = await delivered([{ t: "DTF", q: "2", p: "100" }]);
    await db.orderGroup.updateMany({ where: { orderId: covers.orderId }, data: { departmentId: dept("COVERS") } });
    await db.department.update({ where: { id: dept("COVERS") }, data: { isActive: false } });
    const d = (await dash(owner))!;
    const scope = d.scopes.find((s) => s.key === dept("COVERS"))!;
    expect(scope).toMatchObject({ legacy: true, isActive: false });
    expect(d.departments!.rows.find((r) => r.departmentId === dept("COVERS"))!.money!.revenue).toBe("200.00");
    const c = (await dash(owner, dept("COVERS")))!;
    expect(kpi(c, "total")).toBe(1);
    expect(await drill(owner, c.orders.kpis.find((k) => k.key === "total")!.href)).toBe(1);
  });

  // ─── 26, 27 ───

  it("26, 27. viewing dashboards writes nothing: no ledger row, audit entry or change to any financial record", async () => {
    const orderId = await ghe();
    await delivered([{ t: "DTF", q: "2", p: "100" }]);
    await recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), costDate: TODAY, supplier: { mode: "none" }, payStatus: "FULL", method: "CASH", accountId: cash, category: "TRANSPORT", description: "نقل", amount: "100" } as never);
    const tables = ["order_payments", "order_costs", "outgoing_payments", "general_expenses", "treasury_movements", "customer_credit_entries", "supplier_credit_entries", "supplier_payments", "expense_allocations", "order_cost_allocations", "stock_movements", "stock_balances", "monthly_closes", "audit_logs", "orders", "order_groups"];
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await db.$queryRawUnsafe<{ h: string }[]>(`SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM ${t} t`).then((r) => r[0]!.h)] as const)));
    const before = await snapshot();
    for (const s of [undefined, dept("PRINTING"), dept("EMBROIDERY")]) for (const r of ["today", "week", "month", "prev"]) await dash(owner, s, resolveRange({ range: r }));
    await getTreasuryOverview(db, owner, MONTH);
    expect(await snapshot()).toEqual(before);
  });

  it("accountant with «periods:close» reads the same company figures as the owner (labour included), without treasury management", async () => {
    await delivered([{ t: "EMBROIDERY", q: "10", p: "100" }]);
    const accountant = await staff([...ROLE_TEMPLATE_CONFIG.ACCOUNTANT.permissions, "finance:department-profit", "treasury:view", "periods:close", "costs:close", "customers:view-balances"]);
    const a = (await dash(accountant))!;
    const o = (await dash(owner))!;
    for (const k of ["revenue", "directCosts", "grossProfit", "net", "cash"]) expect(money(a, k), k).toBe(money(o, k));
    expect(a.access.treasury).toBe(true);
  });
});
