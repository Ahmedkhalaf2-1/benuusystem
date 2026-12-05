import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { getClosingReview, setSharedCostAllocation } from "@/server/services/cost-closing-service";
import { amendCostEntry, closeOrderCosts, getCostWorkspace, recordCostEntries } from "@/server/services/cost-review-service";
import { recordOrderCost, voidOrderCost } from "@/server/services/cost-service";
import { collectCustomerPayment, getCustomerStatement, recordCustomerCredit } from "@/server/services/customer-account-service";
import { getDtfTracking } from "@/server/services/dtf-tracking-service";
import { recordExpense } from "@/server/services/expense-service";
import { canSeeAttachment, readFinancialAttachment, uploadFinancialAttachment } from "@/server/services/financial-attachment-service";
import { buildFinancialCsv } from "@/server/services/financial-export-service";
import { consumeMaterial, createProduct, receivePurchase } from "@/server/services/inventory-service";
import { allocateExpense, getDepartmentProfitability } from "@/server/services/management-accounting-service";
import { createOrder } from "@/server/services/order-service";
import { recordPayment, voidPayment } from "@/server/services/payment-service";
import { recordPlacementHandover } from "@/server/services/production-flow-service";
import { recordDelivery, recordReady, recordStageProgress, voidDelivery } from "@/server/services/production-service";
import { closePeriod, getPeriodCloseReview, reopenPeriod } from "@/server/services/profitability-service";
import { listOverdueReceivables } from "@/server/services/receivables-alert-service";
import { getSupplierStatement, paySupplier } from "@/server/services/supplier-account-service";
import { createAccount, getTreasuryOverview, recordMovement } from "@/server/services/treasury-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 3 — cost / period closing, overdue rule, permissions, exports, attachments (§24: 38–51, 57). */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = todayDateString();
const daysAgo = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const [Y, M] = TODAY.slice(0, 7).split("-").map(Number) as [number, number];
const PREV = M === 1 ? `${Y - 1}-12` : `${Y}-${String(M - 1).padStart(2, "0")}`;
const inPrev = (day: number) => `${PREV}-${String(day).padStart(2, "0")}`;

describe.skipIf(!hasTestDatabase)("Phase 3 — closing, overdue & security (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (c: string, code: string) => string;
  let dept: (kind: string) => string;
  let cash: string;
  let uploads: string;

  beforeAll(async () => {
    migrateTestDatabase();
    db = createTestPrisma();
    uploads = mkdtempSync(path.join(tmpdir(), "bp-fin-uploads-"));
    process.env.UPLOAD_DIR = uploads;
  });
  afterAll(async () => {
    await db?.$disconnect();
    rmSync(uploads, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await resetDatabase(db);
    await createFirstOwnerAdmin(db, OWNER);
    owner = await db.user.findFirstOrThrow({ where: { role: "OWNER_ADMIN" }, select: { id: true, role: true, permissions: true } });
    const options = await db.optionValue.findMany({ select: { id: true, category: true, code: true } });
    opt = (c, code) => options.find((o) => o.category === c && o.code === code)!.id;
    const ds = await db.department.findMany({ select: { id: true, kind: true, key: true } });
    dept = (k) => ds.find((d) => d.kind === k || d.key === k)!.id;
    cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "1000", countDate: inPrev(1), basis: "START_OF_DAY", confirmed: true })).id;
  });

  const spec = (t: "EMBROIDERY" | "DTF") => (t === "EMBROIDERY" ? { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] } : { pass: opt("DTF_PASS", "PASS_6_80") });
  const newOrder = async (items: { t: "EMBROIDERY" | "DTF"; q: string; p: string }[], receivedDate: string, customerName = "عميل") => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: customerName, phone: "" }, title: "x", productType: "x", pricing: "items", unit: "PIECE", receivedDate, deliveryDate: "2099-12-31",
      groups: items.map((i) => ({ serviceType: i.t, quantity: i.q, unitPrice: i.p, spec: spec(i.t), placements: [{ optionId: opt("PLACEMENT", i.t === "EMBROIDERY" ? "LEFT_CHEST" : "UPPER_BACK") }] })) as never,
    });
    return orderId;
  };
  const deliverAll = async (orderId: string, day: string) => {
    await completeGates(db, owner, orderId);
    const groups = await db.orderGroup.findMany({ where: { orderId }, include: { placements: true } });
    for (const g of groups) {
      await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: g.serviceType === "EMBROIDERY" ? "EMBROIDERY" : "DTF", quantity: String(g.quantity), workDate: day, idempotencyKey: randomUUID() });
      await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), readyDate: day, idempotencyKey: randomUUID(), confirmAllOperations: true });
      await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), deliveredAt: day, idempotencyKey: randomUUID() });
    }
    return groups;
  };
  const costVersion = async (orderId: string) => (await getCostWorkspace(db, owner, orderId))!.order.costVersion;

  // ─── 38, 39 ───

  it("cost closing refuses unposted inventory, unallocated shared costs and open purchases; once closed nothing bypasses it", async () => {
    const orderId = await newOrder([{ t: "EMBROIDERY", q: "10", p: "100" }, { t: "DTF", q: "10", p: "50" }], TODAY);
    const [emb] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    const thread = (await createProduct(db, owner, { name: "خيط", classification: "RAW_MATERIAL", unit: "PIECE", availability: "STOCK" })).productId;
    const supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: thread, supplierId, unitCost: "5", quantity: "20" });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: emb!.id, productId: thread, quantity: "10" });
    const shared = await recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), category: "TRANSPORT", description: "نقل", amount: "40", costDate: TODAY, supplier: { mode: "none" }, payStatus: "FULL", method: "CASH", accountId: cash } as never);
    // An unposted movement (written without posting), and an order purchase still waiting for goods.
    await db.stockMovement.create({ data: { productId: thread, type: "CONSUMPTION", quantity: "-1", unit: "PIECE", movementDate: new Date(`${TODAY}T00:00:00Z`), orderId, orderGroupId: emb!.id, idempotencyKey: randomUUID(), recordedById: owner.id } });
    await db.procurement.create({ data: { productId: thread, supplierId, orderId, orderedQty: "5", unitCost: "5", idempotencyKey: randomUUID(), createdById: owner.id } });
    const review = await getClosingReview(db, owner, orderId);
    expect([review.blockers.unposted.length, review.blockers.unallocatedShared.length, review.blockers.openPurchases.length, review.ok]).toEqual([1, 1, 1, false]);
    await expect(closeOrderCosts(db, owner, { orderId, expectedVersion: await costVersion(orderId) })).rejects.toMatchObject({ code: "CONFLICT" });
    // Resolve each blocker for real: cost known → post; split the shared cost; cancel the purchase request.
    await db.stockMovement.updateMany({ where: { orderId, totalCost: null }, data: { unitCost: "5", totalCost: "5" } });
    const { backfillInventoryCosts } = await import("@/server/services/inventory-cost-posting");
    await backfillInventoryCosts(db, owner);
    await setSharedCostAllocation(db, owner, { costId: shared.costId, method: "ITEM_VALUE" });
    await db.procurement.updateMany({ where: { orderId }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: owner.id, cancelReason: "مش محتاجين" } });
    expect((await getClosingReview(db, owner, orderId)).ok).toBe(true);
    await closeOrderCosts(db, owner, { orderId, expectedVersion: await costVersion(orderId) });
    // (39) Closed: no new entries, no consumption, inventory rows can't be voided or amended directly.
    await expect(recordCostEntries(db, owner, { orderId, entries: [{ idempotencyKey: randomUUID(), category: "OTHER", amount: "5", costDate: TODAY }] })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: emb!.id, productId: thread, quantity: "1" })).rejects.toMatchObject({ code: "CONFLICT" });
    const inv = await db.orderCost.findFirstOrThrow({ where: { orderId, sourceType: "INVENTORY_MOVEMENT" } });
    await expect(voidOrderCost(db, owner, { id: inv.id, reason: "تجربة" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(amendCostEntry(db, owner, { costId: inv.id, expectedVersion: inv.version, amount: "1", reason: "تجربة" })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // ─── 40–43 ───

  it("monthly closing: lists unresolved items, locks the month, refuses late changes, and reopening is audited", async () => {
    const orderId = await newOrder([{ t: "EMBROIDERY", q: "10", p: "100" }], inPrev(2));
    await deliverAll(orderId, inPrev(10));
    await recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), category: "EMBROIDERY", description: "خيط", amount: "100", costDate: inPrev(5), supplier: { mode: "none" }, payStatus: "FULL", method: "CASH", accountId: cash, departmentId: dept("EMBROIDERY") } as never);
    const pay = await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "600", paidAt: inPrev(12), method: "CASH", accountId: cash });
    const general = await recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", description: "إدارة", amount: "90", expenseDate: inPrev(15), payStatus: "CREDIT", method: "CASH" } as never);

    // (40) Unresolved: the general expense isn't allocated, the order's costs aren't closed (provisional).
    let r = await getPeriodCloseReview(db, owner, PREV);
    expect(r.blockers.unallocatedExpenses).toBe(1);
    expect(r.provisionalOrders.map((o) => o.orderId)).toEqual([orderId]);
    const version = async () => (await db.monthlyClose.findUnique({ where: { month: PREV } }))?.version ?? 0;
    await expect(closePeriod(db, owner, { month: PREV, expectedVersion: await version() })).rejects.toMatchObject({ code: "CONFLICT" });
    await allocateExpense(db, owner, { expenseId: general.expenseId, method: "EQUAL" });
    await expect(closePeriod(db, owner, { month: PREV, expectedVersion: await version() })).rejects.toMatchObject({ fieldErrors: { acceptProvisional: [expect.any(String)] } });
    await closeOrderCosts(db, owner, { orderId, expectedVersion: await costVersion(orderId) });
    r = await getPeriodCloseReview(db, owner, PREV);
    expect(r.provisionalOrders).toEqual([]);
    await closePeriod(db, owner, { month: PREV, expectedVersion: await version() });
    const closed = await db.monthlyClose.findUniqueOrThrow({ where: { month: PREV } });
    expect([closed.status, (closed.policy as { recognition: string }).recognition]).toEqual(["CLOSED", "DELIVERY"]);
    const before = (await getDepartmentProfitability(db, owner, { from: inPrev(1), to: `${PREV}-28` })).company;

    // (41) The closed month can't be silently rewritten: dated writes and voids are refused …
    await expect(recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "100", paidAt: inPrev(20), method: "CASH", accountId: cash })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(voidPayment(db, owner, { paymentId: pay.paymentId, reason: "غلط" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", amount: "10", expenseDate: inPrev(20), payStatus: "CREDIT", method: "CASH" } as never)).rejects.toMatchObject({ code: "CONFLICT" });
    const delivery = await db.delivery.findFirstOrThrow({ where: { orderId } });
    await expect(voidDelivery(db, owner, { id: delivery.id, reason: "غلط" })).rejects.toMatchObject({ code: "CONFLICT" });
    // (43) … a late cost on an order recognised in the closed month is refused even when dated today;
    // a payment dated today (open month) on the same order is allowed (cash, not the closed result).
    await expect(recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), category: "OTHER", amount: "10", costDate: TODAY, supplier: { mode: "none" }, payStatus: "CREDIT", method: "CASH" } as never)).rejects.toMatchObject({ code: "CONFLICT" });
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "400", paidAt: TODAY, method: "CASH", accountId: cash });
    expect((await getDepartmentProfitability(db, owner, { from: inPrev(1), to: `${PREV}-28` })).company).toEqual(before);

    // (42) Reopening needs a reason, is audited and keeps the close history; then the correction is possible.
    await expect(reopenPeriod(db, owner, { month: PREV, expectedVersion: await version(), reason: "" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await reopenPeriod(db, owner, { month: PREV, expectedVersion: await version(), reason: "تصحيح دفعة" });
    expect(await db.auditLog.count({ where: { action: { in: ["PERIOD_CLOSED", "PERIOD_REOPENED"] } } })).toBe(2);
    expect((await db.monthlyCloseEvent.findMany({ orderBy: { createdAt: "asc" } })).map((e) => e.action)).toEqual(["CLOSED", "REOPENED"]);
    await expenseOk();
    async function expenseOk() {
      await recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", amount: "10", expenseDate: inPrev(20), payStatus: "CREDIT", method: "CASH" } as never);
    }
  });

  // ─── 44–47 ───

  it("overdue: day 10 isn't overdue, day 11 is; paying clears it; placement handovers never start the countdown", async () => {
    const ten = await newOrder([{ t: "DTF", q: "10", p: "100" }], daysAgo(30), "عميل 10");
    const eleven = await newOrder([{ t: "DTF", q: "10", p: "100" }], daysAgo(30), "عميل 11");
    await deliverAll(ten, daysAgo(10));
    await deliverAll(eleven, daysAgo(11));
    expect((await listOverdueReceivables(db, owner)).map((o) => [o.customerName, o.daysSinceDelivery, o.remaining])).toEqual([["عميل 11", 11, "1000.00"]]);
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: eleven } })).customerId;
    await collectCustomerPayment(db, owner, { customerId, idempotencyKey: randomUUID(), amount: "1000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ orderId: eleven, amount: "1000" }] });
    expect(await listOverdueReceivables(db, owner)).toEqual([]);
    // (47) Produced and handed over internally 20 days ago — but never physically delivered: no alert.
    const internal = await newOrder([{ t: "DTF", q: "10", p: "100" }], daysAgo(30), "داخلي");
    await completeGates(db, owner, internal);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId: internal }, include: { placements: true } });
    await recordStageProgress(db, owner, { orderId: internal, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: "DTF", quantity: "10", workDate: daysAgo(20), idempotencyKey: randomUUID() });
    await recordPlacementHandover(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g.id, placementId: g.placements[0]!.id, quantity: "10" });
    expect(await listOverdueReceivables(db, owner)).toEqual([]);
  });

  // ─── 48–51, 57 ───

  it("financial data and actions are refused without the permission — services, exports and attachments", async () => {
    const orderId = await newOrder([{ t: "DTF", q: "10", p: "100" }], TODAY);
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: orderId } })).customerId;
    const supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
    // (48) A DTF technician sees quantities only.
    const tech = await createTestUser(db, "STAFF", undefined, ["orders:view", "dtf:track"]);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    const dtf = await getDtfTracking(db, tech);
    expect(dtf.access).toEqual({ prices: false, costs: false, payments: false });
    for (const row of dtf.rows) for (const k of ["salesAmount", "materialCost", "supplierObligation", "supplierPaid", "orderPaid", "orderOutstanding"]) expect(row).not.toHaveProperty(k);
    for (const call of [
      () => getCustomerStatement(db, tech, customerId),
      () => getSupplierStatement(db, tech, supplierId),
      () => getDepartmentProfitability(db, tech, { from: TODAY, to: TODAY }),
      () => getTreasuryOverview(db, tech, { from: TODAY, to: TODAY }),
      () => listOverdueReceivables(db, tech),
    ]) await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
    // (49) A partner gets nothing company-wide.
    const partner = await createTestUser(db, "PARTNER");
    await expect(getDepartmentProfitability(db, partner, { from: TODAY, to: TODAY })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getCustomerStatement(db, partner, customerId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // (50) Collecting is allowed, but paying suppliers, refunds and transfers need their own permission.
    const cashier = await createTestUser(db, "STAFF", undefined, ["orders:view", "orders:view-prices", "customers:view", "payments:view", "payments:record", "customers:view-balances"]);
    await expect(paySupplier(db, cashier, { supplierId, idempotencyKey: randomUUID(), amount: "1", paidAt: TODAY, method: "CASH", allocations: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(recordCustomerCredit(db, cashier, { customerId, idempotencyKey: randomUUID(), action: "REFUND", amount: "1", date: TODAY, accountId: cash, reason: "استرداد" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(collectCustomerPayment(db, cashier, { customerId, idempotencyKey: randomUUID(), amount: "50", paidAt: TODAY, method: "CASH", accountId: cash, keepRemainderAsCredit: true })).rejects.toMatchObject({ code: "FORBIDDEN" }); // credit needs refund permission
    const bank = (await createAccount(db, owner, { name: "البنك", type: "BANK", openingBalance: "0", countDate: inPrev(1), basis: "START_OF_DAY", confirmed: true })).id;
    const transfer = { kind: "TRANSFER", accountId: cash, toAccountId: bank, amount: "10", date: TODAY, idempotencyKey: randomUUID() };
    await expect(recordMovement(db, cashier, transfer)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(recordMovement(db, await createTestUser(db, "STAFF", undefined, ["treasury:view", "treasury:transfer"]), transfer)).resolves.toMatchObject({ created: true });
    // (51) Exports need «finance:export» AND the report's own permission.
    await expect(buildFinancialCsv(db, cashier, "customer-statement", { id: customerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const exporter = await createTestUser(db, "STAFF", undefined, ["finance:export", "orders:view"]);
    await expect(buildFinancialCsv(db, exporter, "customer-statement", { id: customerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(buildFinancialCsv(db, exporter, "department-profit", { from: TODAY, to: TODAY })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const csv = await buildFinancialCsv(db, owner, "customer-statement", { id: customerId });
    expect(csv.body.startsWith("﻿")).toBe(true);
    expect(csv.body).toContain("1000.00");

    // (57) A payment proof is stored privately and served only to people allowed to see the payment.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 9, 9, 9, 9]);
    const proof = await uploadFinancialAttachment(db, cashier, { bytes: png, name: "proof.png" }, "PAYMENT_PROOF");
    await collectCustomerPayment(db, cashier, { customerId, idempotencyKey: randomUUID(), amount: "100", paidAt: TODAY, method: "INSTAPAY", accountId: cash, reference: "IP-1", attachmentId: proof.id, allocations: [{ orderId, amount: "100" }] });
    expect(await canSeeAttachment(db, cashier, proof.id)).toBe(true);
    expect(await canSeeAttachment(db, tech, proof.id)).toBe(false);
    await expect(readFinancialAttachment(db, tech, proof.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await readFinancialAttachment(db, owner, proof.id)).bytes.byteLength).toBe(12);
    // Someone else's upload can't be linked to widen access.
    const other = await createTestUser(db, "STAFF", undefined, ["orders:view", "orders:view-prices", "customers:view", "payments:view", "payments:record"]);
    await expect(collectCustomerPayment(db, other, { customerId, idempotencyKey: randomUUID(), amount: "10", paidAt: TODAY, method: "CASH", accountId: cash, attachmentId: proof.id, allocations: [{ orderId, amount: "10" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
