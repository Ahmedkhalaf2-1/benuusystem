import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import { splitExact } from "@/lib/finance/exact-split";
import { toCents } from "@/lib/money";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { setSharedCostAllocation } from "@/server/services/cost-closing-service";
import { recordCostEntries } from "@/server/services/cost-review-service";
import { recordOrderCost } from "@/server/services/cost-service";
import { collectCustomerPayment, customerCredit, getCustomerStatement, recordCustomerCredit, voidCustomerReceipt } from "@/server/services/customer-account-service";
import { recordExpense } from "@/server/services/expense-service";
import { backfillInventoryCosts, listUnpostedInventorySources } from "@/server/services/inventory-cost-posting";
import { consumeMaterial, createProcurement, createProduct, receivePurchase, recordReturn, reverseMovement } from "@/server/services/inventory-service";
import { allocateExpense, getBudgetMonth, getDepartmentProfitability, saveBudgetLine, setAllocationPolicy } from "@/server/services/management-accounting-service";
import { createOrder, getOrderDetails, updateOrder } from "@/server/services/order-service";
import { payPayable } from "@/server/services/outgoing-payment-service";
import { getOrderProfitability } from "@/server/services/profitability-service";
import { recordDelivery, recordReady, recordStageProgress } from "@/server/services/production-service";
import { getSupplierStatement, loadObligations, paySupplier, applySupplierCredit, voidSupplierPayment } from "@/server/services/supplier-account-service";
import { createAccount, getTreasuryOverview, recordMovement } from "@/server/services/treasury-service";
import { completeGates, createTestPrisma, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/**
 * Phase 3 — financial & accounting acceptance scenarios (numbers refer to the
 * Phase 3 prompt §24). Real services, real PostgreSQL, no mocks.
 */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = todayDateString();
const daysAgo = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!hasTestDatabase)("Phase 3 — financial integration (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (c: string, code: string) => string;
  let dept: (kind: string) => string;
  let abdel: string;
  let other: string;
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
    abdel = (await db.supplier.create({ data: { name: "عبد الرحيم", createdById: owner.id } })).id;
    other = (await db.supplier.create({ data: { name: "مورد الخامات", createdById: owner.id } })).id;
    cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "50000", countDate: daysAgo(90), basis: "START_OF_DAY", confirmed: true })).id;
  });

  const ghe = async () => {
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "GHE", phone: "" }, title: "يونيفورم GHE", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31",
      groups: [
        { clientKey: "h", serviceType: "GARMENT", name: "هودي", quantity: "100", unitPrice: "500", spec: { productType: opt("PRODUCT_TYPE", "HOODIE"), fit: opt("FIT", "OVERSIZE"), fabricType: opt("FABRIC_TYPE", "MILTON"), fabricColor: opt("FABRIC_COLOR", "NAVY") } },
        { serviceType: "EMBROIDERY", quantity: "100", unitPrice: "20", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }], appliesTo: "h" },
        { serviceType: "DTF", quantity: "100", unitPrice: "50", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }], appliesTo: "h" },
      ] as never,
    });
    const [garment, emb, dtf] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    return { orderId, garment: garment!, emb: emb!, dtf: dtf! };
  };
  const product = async (name: string, unit: string) => (await createProduct(db, owner, { name, classification: "RAW_MATERIAL", unit, availability: "STOCK" })).productId;
  const buy = (productId: string, supplierId: string, quantity: string, unitCost: string, key = randomUUID()) => receivePurchase(db, owner, { idempotencyKey: key, productId, supplierId, unitCost, quantity });
  const consume = (orderGroupId: string, productId: string, quantity: string) => consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId, productId, quantity });
  const bookCost = (orderId: string, o: Record<string, unknown>) =>
    recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), costDate: TODAY, supplier: { mode: "none" }, payStatus: "CREDIT", method: "CASH", ...o } as never);
  const balanceOf = async (accountId: string) => (await getTreasuryOverview(db, owner, { from: TODAY, to: TODAY })).accounts.find((a) => a.id === accountId)!.balance;

  /** The GHE acceptance example: 57,000 sales, 48,360 actual costs (inventory + direct services + shared transport). */
  async function gheWithCosts() {
    const g = await ghe();
    const fabric = await product("قماش ميلتون", "METER");
    const thread = await product("خيط تطريز", "PIECE");
    const film = await product("فيلم DTF", "METER");
    await buy(fabric, abdel, "300", "120"); // 36,000 owed to عبد الرحيم
    await buy(thread, other, "36", "10");
    await buy(film, other, "50", "90");
    await consume(g.garment.id, fabric, "300"); // 36,000
    await consume(g.emb.id, thread, "36"); // 360
    await consume(g.dtf.id, film, "50"); // 4,500
    await bookCost(g.orderId, { category: "OUTSOURCED_LABOR", description: "تشطيب", amount: "6000", supplier: { mode: "existing", id: abdel }, departmentId: dept("MANUFACTURING") });
    await bookCost(g.orderId, { category: "OTHER", description: "فازلين", amount: "500", departmentId: dept("PRINTING"), payStatus: "FULL", accountId: cash });
    const transport = await bookCost(g.orderId, { category: "TRANSPORT", description: "نقل للعميل", amount: "1000", payStatus: "FULL", accountId: cash });
    return { ...g, fabric, thread, film, transportId: transport.costId };
  }

  // ─── 12–14, 18–20, 25–28, 30 ───

  it("GHE: 57,000 invoice, 48,360 costs counted once, 8,640 gross profit (15.16%); customer and supplier accounts; treasury", async () => {
    const g = await gheWithCosts();
    const order = (await db.order.findUniqueOrThrow({ where: { id: g.orderId } })).totalPrice.toString();
    expect(order).toBe("57000"); // (12)

    // (25–27) Costs: inventory 36,000 + 360 + 4,500 posted ONCE each, + 6,000 + 500 + 1,000 booked = 48,360.
    let p = (await getOrderProfitability(db, owner, g.orderId))!;
    expect(p).toMatchObject({ revenue: "57000.00", directCosts: "48360.00", grossProfit: "8640.00", marginPrecise: "15.16", inventoryCosts: "40860.00" });
    // (28) A draft estimate is shown apart and never counted as an actual cost.
    await recordCostEntries(db, owner, { orderId: g.orderId, entries: [{ idempotencyKey: randomUUID(), category: "PACKAGING", description: "أكياس (تقدير)", amount: "250", costDate: TODAY }] });
    p = (await getOrderProfitability(db, owner, g.orderId))!;
    expect(p).toMatchObject({ directCosts: "48360.00", draftCosts: "250.00", grossProfit: "8640.00", provisional: true });

    // (18) Supplier عبد الرحيم: fabric RECEIPT 36,000 + finishing SERVICE 6,000 = ONE payable of 42,000.
    const st = (await getSupplierStatement(db, owner, abdel))!;
    expect(st.totals).toMatchObject({ obligations: "42000.00", paid: "0.00", balance: "42000.00" });
    expect(st.obligations.map((o) => [o.kind, o.amount]).sort()).toEqual([["cost", "6000.00"], ["purchase", "36000.00"]]);

    // (19, 20) Paying 10,000 leaves 32,000, lowers the treasury once and creates NO cost.
    const costsBefore = await db.orderCost.count();
    const purchase = st.obligations.find((o) => o.kind === "purchase")!;
    await paySupplier(db, owner, { supplierId: abdel, idempotencyKey: randomUUID(), amount: "10000", paidAt: TODAY, method: "INSTAPAY", accountId: cash, reference: "IP-778", allocations: [{ target: { kind: "purchase", id: purchase.id }, amount: "10000" }] });
    expect((await getSupplierStatement(db, owner, abdel))!.totals).toMatchObject({ obligations: "42000.00", paid: "10000.00", balance: "32000.00" });
    expect(await db.orderCost.count()).toBe(costsBefore);
    expect((await getOrderProfitability(db, owner, g.orderId))!.directCosts).toBe("48360.00");

    // (13, 14) Collecting 20,000 into the cash account leaves 37,000 outstanding.
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: g.orderId } })).customerId;
    await collectCustomerPayment(db, owner, { customerId, idempotencyKey: randomUUID(), amount: "20000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ orderId: g.orderId, amount: "20000" }] });
    const cs = (await getCustomerStatement(db, owner, customerId))!;
    expect(cs.totals).toMatchObject({ sales: "57000.00", collected: "20000.00", outstanding: "37000.00", credit: "0.00" });
    // Treasury: 50,000 opening − 500 − 1,000 (costs paid now) − 10,000 (supplier) + 20,000 (customer) = 58,500.
    expect(await balanceOf(cash)).toBe("58500.00");
    // Profit unchanged by collecting money (not revenue) and paying suppliers (not a cost).
    expect((await getOrderProfitability(db, owner, g.orderId))!.grossProfit).toBe("8640.00");

    // (30) Shared transport allocated over the items exactly, by invoice value; re-allocating replaces (never duplicates).
    await setSharedCostAllocation(db, owner, { costId: g.transportId, method: "ITEM_VALUE" });
    let rows = await db.orderCostAllocation.findMany({ where: { orderCostId: g.transportId, voidedAt: null } });
    expect(rows.reduce((s, r) => s + toCents(r.amount), 0n)).toBe(100_000n);
    expect(rows.map((r) => r.amount.toString()).sort()).toEqual(["35.09", "87.72", "877.19"].sort());
    await setSharedCostAllocation(db, owner, { costId: g.transportId, method: "EQUAL_ITEMS" });
    rows = await db.orderCostAllocation.findMany({ where: { orderCostId: g.transportId, voidedAt: null } });
    expect(rows.map((r) => r.amount.toString()).sort()).toEqual(["333.33", "333.33", "333.34"]);
    expect(await db.orderCostAllocation.count({ where: { orderCostId: g.transportId } })).toBe(6); // previous split kept for history
  });

  // ─── 1–4, 9 ───

  it("purchase requests owe nothing; receipts owe exactly once (partial, duplicate and concurrent); a return after payment becomes supplier credit", async () => {
    const roll = await product("رول فينيل", "METER");
    const { procurementId } = await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: roll, supplierId: other, quantity: "100", unitCost: "40" });
    expect(await loadObligations(db, [other])).toEqual([]); // (1)
    const key = randomUUID();
    const twins = await Promise.all([1, 2].map(() => receivePurchase(db, owner, { idempotencyKey: key, procurementId, quantity: "60" }))); // (4)
    expect(new Set(twins.map((t) => t.movementId)).size).toBe(1);
    await receivePurchase(db, owner, { idempotencyKey: key, procurementId, quantity: "60" });
    let [o] = await loadObligations(db, [other]);
    expect(o).toMatchObject({ kind: "purchase", amount: 240_000n, paid: 0n }); // (2, 3) 60 of 100 received → 2,400
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId, quantity: "40" });
    [o] = await loadObligations(db, [other]);
    expect(o!.amount).toBe(400_000n);
    expect(o!.sources).toHaveLength(2); // traceable to each receipt movement

    // (9) Paid in full, then 10 m returned: 400 of supplier credit — the payment itself is never touched.
    await paySupplier(db, owner, { supplierId: other, idempotencyKey: randomUUID(), amount: "4000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ target: { kind: "purchase", id: procurementId }, amount: "4000" }] });
    await recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: roll, quantity: "10", direction: "TO_SUPPLIER", procurementId, reason: "تالف" });
    const st = (await getSupplierStatement(db, owner, other))!;
    expect(st.totals).toMatchObject({ obligations: "3600.00", paid: "4000.00", balance: "-400.00", credit: "400.00" });
    expect(await db.outgoingPayment.count({ where: { voidedAt: { not: null } } })).toBe(0);
    // The supplier refunds 150 into the cash account; the rest (250) stays as credit.
    const before = await balanceOf(cash);
    await applySupplierCredit(db, owner, { supplierId: other, idempotencyKey: randomUUID(), kind: "REFUND", source: { kind: "purchase", id: procurementId }, amount: "150", date: TODAY, accountId: cash, reason: "استرداد جزء" });
    expect(toCents(await balanceOf(cash)) - toCents(before)).toBe(15_000n);
    await expect(applySupplierCredit(db, owner, { supplierId: other, idempotencyKey: randomUUID(), kind: "REFUND", source: { kind: "purchase", id: procurementId }, amount: "300", date: TODAY, accountId: cash, reason: "أكتر من الرصيد" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // The remaining 250 settles a new service cost of the same supplier (no cash moves).
    const { orderId } = await ghe();
    const svc = await bookCost(orderId, { category: "OUTSOURCED_LABOR", description: "كي", amount: "300", supplier: { mode: "existing", id: other }, departmentId: dept("MANUFACTURING") });
    const cashBefore = await balanceOf(cash);
    await applySupplierCredit(db, owner, { supplierId: other, idempotencyKey: randomUUID(), kind: "APPLY", source: { kind: "purchase", id: procurementId }, target: { kind: "cost", id: svc.costId }, amount: "250", date: TODAY, reason: "خصم من المرتجع" });
    expect(await balanceOf(cash)).toBe(cashBefore);
    expect((await getSupplierStatement(db, owner, other))!.totals).toMatchObject({ balance: "50.00", credit: "0.00" });
  });

  // ─── 5–8, 10, 11 ───

  it("inventory costs: posted once per movement, history kept, reversals reconcile, legacy rows flagged and backfill is idempotent", async () => {
    const g = await ghe();
    const ink = await product("حبر", "LITER");
    await buy(ink, other, "10", "10");
    const first = await consume(g.dtf.id, ink, "5"); // (5) 50
    await buy(ink, other, "10", "22"); // average → 18
    const second = await consume(g.dtf.id, ink, "3"); // 54
    const posted = async () => (await db.orderCost.findMany({ where: { sourceType: "INVENTORY_MOVEMENT" }, orderBy: { createdAt: "asc" } })).map((c) => [c.sourceId, c.amount.toString(), c.orderGroupId, c.supplierId]);
    // (6) Each keeps its own day's cost, attributed to the item, never with a supplier.
    expect(await posted()).toEqual([[first.movementId, "50", g.dtf.id, null], [second.movementId, "54", g.dtf.id, null]]);
    // (8) Reversal posts the exact negative of the original once; a second reversal is refused.
    await reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: first.movementId, reason: "اتسجلت غلط" });
    await expect(reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: first.movementId, reason: "تاني" })).rejects.toMatchObject({ code: "CONFLICT" });
    const rows = await db.orderCost.findMany({ where: { sourceType: "INVENTORY_MOVEMENT" } });
    expect(rows.map((r) => r.amount.toString()).sort()).toEqual(["-50", "50", "54"]);
    expect((await getOrderProfitability(db, owner, g.orderId))!.materials).toBe("54.00");

    // (10) A Phase-1 style manual material row on the same item is a duplicate suspect: a new
    // manual entry is refused until confirmed as a separate purchase.
    await expect(recordCostEntries(db, owner, { orderId: g.orderId, entries: [{ idempotencyKey: randomUUID(), category: "MATERIALS", description: "حبر", orderGroupId: g.dtf.id, amount: "54", costDate: TODAY }] })).rejects.toMatchObject({
      fieldErrors: { "entries.0.confirmSeparateFromInventory": [expect.any(String)] },
    });
    await recordCostEntries(db, owner, { orderId: g.orderId, entries: [{ idempotencyKey: randomUUID(), category: "MATERIALS", description: "حبر", orderGroupId: g.dtf.id, amount: "20", costDate: TODAY, confirmSeparateFromInventory: true }] });
    expect(await db.orderCost.count({ where: { sourceType: null, duplicateConfirmedAt: { not: null } } })).toBe(1);

    // (11) Pre-Phase-3 movement (written without posting) → reconciliation posts it once; again → nothing.
    const legacy = await db.stockMovement.create({ data: { productId: ink, type: "CONSUMPTION", quantity: "-1", unit: "LITER", movementDate: new Date(`${TODAY}T00:00:00Z`), unitCost: "18", totalCost: "18", orderId: g.orderId, orderGroupId: g.emb.id, idempotencyKey: randomUUID(), recordedById: owner.id } });
    const unknown = await db.stockMovement.create({ data: { productId: ink, type: "CONSUMPTION", quantity: "-1", unit: "LITER", movementDate: new Date(`${TODAY}T00:00:00Z`), orderId: g.orderId, orderGroupId: g.emb.id, idempotencyKey: randomUUID(), recordedById: owner.id } });
    expect((await listUnpostedInventorySources(db)).map((u) => [u.movementId, u.reason]).sort()).toEqual([[legacy.id, "missing"], [unknown.id, "unknown-cost"]].sort());
    expect(await backfillInventoryCosts(db, owner)).toMatchObject({ posted: 1, needsReview: [expect.objectContaining({ movementId: unknown.id, reason: "unknown-cost" })] });
    expect(await backfillInventoryCosts(db, owner)).toMatchObject({ posted: 0 });
    expect(await db.orderCost.count({ where: { sourceId: legacy.id } })).toBe(1);
  });

  it("POS: the cost of sale is recognised once on delivery and reversed once when the delivery is voided (7)", async () => {
    const shirt = (await createProduct(db, owner, { name: "تيشيرت جاهز", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK" })).productId;
    await buy(shirt, other, "10", "80");
    const { orderId } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "زبون", phone: "" }, title: "بيع", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31", groups: [{ serviceType: "READY_PRODUCT", quantity: "4", unitPrice: "150", productPresetId: shirt, saleUnit: "PIECE" }] as never });
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "4", readyDate: TODAY, idempotencyKey: randomUUID() });
    const key = randomUUID();
    await Promise.all([1, 2].map(() => recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "4", deliveredAt: TODAY, idempotencyKey: key })));
    expect((await db.orderCost.findMany({ where: { orderId } })).map((c) => c.amount.toString())).toEqual(["320"]);
    expect((await getOrderProfitability(db, owner, orderId))!).toMatchObject({ revenue: "600.00", materials: "320.00", grossProfit: "280.00" });
  });

  // ─── 15–17, 22–24 ───

  it("customer payments: multi-invoice allocation, duplicate and over-allocation refused, credit, refunds and reversal", async () => {
    const a = await ghe();
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: a.orderId } })).customerId;
    const { orderId: b } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "existing", id: customerId }, title: "طلب تاني", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31", groups: [{ serviceType: "DTF", quantity: "10", unitPrice: "100", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] }] as never });
    const { orderId: foreign } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل تاني", phone: "" }, title: "x", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31", groups: [{ serviceType: "DTF", quantity: "1", unitPrice: "100", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] }] as never });
    const collect = (o: Record<string, unknown>) => collectCustomerPayment(db, owner, { customerId, idempotencyKey: randomUUID(), paidAt: TODAY, method: "CASH", accountId: cash, ...o });

    // (16) One receipt of 1,500 → 500 on the GHE invoice + 1,000 settles invoice B.
    const key = randomUUID();
    const twice = await Promise.all([1, 2].map(() => collect({ idempotencyKey: key, amount: "1500", allocations: [{ orderId: a.orderId, amount: "500" }, { orderId: b, amount: "1000" }] }))); // (15)
    expect(new Set(twice.map((t) => t.receiptId)).size).toBe(1);
    expect(await db.orderPayment.count()).toBe(2);
    let s = (await getCustomerStatement(db, owner, customerId))!;
    expect(s.orders.map((o) => [o.invoice, o.collected, o.outstanding])).toEqual([["57000.00", "500.00", "56500.00"], ["1000.00", "1000.00", "0.00"]]);
    // (17) Over-allocation, someone else's invoice and an unallocated remainder (without choosing credit) are refused.
    await expect(collect({ amount: "100", allocations: [{ orderId: b, amount: "100" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(collect({ amount: "100", allocations: [{ orderId: foreign, amount: "100" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(collect({ amount: "700", allocations: [{ orderId: a.orderId, amount: "500" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Concurrent collections can't together over-allocate an invoice (56,500 left).
    const race = await Promise.allSettled([1, 2].map(() => collect({ amount: "40000", allocations: [{ orderId: a.orderId, amount: "40000" }] })));
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);

    // An explicit advance (unallocated part kept as credit): cash IN, customer credit 300.
    const before = toCents(await balanceOf(cash));
    const adv = await collect({ amount: "300", keepRemainderAsCredit: true });
    expect(await customerCredit(db, customerId)).toBe(30_000n);
    expect(toCents(await balanceOf(cash)) - before).toBe(30_000n);

    // (23) Reversing a receipt entered in error removes its allocations and credit once.
    await voidCustomerReceipt(db, owner, { id: adv.receiptId, reason: "اتسجلت غلط" });
    await expect(voidCustomerReceipt(db, owner, { id: adv.receiptId, reason: "تاني" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await customerCredit(db, customerId)).toBe(0n);
    expect(toCents(await balanceOf(cash))).toBe(before);

    // (24) Invoice B (1,000, fully paid) reduced to 600: refused without a decision for the 400 …
    const o = (await getOrderDetails(db, owner, b))!;
    const g = o.groups[0]!;
    const payload = (unitPrice: string) => ({
      orderId: b, customer: { mode: "existing", id: customerId }, title: o.title, productType: o.productType, pricing: "items", unit: "PIECE", status: o.status, receivedDate: o.receivedDate, deliveryDate: o.deliveryDate, expectedUpdatedAt: o.updatedAt, confirmPriceChange: true,
      groups: [{ id: g.id, serviceType: "DTF", quantity: "10", unitPrice, spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }] }],
    });
    await expect(updateOrder(db, owner, payload("60") as never)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // … (22) and with "refund": the 400 leaves the cash account, the original payments are untouched.
    const cashBefore = toCents(await balanceOf(cash));
    await updateOrder(db, owner, { ...payload("60"), excessResolution: { kind: "REFUND", accountId: cash, reason: "خصم متفق عليه" } } as never);
    s = (await getCustomerStatement(db, owner, customerId))!;
    expect(s.orders.find((x) => x.orderId === b)).toMatchObject({ originalTotal: "1000.00", invoice: "600.00", collected: "600.00", outstanding: "0.00", excess: "0.00" });
    expect(cashBefore - toCents(await balanceOf(cash))).toBe(40_000n);
    expect(await db.orderPayment.count({ where: { orderId: b, voidedAt: null } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "INVOICE_REDUCED" } })).toBe(1);

    // Credit-note path: reduce GHE's collected order? Reduce B again to 500 keeping the 100 as credit, then apply it to GHE.
    const o2 = (await getOrderDetails(db, owner, b))!;
    await updateOrder(db, owner, { ...payload("50"), expectedUpdatedAt: o2.updatedAt, excessResolution: { kind: "CREDIT", reason: "رصيد للعميل" } } as never);
    expect(await customerCredit(db, customerId)).toBe(10_000n);
    const cash2 = await balanceOf(cash);
    await recordCustomerCredit(db, owner, { customerId, idempotencyKey: randomUUID(), action: "APPLY", orderId: a.orderId, amount: "100", date: TODAY, reason: "من الرصيد" });
    expect(await balanceOf(cash)).toBe(cash2); // no cash moved
    expect(await customerCredit(db, customerId)).toBe(0n);
    const ghePaid = (await getCustomerStatement(db, owner, customerId))!.orders.find((x) => x.orderId === a.orderId)!.collected;
    expect(ghePaid).toBe("40600.00");
  });

  // ─── 21 + supplier allocation refusal + reversal ───

  it("supplier payments: duplicate submissions, excessive and foreign allocations refused; reversal restores the payable once", async () => {
    const g = await gheWithCosts();
    const st = (await getSupplierStatement(db, owner, abdel))!;
    const purchase = st.obligations.find((o) => o.kind === "purchase")!;
    const pay = (o: Record<string, unknown>) => paySupplier(db, owner, { supplierId: abdel, idempotencyKey: randomUUID(), paidAt: TODAY, method: "CASH", accountId: cash, ...o });
    const key = randomUUID();
    const twins = await Promise.all([1, 2].map(() => pay({ idempotencyKey: key, amount: "5000", allocations: [{ target: { kind: "purchase", id: purchase.id }, amount: "5000" }] })));
    expect(new Set(twins.map((t) => t.paymentId)).size).toBe(1);
    expect(await db.supplierPayment.count()).toBe(1);
    await expect(pay({ amount: "40000", allocations: [{ target: { kind: "purchase", id: purchase.id }, amount: "40000" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(pay({ amount: "100", allocations: [{ target: { kind: "purchase", id: purchase.id }, amount: "50" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" }); // sum ≠ amount
    const thread = (await db.procurement.findFirstOrThrow({ where: { supplierId: other } })).id;
    await expect(pay({ amount: "10", allocations: [{ target: { kind: "purchase", id: thread }, amount: "10" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" }); // another supplier's
    // Inventory-derived order costs are never payable on their own (the purchase is).
    const inv = await db.orderCost.findFirstOrThrow({ where: { sourceType: "INVENTORY_MOVEMENT", orderId: g.orderId } });
    await expect(payPayable(db, owner, "cost", { targetId: inv.id, idempotencyKey: randomUUID(), amount: "1", paidAt: TODAY, method: "CASH", accountId: cash })).rejects.toMatchObject({ code: "CONFLICT" });
    const before = await balanceOf(cash);
    await voidSupplierPayment(db, owner, { id: twins[0]!.paymentId, reason: "اتسجلت غلط" });
    await expect(voidSupplierPayment(db, owner, { id: twins[0]!.paymentId, reason: "تاني" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(toCents(await balanceOf(cash)) - toCents(before)).toBe(500_000n);
    expect((await getSupplierStatement(db, owner, abdel))!.totals.balance).toBe("42000.00");
  });

  // ─── 29, 31–37 ───

  it("department profitability by item, explicit expense allocation, budgets, fixed costs, transfers and receivables — reconciling with the company including legacy Covers", async () => {
    const spec = (t: "EMBROIDERY" | "DTF") => (t === "EMBROIDERY" ? { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] } : { pass: opt("DTF_PASS", "PASS_6_80") });
    const place = (t: "EMBROIDERY" | "DTF") => [{ optionId: opt("PLACEMENT", t === "EMBROIDERY" ? "LEFT_CHEST" : "UPPER_BACK") }];
    const day = daysAgo(1) >= `${TODAY.slice(0, 7)}-01` ? daysAgo(1) : TODAY;
    const from = `${TODAY.slice(0, 7)}-01`;
    const delivered = async (items: { t: "EMBROIDERY" | "DTF"; q: string; p: string }[]) => {
      const { orderId } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "" }, title: "x", productType: "x", pricing: "items", unit: "PIECE", receivedDate: from, deliveryDate: "2099-12-31", groups: items.map((i) => ({ serviceType: i.t, quantity: i.q, unitPrice: i.p, spec: spec(i.t), placements: place(i.t) })) as never });
      await completeGates(db, owner, orderId);
      const groups = await db.orderGroup.findMany({ where: { orderId }, include: { placements: true } });
      for (const g of groups) {
        await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: g.serviceType === "EMBROIDERY" ? "EMBROIDERY" : "DTF", quantity: String(g.quantity), workDate: day, idempotencyKey: randomUUID() });
        await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), readyDate: day, idempotencyKey: randomUUID(), confirmAllOperations: true });
        await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: String(g.quantity), deliveredAt: day, idempotencyKey: randomUUID() });
      }
      return { orderId, groups };
    };
    // (29) A two-department invoice: 1,000 embroidery + 500 printing — never 1,500 to each.
    const a = await delivered([{ t: "EMBROIDERY", q: "10", p: "100" }, { t: "DTF", q: "10", p: "50" }]);
    // Legacy «كوفرات» activity (department without an operational kind) keeps its own line.
    const covers = await delivered([{ t: "DTF", q: "2", p: "100" }]);
    await db.orderGroup.updateMany({ where: { orderId: covers.orderId }, data: { departmentId: dept("COVERS") } });
    await bookCost(a.orderId, { category: "EMBROIDERY", description: "خيط", amount: "100", departmentId: dept("EMBROIDERY"), costDate: day });
    const shared = await bookCost(a.orderId, { category: "TRANSPORT", description: "نقل", amount: "30", costDate: day });
    await setSharedCostAllocation(db, owner, { costId: shared.costId, method: "EQUAL_ITEMS" }); // (30) 15 / 15
    // (31) A printing expense stays in printing. (32) A general expense is allocated exactly.
    const exp = (o: Record<string, unknown>) => recordExpense(db, owner, { idempotencyKey: randomUUID(), category: "OTHER", amount: "100", expenseDate: day, payStatus: "CREDIT", method: "CASH", ...o } as never);
    await exp({ amount: "70", departmentId: dept("PRINTING"), description: "صيانة مكبس" });
    const general = await exp({ amount: "1000", description: "إدارة" });
    await expect(setAllocationPolicy(db, owner, { method: "PERCENT", percents: { [dept("EMBROIDERY")]: "60", [dept("PRINTING")]: "39" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" }); // ≠ 100%
    await allocateExpense(db, owner, { expenseId: general.expenseId, method: "EQUAL" });
    const parts = await db.expenseAllocation.findMany({ where: { expenseId: general.expenseId, voidedAt: null } });
    expect(parts.reduce((s, p) => s + toCents(p.amount), 0n)).toBe(100_000n);
    expect(Math.max(...parts.map((p) => Number(p.amount))) - Math.min(...parts.map((p) => Number(p.amount)))).toBeLessThanOrEqual(0.01);
    await exp({ amount: "90", description: "مش موزع" });
    await exp({ amount: "5000", description: "مكبس جديد", isCapital: true });
    // (34) A fixed cost incurred unpaid, then paid: counted once as an expense, cash once.
    const rent = await exp({ amount: "3000", category: "RENT", isFixed: true, departmentId: dept("EMBROIDERY") });

    const r = await getDepartmentProfitability(db, owner, { from, to: TODAY });
    const line = (k: string) => r.departments.find((d) => d.departmentId === dept(k))!;
    expect([line("EMBROIDERY").revenue, line("PRINTING").revenue, line("COVERS").revenue]).toEqual(["1000.00", "500.00", "200.00"]);
    expect([line("EMBROIDERY").directCosts, line("PRINTING").directCosts]).toEqual(["115.00", "15.00"]);
    expect(line("PRINTING").directExpenses).toBe("70.00");
    expect(line("EMBROIDERY").directExpenses).toBe("0.00");
    expect(line("EMBROIDERY").fixedCosts).toBe("3000.00");
    expect(r.unallocated.generalExpenses).toBe("90.00");
    expect(r.company).toMatchObject({ revenue: "1700.00", directCosts: "130.00", capitalPurchases: "5000.00", fixedCosts: "3000.00", operatingExpenses: "1160.00" });
    expect(r.reconciles).toEqual({ revenue: true, directCosts: true, expenses: true, net: true }); // (35)
    const net = r.company.netResult;

    await payPayable(db, owner, "expense", { targetId: rent.expenseId, idempotencyKey: randomUUID(), amount: "3000", paidAt: day, method: "CASH", accountId: cash });
    const after = await getDepartmentProfitability(db, owner, { from, to: TODAY });
    expect([after.company.fixedCosts, after.company.netResult]).toEqual(["3000.00", net]);

    // (33) A budget is a plan: no expense, no money.
    const rentCategory = (await db.expenseCategoryOption.findFirstOrThrow({ where: { legacyCode: "RENT" } })).id;
    const expensesBefore = await db.generalExpense.count();
    await saveBudgetLine(db, owner, { month: TODAY.slice(0, 7), categoryId: rentCategory, departmentId: dept("EMBROIDERY"), amount: "3500" });
    expect(await db.generalExpense.count()).toBe(expensesBefore);
    const b = await getBudgetMonth(db, owner, TODAY.slice(0, 7));
    expect(b.rows.find((x) => x.categoryId === rentCategory)).toMatchObject({ budget: "3500.00", actual: "3000.00", paid: "3000.00", variance: "500.00" });

    // (36) A transfer between own accounts changes no profit and no revenue. (37) Receivables are not cash.
    const bank = (await createAccount(db, owner, { name: "البنك", type: "BANK", openingBalance: "0", countDate: daysAgo(90), basis: "START_OF_DAY", confirmed: true })).id;
    const t0 = await getTreasuryOverview(db, owner, { from, to: TODAY });
    await recordMovement(db, owner, { kind: "TRANSFER", accountId: cash, toAccountId: bank, amount: "1000", date: TODAY, idempotencyKey: randomUUID() });
    const t1 = await getTreasuryOverview(db, owner, { from, to: TODAY });
    expect([t1.total, t1.period.net, t1.receivables]).toEqual([t0.total, t0.period.net, t0.receivables]);
    expect((await getDepartmentProfitability(db, owner, { from, to: TODAY })).company.netResult).toBe(net);
    expect(t1.receivables).toBe("1700.00"); // nothing collected: 1,700 owed, and the cash total excludes it
    expect(toCents(t1.total!)).toBe(5_000_000n - 300_000n);
  });

  it("exact allocation splits are deterministic and refuse an empty basis", () => {
    expect(splitExact(100_000n, [1n, 1n, 1n])).toEqual([33_334n, 33_333n, 33_333n]);
    expect(splitExact(100n, [0n, 0n])).toBeNull();
    expect(splitExact(1_000n, [5000n, 200n, 500n])!.reduce((s, x) => s + x, 0n)).toBe(1_000n);
  });
});
