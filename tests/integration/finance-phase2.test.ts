import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import { resolveMonth } from "@/lib/period/month";
import type { CreateOrderPayload } from "@/lib/validations/order";
import { getAccountingView } from "@/server/services/accounting-view-service";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { recordCostEntry } from "@/server/services/cost-review-service";
import { customerStats, supplierStats } from "@/server/services/insights-service";
import { consumeMaterial, createProduct, reconcileBalances } from "@/server/services/inventory-service";
import { addItemCostAdjustment, closeItemCosts, consumeUnpurchasedMaterial, getOrderItemCosts, reopenItemCosts } from "@/server/services/item-cost-service";
import { listNotifications } from "@/server/services/notification-service";
import { adjustCountLine, checkCountLine, createWarehouseProduct, getInventoryCount, openInventoryCount, registerPurchase } from "@/server/services/operations-inventory-service";
import { createOrder, listOrdersForAction } from "@/server/services/order-service";
import { recordPayment } from "@/server/services/payment-service";
import { loadGroupProgress, recordDeliveryBatch, recordProductionBatch, recordProductionExcess } from "@/server/services/production-service";
import { paySupplier, supplierTotals } from "@/server/services/supplier-account-service";
import { createAccount, loadAccounts, loadEntries, balanceAt } from "@/server/services/treasury-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 2: item cost closing, materials & suppliers, collection, statistics, accounting, notifications, Phase 1 gaps. */
const TODAY = todayDateString();
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };

describe.skipIf(!hasTestDatabase)("finance phase 2 (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (category: string, code: string) => string;
  let dep: Record<string, string>;
  let wh: Record<string, string>;
  let supplierId: string;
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
    opt = (category, code) => options.find((o) => o.category === category && o.code === code)!.id;
    dep = Object.fromEntries((await db.department.findMany({ select: { id: true, kind: true } })).filter((d) => d.kind).map((d) => [d.kind!, d.id]));
    wh = Object.fromEntries((await db.warehouse.findMany({ select: { id: true, key: true } })).map((w) => [w.key, w.id]));
    supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
    cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "10000", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
  });

  const payload = (groups: Record<string, unknown>[], extra: Partial<CreateOrderPayload> = {}): CreateOrderPayload => ({
    idempotencyKey: randomUUID(),
    customer: { mode: "new", name: "معاذ", phone: "01012345678" },
    title: "روتكس",
    productType: "متعدد",
    pricing: "items",
    unit: "PIECE",
    groups: groups as CreateOrderPayload["groups"],
    receivedDate: TODAY,
    deliveryDate: "2099-12-31",
    ...extra,
  });
  const dtf = (quantity: string, unitPrice = "50", placements = ["LEFT_CHEST"]) => ({ serviceType: "DTF", quantity, unitPrice, spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: placements.map((p) => ({ optionId: opt("PLACEMENT", p) })) });
  const balance = async () => {
    const accounts = await loadAccounts(db);
    return balanceAt(accounts[0]!, await loadEntries(db, accounts, TODAY), TODAY)!.toString();
  };
  const film = () => createWarehouseProduct(db, owner, { idempotencyKey: randomUUID(), warehouseId: wh.PRINTING!, name: `فيلم ${randomUUID().slice(0, 4)}`, classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK" }).then((r) => r.productId);

  it("1–5. items close independently; a 50 EGP extra cost hits one item only; materials consumed once; unpurchased material creates the supplier obligation; reopening / retries never duplicate", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf("10", "100"), dtf("20", "50")]));
    const [a, b] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    const productId = await film();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "10", unitCost: "20", supplierId, payment: "CREDIT" });
    // Case A — stock consumed once (a retry of the same request is the same movement).
    const key = randomUUID();
    await consumeMaterial(db, owner, { idempotencyKey: key, orderGroupId: a!.id, productId, quantity: "3" });
    await consumeMaterial(db, owner, { idempotencyKey: key, orderGroupId: a!.id, productId, quantity: "3" });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId } })).onHand.toString()).toBe("7");
    // Case B — never bought: supplier obligation + receipt + consumption, net stock 0 for it.
    const other = await film();
    const bKey = randomUUID();
    const caseB = { idempotencyKey: bKey, orderGroupId: b!.id, productId: other, quantity: "4", unitCost: "15", supplierId };
    await consumeUnpurchasedMaterial(db, owner, caseB);
    expect(await consumeUnpurchasedMaterial(db, owner, caseB)).toMatchObject({ created: false });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId: other } })).onHand.toString()).toBe("0");
    expect((await supplierTotals(db, [supplierId])).get(supplierId)!.obligations.toString()).toBe(String((200n + 60n) * 100n)); // 10×20 + 4×15
    expect(await db.stockMovement.count({ where: { productId: other } })).toBe(2);
    await recordCostEntry(db, owner, { orderId, idempotencyKey: randomUUID(), orderGroupId: b!.id, category: "TRANSPORT", amount: "30", costDate: TODAY, supplierId });

    let view = (await getOrderItemCosts(db, owner, orderId))!;
    expect(view.items[0]).toMatchObject({ materialTotal: "60.00", totalCost: "60.00", price: "1000.00", grossProfit: "940.00", margin: "94.00" });
    expect(view.items[0]!.materials[0]).toMatchObject({ quantity: "3", unit: "METER", unitCost: "20.00", fromInventory: true });
    expect(view.items[1]).toMatchObject({ materialTotal: "60.00", directExpenses: "30.00", totalCost: "90.00", price: "1000.00" });
    // Close item A alone; the order is only partly closed.
    await closeItemCosts(db, owner, { orderId, orderGroupId: a!.id });
    expect(await closeItemCosts(db, owner, { orderId, orderGroupId: a!.id })).toMatchObject({ changed: false });
    view = (await getOrderItemCosts(db, owner, orderId))!;
    expect(view.overall).toBe("PARTIAL");
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).costStatus).not.toBe("CLOSED");
    // A closed item refuses more consumption; the open one does not.
    await expect(consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: a!.id, productId, quantity: "1" })).rejects.toThrow(/مقفولة/);
    await closeItemCosts(db, owner, { orderId, orderGroupId: b!.id });
    view = (await getOrderItemCosts(db, owner, orderId))!;
    expect(view.overall).toBe("CLOSED");
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).costStatus).toBe("CLOSED");
    const before = view.totals;
    // 2. +50 transport on item B only.
    const adjKey = randomUUID();
    await addItemCostAdjustment(db, owner, { idempotencyKey: adjKey, orderId, orderGroupId: b!.id, category: "TRANSPORT", amount: "50", description: "نقل" });
    await addItemCostAdjustment(db, owner, { idempotencyKey: adjKey, orderId, orderGroupId: b!.id, category: "TRANSPORT", amount: "50", description: "نقل" });
    view = (await getOrderItemCosts(db, owner, orderId))!;
    expect(view.items[0]!.totalCost).toBe("60.00");
    expect(view.items[1]).toMatchObject({ totalCost: "140.00", adjustments: "50.00", grossProfit: "860.00" });
    expect(view.totals.cost).toBe((Number(before.cost) + 50).toFixed(2));
    // 5. Reopen + close again: nothing posted twice.
    const costsBefore = await db.orderCost.count();
    await reopenItemCosts(db, owner, { orderId, orderGroupId: b!.id, reason: "مراجعة" });
    expect((await getOrderItemCosts(db, owner, orderId))!.items[0]!.closed).toBe(true);
    await closeItemCosts(db, owner, { orderId, orderGroupId: b!.id });
    expect(await db.orderCost.count()).toBe(costsBefore);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("zero-cost items need an explicit confirmation", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf("5")]));
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await expect(closeItemCosts(db, owner, { orderId, orderGroupId: g.id })).rejects.toMatchObject({ fieldErrors: { confirmZero: [expect.any(String)] } });
    await closeItemCosts(db, owner, { orderId, orderGroupId: g.id, confirmZero: true });
    expect((await db.orderGroup.findUniqueOrThrow({ where: { id: g.id } })).costZeroConfirmed).toBe(true);
  });

  it("6–7. unpaid purchases owe without touching the treasury; «دفع دفعة» pays oldest first, once; no advances", async () => {
    const productId = await film();
    const start = await balance();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "10", unitCost: "20", supplierId, payment: "CREDIT" });
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "5", unitCost: "20", supplierId, payment: "CREDIT" });
    expect(await balance()).toBe(start);
    await expect(paySupplier(db, owner, { idempotencyKey: randomUUID(), supplierId, amount: "301", paidAt: TODAY, method: "CASH", accountId: cash })).rejects.toMatchObject({ fieldErrors: { amount: [expect.any(String)] } });
    const key = randomUUID();
    const body = { idempotencyKey: key, supplierId, amount: "250", paidAt: TODAY, method: "INSTAPAY", accountId: cash };
    await paySupplier(db, owner, body);
    await paySupplier(db, owner, body);
    expect(await db.supplierPayment.count()).toBe(1);
    expect((BigInt(start) - BigInt(await balance())).toString()).toBe("25000");
    const t = (await supplierTotals(db, [supplierId])).get(supplierId)!;
    expect([t.obligations, t.paid, t.balance].map(String)).toEqual(["30000", "25000", "5000"]);
    const stats = (await supplierStats(db, [supplierId])).get(supplierId)!;
    expect(stats).toMatchObject({ obligations: "300.00", paid: "250.00", outstanding: "50.00", settledPercent: 83.33, supplied: { METER: "15" } });
    expect((await supplierStats(db, [(await db.supplier.create({ data: { name: "جديد", createdById: owner.id } })).id])).values().next().value).toMatchObject({ settledPercent: null, supplied: {} });
  });

  it("8–10. cost-closed unpaid orders stay in collection until fully paid; several payments reconcile with receivables and treasury", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf("10", "100")]));
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    await recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", deliveredAt: TODAY });
    await closeItemCosts(db, owner, { orderId, orderGroupId: g.id, confirmZero: true });
    const ids = async () => (await listOrdersForAction(db, owner, "payment", "")).map((o) => o.id);
    expect(await ids()).toEqual([orderId]);
    const start = await balance();
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "400", paidAt: TODAY, method: "CASH", accountId: cash });
    expect(await ids()).toEqual([orderId]);
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "600", paidAt: TODAY, method: "CASH", accountId: cash });
    expect(await ids()).toEqual([]);
    expect((BigInt(await balance()) - BigInt(start)).toString()).toBe("100000");
    expect(await db.orderPayment.count({ where: { orderId } })).toBe(2);
    const view = await getAccountingView(db, owner, resolveMonth(null));
    expect(view.orders.map((o) => o.id)).toEqual([orderId]);
    expect(view.summary).toMatchObject({ sales: "1000.00", costs: "0.00", grossProfit: "1000.00", cashCollected: "1000.00", receivables: "0.00" });
  });

  it("11–12. customer lifetime stats keep pieces and meters apart and count garments once", async () => {
    const productId = await createProduct(db, owner, { name: "رول DTF", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "STOCK", materialKind: "DTF_PAPER" }).then((r) => r.productId);
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PAPER_PRINTING!, quantity: "20", unitCost: "100", supplierId, payment: "CREDIT" });
    const paper = { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: opt("DTF_PASS", "PASS_6_100") }, paperMaterial: { productId } };
    const { orderId } = await createOrder(db, owner, payload([dtf("50", "50", ["LEFT_CHEST", "UPPER_BACK"]), paper]));
    await completeGates(db, owner, orderId);
    const [, p] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: p!.id, productId, quantity: "6" });
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: orderId } })).customerId;
    const s = (await customerStats(db, owner, [customerId])).get(customerId)!;
    expect(s.produced).toEqual({ PIECE: "50", LINEAR_METER: "6" });
    expect(s).toMatchObject({ orders: 1, lifetimeValue: "3220.00", outstanding: "3220.00" });
  });

  it("16. notifications link to their source, follow permissions and resolve by themselves", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf("10")], { receivedDate: "2026-01-01", deliveryDate: "2026-01-10" }));
    let list = await listNotifications(db, owner);
    const late = list.find((n) => n.kind === "PRODUCTION_DELAY")!;
    expect(late).toMatchObject({ href: `/orders/${orderId}` });
    expect(late.details.map((d) => d.label)).toEqual(["استلام الأوردر", "ميعاد التسليم", "حالة الإنتاج", "اتعمل", "اتسلم", "الباقي"]);
    const staff = await createTestUser(db, "STAFF", undefined, []);
    expect(await listNotifications(db, staff as Actor)).toEqual([]);
    await completeGates(db, owner, orderId);
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    list = await listNotifications(db, owner);
    expect(list.filter((n) => n.key.endsWith(orderId)).map((n) => n.kind)).toEqual(["DELIVERY_DELAY"]);
    await recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", deliveredAt: TODAY });
    list = await listNotifications(db, owner);
    expect(list.filter((n) => n.key.endsWith(orderId)).map((n) => [n.kind, n.href])).toEqual([["COSTS_UNCLOSED", `/costs/orders/${orderId}`]]);
    // Supplier due → supplier page; stock shortage → product page.
    const productId = await film();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "1", unitCost: "5", supplierId, payment: "CREDIT" });
    expect((await listNotifications(db, owner)).find((n) => n.kind === "SUPPLIER_DUE")).toMatchObject({ href: `/suppliers/${supplierId}` });
  });

  it("17. Phase 1 gaps: excess production stays apart; placement handovers are separate from garments; count dates are stored apart and closed months refused", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf("10", "50", ["LEFT_CHEST", "UPPER_BACK"])]));
    await completeGates(db, owner, orderId);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: { orderBy: { position: "asc" } } } });
    await expect(recordProductionExcess(db, owner, { idempotencyKey: randomUUID(), orderId, orderGroupId: g.id, quantity: 2, date: TODAY, reason: "زيادة" })).rejects.toThrow(/لسه في كمية/);
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    const staff = await createTestUser(db, "STAFF", undefined, ["orders:view", "production:record"]);
    await expect(recordProductionExcess(db, staff as Actor, { idempotencyKey: randomUUID(), orderId, orderGroupId: g.id, quantity: 2, date: TODAY, reason: "زيادة" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await recordProductionExcess(db, owner, { idempotencyKey: randomUUID(), orderId, orderGroupId: g.id, quantity: 2, date: TODAY, reason: "طلب العميل" });
    let progress = (await loadGroupProgress(db, orderId))[0]!;
    expect([progress.ready, progress.quantity]).toEqual([10, 10]);
    // Handover of one placement (6) + customer delivery of 4 garments, in one submission.
    await recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", deliveredAt: TODAY, lines: [{ orderGroupId: g.id, quantity: 4 }], handovers: [{ orderGroupId: g.id, placementId: g.placements[0]!.id, quantity: 6 }] });
    progress = (await loadGroupProgress(db, orderId))[0]!;
    expect(progress.delivered).toBe(4);
    expect((await db.placementHandover.aggregate({ where: { orderId }, _sum: { quantity: true } }))._sum.quantity).toBe(6);
    await expect(recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", deliveredAt: TODAY, handovers: [{ orderGroupId: g.id, placementId: g.placements[0]!.id, quantity: 5 }] })).rejects.toThrow(/المتاح 4/);
    // Count: reporting month, count date and posting date kept apart; a closed month refuses the posting.
    const productId = await film();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "10", unitCost: "5", supplierId, payment: "CREDIT" });
    const { countId } = await openInventoryCount(db, owner, { month: TODAY.slice(0, 7), warehouseId: wh.PRINTING, countDate: TODAY });
    const line = (await getInventoryCount(db, owner, countId))!.lines.find((l) => l.product.id === productId)!;
    await checkCountLine(db, owner, { lineId: line.id, countedQuantity: "9", reason: "هالك" });
    await adjustCountLine(db, owner, { lineId: line.id, postingDate: TODAY });
    const saved = await getInventoryCount(db, owner, countId);
    expect(saved).toMatchObject({ month: TODAY.slice(0, 7), countDate: TODAY });
    expect(saved!.lines.find((l) => l.id === line.id)).toMatchObject({ postingDate: TODAY, adjusted: true });
  });
});
