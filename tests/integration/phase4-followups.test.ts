import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { ROLE_TEMPLATE_CONFIG } from "@/lib/auth/role-templates";
import { monthRange, previousMonthRange, todayDateString } from "@/lib/dates";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { customerCredit } from "@/server/services/customer-account-service";
import { getDepartmentProfitability } from "@/server/services/management-accounting-service";
import { createOrder, getOrderDetails, updateOrder } from "@/server/services/order-service";
import { recordDelivery, recordReady, recordStageProgress } from "@/server/services/production-service";
import { getMonthlyClosing, getPeriodCloseReview } from "@/server/services/profitability-service";
import { createAccount, getTreasuryOverview } from "@/server/services/treasury-service";
import { createWorker } from "@/server/services/worker-service";
import { recordWorkday, recordWorkLog } from "@/server/services/work-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 4 §11 — financial follow-ups: legacy invoice correction, department labour, accountant closing access. */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = todayDateString();
const MONTH = monthRange(TODAY);
const daysAgo = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const DAY = daysAgo(1) >= MONTH.from ? daysAgo(1) : TODAY;

describe.skipIf(!hasTestDatabase)("Phase 4 — financial follow-ups (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let cash: string;
  let opt: (c: string, code: string) => string;
  let dept: (kind: string) => string;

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
    cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "1000", countDate: daysAgo(60), basis: "START_OF_DAY", confirmed: true })).id;
    const options = await db.optionValue.findMany({ select: { id: true, category: true, code: true } });
    opt = (c, code) => options.find((o) => o.category === c && o.code === code)!.id;
    const ds = await db.department.findMany({ select: { id: true, kind: true, key: true } });
    dept = (k) => ds.find((d) => d.kind === k || d.key === k)!.id;
  });

  it("a legacy (single-total) invoice can be reduced below what was collected only with an explicit refund / credit decision", async () => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل قديم" }, title: "أوردر قديم", productType: "تيشيرت", material: "قطن", quantity: "100", unit: "PIECE",
      groups: [{ operations: ["DTF"], plain: false }], totalPrice: "57000", advance: "20000", advanceMethod: "CASH", advancePaidAt: TODAY, advanceAccountId: cash, receivedDate: TODAY, deliveryDate: "2099-12-31",
    } as never);
    const d = (await getOrderDetails(db, owner, orderId))!;
    const edit = (o: Record<string, unknown>) => ({
      orderId, customer: { mode: "existing" as const, id: d.customerId }, title: d.title, productType: d.productType, material: d.material, quantity: String(d.quantity), unit: d.unit,
      groups: [{ operations: ["DTF"], plain: false }], totalPrice: "57000", receivedDate: d.receivedDate, deliveryDate: d.deliveryDate, status: "NEW" as const, ...o,
    });
    // The ordinary edit is still refused (payment protection unchanged)…
    await expect(updateOrder(db, owner, edit({ totalPrice: "15000" }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // …and the correction needs «payments:refund».
    const sales = (await createTestUser(db, "STAFF", undefined, [...ROLE_TEMPLATE_CONFIG.SALES.permissions])) as Actor;
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    await expect(updateOrder(db, sales, edit({ totalPrice: "15000", excessResolution: { kind: "CREDIT", reason: "تخفيض متفق عليه" } }))).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Owner: 57,000 → 15,000 with 20,000 collected: 5,000 kept as customer credit, audited, no cash moved.
    const cashBefore = (await getTreasuryOverview(db, owner, MONTH)).total;
    await updateOrder(db, owner, edit({ totalPrice: "15000", excessResolution: { kind: "CREDIT", reason: "تخفيض متفق عليه" } }));
    const after = (await getOrderDetails(db, owner, orderId))!;
    expect(after.money).toMatchObject({ totalPrice: "15000.00", paid: "15000.00", outstanding: "0.00" });
    expect(await customerCredit(db, d.customerId)).toBe(500_000n);
    expect((await getTreasuryOverview(db, owner, MONTH)).total).toBe(cashBefore);
    expect(await db.auditLog.count({ where: { action: "INVOICE_REDUCED", entityId: orderId } })).toBe(1);
    // The original payment is untouched.
    expect((await db.orderPayment.findFirstOrThrow({ where: { orderId } })).amount.toString()).toBe("20000");
  });

  it("labour logged on an item goes to that item's department; order-level labour of a multi-department order stays visible as unallocated", async () => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "" }, title: "تطريز + DTF", productType: "x", pricing: "items", unit: "PIECE", receivedDate: DAY, deliveryDate: "2099-12-31",
      groups: [
        { serviceType: "EMBROIDERY", quantity: "10", unitPrice: "100", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }] },
        { serviceType: "DTF", quantity: "10", unitPrice: "50", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] },
      ] as never,
    });
    const [emb, dtf] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" }, include: { placements: true } });
    const worker = (await createWorker(db, owner, { name: "عامل", job: "DTF_PRINTING", dailyWage: "300", dailyTarget: "10", targetUnit: "PIECE" } as never)) as { id?: string; workerId?: string };
    const workerId = (worker.workerId ?? worker.id)!;
    await recordWorkday(db, owner, { workerId, idempotencyKey: randomUUID(), workDate: DAY, worked: true } as never);
    await recordWorkLog(db, owner, { workerId, idempotencyKey: randomUUID(), workDate: DAY, orderId, orderGroupId: emb!.id, workType: "EMBROIDERY", unit: "PIECE", quantity: "10" } as never);
    await recordWorkLog(db, owner, { workerId, idempotencyKey: randomUUID(), workDate: DAY, orderId, orderGroupId: dtf!.id, workType: "DTF", unit: "PIECE", quantity: "10" } as never);
    await recordWorkLog(db, owner, { workerId, idempotencyKey: randomUUID(), workDate: DAY, orderId, workType: "DTF", unit: "PIECE", quantity: "10" } as never); // order-level
    await completeGates(db, owner, orderId);
    for (const g of [emb!, dtf!]) {
      await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: g.serviceType === "EMBROIDERY" ? "EMBROIDERY" : "DTF", quantity: "10", workDate: DAY, idempotencyKey: randomUUID() });
      await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "10", readyDate: DAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
      await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "10", deliveredAt: DAY, idempotencyKey: randomUUID() });
    }
    const r = await getDepartmentProfitability(db, owner, MONTH);
    const line = (k: string) => r.departments.find((x) => x.departmentId === dept(k))!;
    expect(line("EMBROIDERY").directCosts).toBe("100.00"); // 300 / 3 logs of 10 pieces
    expect(line("PRINTING").directCosts).toBe("100.00");
    expect(r.unallocated.labor).toBe("100.00");
    expect(r.company.directCosts).toBe("300.00");
    expect(r.reconciles).toEqual({ revenue: true, directCosts: true, expenses: true, net: true });
  });

  it("an accountant granted «periods:close» reads the monthly closing and its review without owner-only permissions", async () => {
    const accountant = (await createTestUser(db, "STAFF", undefined, [...ROLE_TEMPLATE_CONFIG.ACCOUNTANT.permissions, "finance:department-profit", "treasury:view", "periods:close"])) as Actor;
    const month = previousMonthRange(TODAY).from.slice(0, 7);
    const mine = await getMonthlyClosing(db, accountant, { month, basis: "DELIVERY" });
    const theirs = await getMonthlyClosing(db, owner, { month, basis: "DELIVERY" });
    expect([mine.pnl, mine.cash, mine.balances, mine.laborCheck]).toEqual([theirs.pnl, theirs.cash, theirs.balances, theirs.laborCheck]);
    await expect(getPeriodCloseReview(db, accountant, month)).resolves.toBeTruthy();
    // Without «periods:close» the same accountant is refused.
    const plain = (await createTestUser(db, "STAFF", undefined, [...ROLE_TEMPLATE_CONFIG.ACCOUNTANT.permissions])) as Actor;
    await expect(getMonthlyClosing(db, plain, { month, basis: "DELIVERY" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
