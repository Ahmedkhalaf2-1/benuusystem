import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import {
  cancelProcurement,
  consumeMaterial,
  createProcurement,
  createProduct,
  getProduct,
  listMovements,
  listOpenRequirements,
  listProcurements,
  listProducts,
  receivePurchase,
  reconcileBalances,
  recordAdjustment,
  recordOpeningBalance,
  recordReturn,
  reverseMovement,
  supplierObligations,
  updateProduct,
} from "@/server/services/inventory-service";
import { createOrder, updateOrder, getOrderDetails } from "@/server/services/order-service";
import { createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 2 — inventory products, the stock ledger, made-to-order procurement (tests 1–14, 19, 20, 42). */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = new Date().toISOString().slice(0, 10);

describe.skipIf(!hasTestDatabase)("inventory & stock ledger (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let supplierId: string;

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
    supplierId = (await db.supplier.create({ data: { name: "مورد الخامات", createdById: owner.id } })).id;
  });

  const product = async (extra: Record<string, unknown> = {}) =>
    (await createProduct(db, owner, { name: `منتج ${randomUUID().slice(0, 6)}`, classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK", ...extra })).productId;
  const opening = (productId: string, quantity: string, extra: Record<string, unknown> = {}) => recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId, quantity, ...extra });
  const balance = async (productId: string, size = "") => {
    const b = await db.stockBalance.findUnique({ where: { productId_sizeLabel: { productId, sizeLabel: size } } });
    return { onHand: b?.onHand.toString() ?? "0", reserved: b?.reserved.toString() ?? "0" };
  };
  const expectReconciled = async () => expect(await reconcileBalances(db)).toEqual([]);

  async function orderWith(groups: Record<string, unknown>[]) {
    return createOrder(db, owner, {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "عميل", phone: "" },
      title: "أوردر",
      productType: "x",
      pricing: "items",
      unit: "PIECE",
      groups: groups as never,
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
    });
  }

  // ─── 1. Products & classification ───

  it("creates classified products in the one catalog (POS presets included) with validated unit, sizes and supplier", async () => {
    const id = await product({ name: "حبر سلك أبيض", classification: "RAW_MATERIAL", unit: "LITER", category: "خامات طباعة", minStock: "5", defaultSupplierId: supplierId });
    const tshirt = await product({ name: "تيشيرت قطن", classification: "PRODUCT_FOR_SALE", unit: "PIECE", sizes: ["S", "M", "L"] });
    const list = await listProducts(db, owner, {});
    expect(list.find((p) => p.id === id)).toMatchObject({ classification: "RAW_MATERIAL", unit: "LITER", category: "خامات طباعة", minStock: "5", low: true });
    expect(list.find((p) => p.id === tshirt)?.sizes).toEqual(["S", "M", "L"]);
    // The older «منتج جاهز» presets are the same catalog (no parallel table), made-to-order by default.
    expect(list.find((p) => p.name === "تيشيرت")).toMatchObject({ classification: "PRODUCT_FOR_SALE", availability: "MADE_TO_ORDER" });
    await expect(product({ name: "حبر سلك أبيض" })).rejects.toMatchObject({ fieldErrors: { name: [expect.any(String)] } });
    await expect(product({ sizes: ["XXXXL"] })).rejects.toMatchObject({ fieldErrors: { sizes: [expect.any(String)] } });
    await expect(product({ materialKind: "DTF_PAPER", unit: "KG" })).rejects.toMatchObject({ fieldErrors: { unit: [expect.any(String)] } });
    // Viewing needs a permission; managing another.
    const viewer = await createTestUser(db, "STAFF", undefined, ["inventory:view"]);
    await expect(createProduct(db, viewer, { name: "x", classification: "RAW_MATERIAL", unit: "PIECE", availability: "STOCK" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listProducts(db, await createTestUser(db, "STAFF", undefined, []), {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.auditLog.count({ where: { action: "INVENTORY_PRODUCT_CREATED" } })).toBe(2);
  });

  // ─── 2 & 3. Sized balances; decimals vs whole numbers ───

  it("keeps stock per size and validates decimal vs whole-number units", async () => {
    const shirt = await product({ classification: "PRODUCT_FOR_SALE", unit: "PIECE", sizes: ["M", "L"] });
    await opening(shirt, "10", { size: "M" });
    await opening(shirt, "4", { size: "L" });
    await expect(opening(shirt, "1", { size: "XL" })).rejects.toMatchObject({ fieldErrors: { size: [expect.any(String)] } });
    await expect(opening(shirt, "1")).rejects.toMatchObject({ fieldErrors: { size: [expect.any(String)] } });
    await expect(opening(shirt, "2.5", { size: "M" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const p = (await getProduct(db, owner, shirt))!;
    expect(p.balances.map((b) => [b.size, b.onHand])).toEqual([["M", "10"], ["L", "4"]]);
    const vinyl = await product({ unit: "METER" });
    await opening(vinyl, "12.375");
    expect((await balance(vinyl)).onHand).toBe("12.375");
    await expect(opening(await product({ unit: "METER" }), "1.2345")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // A size with stock can't be removed; the unit can't change after stock moved.
    await expect(updateProduct(db, owner, shirt, { name: "x", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK", sizes: ["M"] })).rejects.toMatchObject({ fieldErrors: { sizes: [expect.any(String)] } });
    await expect(updateProduct(db, owner, vinyl, { name: "y", classification: "RAW_MATERIAL", unit: "KG", availability: "STOCK" })).rejects.toMatchObject({ fieldErrors: { unit: [expect.any(String)] } });
    await expectReconciled();
  });

  // ─── 4, 5, 6, 13. Opening, receipt, consumption; vinyl 50 − 30 = 20 ───

  it("vinyl: 50 m opening, 30 m consumed on an order → 20 m left; never below zero", async () => {
    const vinyl = await product({ name: "فينيل أبيض", unit: "METER", availability: "STOCK" });
    await opening(vinyl, "50", { unitCost: "12" });
    await expect(opening(vinyl, "5")).rejects.toMatchObject({ code: "CONFLICT" }); // opening once
    const { orderId } = await orderWith([{ serviceType: "EMBROIDERY", quantity: "10", unitPrice: "20", spec: { threadTypes: [(await db.optionValue.findFirstOrThrow({ where: { category: "THREAD_TYPE" } })).id], threadColors: [(await db.optionValue.findFirstOrThrow({ where: { category: "THREAD_COLOR" } })).id] } }]);
    const item = (await db.orderGroup.findFirstOrThrow({ where: { orderId } })).id;
    const consumed = await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: item, productId: vinyl, quantity: "30" });
    expect(consumed.created).toBe(true);
    expect((await balance(vinyl)).onHand).toBe("20");
    const m = await db.stockMovement.findUniqueOrThrow({ where: { id: consumed.movementId } });
    expect([m.type, m.quantity.toString(), m.unitCost?.toString(), m.totalCost?.toString(), m.orderId, m.orderGroupId]).toEqual(["CONSUMPTION", "-30", "12", "360", orderId, item]);
    await expect(consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: item, productId: vinyl, quantity: "20.5" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await balance(vinyl)).onHand).toBe("20");
    // Receipt (direct purchase) at another price: the moving average follows.
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: vinyl, supplierId, unitCost: "18", quantity: "20" });
    const after = (await getProduct(db, owner, vinyl))!;
    expect(after.balances[0]).toMatchObject({ onHand: "40", avgCost: "15.0000" });
    await expectReconciled();
  });

  // ─── 7 & 8. Concurrency & duplicates ───

  it("serializes concurrent consumption (no overdraw) and never posts the same request twice", async () => {
    const ink = await product({ unit: "LITER" });
    await opening(ink, "10");
    const { orderId } = await orderWith([{ serviceType: "SUBLIMATION", quantity: "5", unitPrice: "10" }]);
    const item = (await db.orderGroup.findFirstOrThrow({ where: { orderId } })).id;
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: item, productId: ink, quantity: "3" })));
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(3);
    expect((await balance(ink)).onHand).toBe("1");
    // The same request retried / double-submitted: one movement.
    const key = randomUUID();
    const twice = await Promise.all([consumeMaterial(db, owner, { idempotencyKey: key, orderGroupId: item, productId: ink, quantity: "1" }), consumeMaterial(db, owner, { idempotencyKey: key, orderGroupId: item, productId: ink, quantity: "1" })]);
    expect(new Set(twice.map((t) => t.movementId)).size).toBe(1);
    expect((await balance(ink)).onHand).toBe("0");
    expect(await db.stockMovement.count({ where: { productId: ink, type: "CONSUMPTION" } })).toBe(4);
    await expectReconciled();
  });

  // ─── 9 & 10 & 42. Adjustments, returns, reversals; permissions ───

  it("corrects stock only through audited adjustments, returns and reversals — and only with permission", async () => {
    const thread = await product({ unit: "CONE" });
    await opening(thread, "20", { unitCost: "30" });
    const staff = await createTestUser(db, "STAFF", undefined, ["inventory:view", "inventory:receive", "suppliers:view"]);
    await expect(recordAdjustment(db, staff, { idempotencyKey: randomUUID(), productId: thread, quantity: "-2", reason: "جرد" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(recordAdjustment(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "-2" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const adj = await recordAdjustment(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "-2", reason: "جرد آخر الشهر" });
    expect((await balance(thread)).onHand).toBe("18");
    await expect(recordAdjustment(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "-19", reason: "غلط" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Reversal: the exact opposite, once.
    await reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: adj.movementId, reason: "التسوية كانت غلط" });
    expect((await balance(thread)).onHand).toBe("20");
    await expect(reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: adj.movementId, reason: "تاني" })).rejects.toMatchObject({ code: "CONFLICT" });
    // Return to supplier reduces what we owe; customer return adds stock.
    const { movementId } = await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: thread, supplierId, unitCost: "30", quantity: "10" });
    const procurementId = (await db.stockMovement.findUniqueOrThrow({ where: { id: movementId } })).procurementId!;
    await recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "3", direction: "TO_SUPPLIER", procurementId, reason: "تالف" });
    await expect(recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "8", direction: "TO_SUPPLIER", procurementId, reason: "تالف" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: thread, quantity: "1", direction: "FROM_CUSTOMER", reason: "رجع من العميل" });
    expect((await balance(thread)).onHand).toBe("28");
    const obligations = await supplierObligations(db, owner);
    expect(obligations).toEqual([expect.objectContaining({ amount: "210.00" })]); // (10 − 3) × 30
    expect(await db.auditLog.count({ where: { action: "STOCK_MOVEMENT_RECORDED" } })).toBe(await db.stockMovement.count());
    // Nothing is deleted: 6 movements, all visible in the ledger.
    expect((await listMovements(db, owner, { productId: thread })).total).toBe(6);
    await expectReconciled();
  });

  // ─── 11, 12, 14, 19, 20. Made to order; partial procurement; DTF 0 → 100 → 0 ───

  it("DTF made to order: 0 in stock, 100 m required → requirement + purchase, receipt, consumption → 0 left, all separately recorded", async () => {
    const dtf = await product({ name: "ورق DTF 60", unit: "LINEAR_METER", availability: "MADE_TO_ORDER", materialKind: "DTF_PAPER" });
    const pass = (await db.optionValue.findFirstOrThrow({ where: { category: "DTF_PASS", code: "PASS_4" } })).id;
    // 1 m file × 100 copies = 100 m. No stock → the order must name a supplier and price per meter.
    const item = { serviceType: "DTF_PAPER", quantity: "100", unitPrice: "90", fileLengthM: "1", spec: { pass }, paperMaterial: { productId: dtf } };
    await expect(orderWith([item])).rejects.toMatchObject({ fieldErrors: { "groups.0.paperMaterial.supplier": [expect.any(String)] } });
    const { orderId } = await orderWith([{ ...item, paperMaterial: { productId: dtf, supplier: { mode: "existing", id: supplierId }, unitCost: "40" } }]);
    // No negative stock, no movement: a requirement and a purchase request.
    expect(await db.stockMovement.count()).toBe(0);
    expect((await balance(dtf)).onHand).toBe("0");
    const [req] = await listOpenRequirements(db, owner);
    expect(req).toMatchObject({ required: "100", reserved: "0", consumed: "0", onOrder: "100", toProcure: "0" });
    const [proc] = await listProcurements(db, owner, {});
    expect(proc).toMatchObject({ ordered: "100", received: "0", status: "ORDERED", supplier: { id: supplierId }, obligation: "0.00" });
    // Partial receipt: 60, then 40. Received goods are held for the order at once.
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: proc!.id, quantity: "60" });
    expect((await listOpenRequirements(db, owner))[0]).toMatchObject({ reserved: "60", onOrder: "40", received: "60" });
    await expect(receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: proc!.id, quantity: "41" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: proc!.id, quantity: "40" });
    // Partial consumption, then the rest.
    const groupId = (await db.orderGroup.findFirstOrThrow({ where: { orderId } })).id;
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: groupId, productId: dtf, quantity: "70" });
    expect((await listOpenRequirements(db, owner))[0]).toMatchObject({ consumed: "70", reserved: "30" });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: groupId, productId: dtf, quantity: "30" });
    expect(await balance(dtf)).toEqual({ onHand: "0", reserved: "0" });
    expect(await listOpenRequirements(db, owner)).toEqual([]);
    // Separate records: 1 purchase, 2 receipts, 2 consumptions — traceable to the supplier.
    const moves = await db.stockMovement.findMany({ where: { productId: dtf }, orderBy: { createdAt: "asc" } });
    expect(moves.map((m) => [m.type, m.quantity.toString()])).toEqual([["PURCHASE_RECEIPT", "60"], ["PURCHASE_RECEIPT", "40"], ["CONSUMPTION", "-70"], ["CONSUMPTION", "-30"]]);
    expect(moves.filter((m) => m.type === "PURCHASE_RECEIPT").every((m) => m.supplierId === supplierId && m.procurementId === proc!.id)).toBe(true);
    const done = (await listProcurements(db, owner, {}))[0]!;
    expect(done).toMatchObject({ status: "RECEIVED", obligation: "4000.00" });
    // ONE obligation source (the purchase). Phase 3: each consumption is posted once as an order
    // cost (source = its movement), never with a supplier — so nothing can be owed twice.
    const posted = await db.orderCost.findMany({ orderBy: { createdAt: "asc" }, select: { sourceType: true, sourceId: true, supplierId: true, amount: true } });
    expect(posted).toEqual(moves.filter((m) => m.type === "CONSUMPTION").map((m) => ({ sourceType: "INVENTORY_MOVEMENT", sourceId: m.id, supplierId: null, amount: m.totalCost })));
    expect(await supplierObligations(db, owner)).toEqual([expect.objectContaining({ amount: "4000.00", purchases: 1 })]);
    await expectReconciled();
  });

  it("stock-only products are refused when not available; cancelling an order releases reservations but never restores consumption", async () => {
    const cap = await product({ name: "كاب أسود", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK" });
    await opening(cap, "5");
    const pos = (q: string) => ({ serviceType: "READY_PRODUCT", quantity: q, unitPrice: "100", productPresetId: cap, saleUnit: "PIECE" });
    await expect(orderWith([pos("6")])).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const { orderId } = await orderWith([pos("4")]);
    expect(await balance(cap)).toEqual({ onHand: "5", reserved: "4" });
    // Another order can only take what isn't held.
    await expect(orderWith([pos("2")])).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Material consumed on the order stays consumed after cancellation.
    const ink = await product({ unit: "LITER" });
    await opening(ink, "3");
    const g = (await db.orderGroup.findFirstOrThrow({ where: { orderId } })).id;
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g, productId: ink, quantity: "1" });
    const o = (await getOrderDetails(db, owner, orderId))!;
    await updateOrder(db, owner, {
      orderId, customer: { mode: "existing", id: o.customerId }, title: o.title, productType: o.productType, pricing: "items", unit: "PIECE", status: "CANCELLED",
      receivedDate: o.receivedDate, deliveryDate: o.deliveryDate,
      groups: [{ id: o.groups[0]!.id, ...pos("4") }] as never,
    });
    expect(await balance(cap)).toEqual({ onHand: "5", reserved: "0" });
    expect((await db.materialRequirement.findFirstOrThrow({ where: { orderId } })).status).toBe("CANCELLED");
    expect((await balance(ink)).onHand).toBe("2");
    expect(await db.stockMovement.count({ where: { orderId } })).toBe(1);
    await expectReconciled();
  });

  it("purchase requests: only for real shortfalls, cancellable before receipt, visible per supplier", async () => {
    const roll = await product({ unit: "ROLL", availability: "MADE_TO_ORDER" });
    const p = await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: roll, supplierId, quantity: "3", unitCost: "500" });
    const again = await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: roll, supplierId, quantity: "1", unitCost: "500" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: p.procurementId, quantity: "1" });
    await cancelProcurement(db, owner, { procurementId: p.procurementId, reason: "المورد معندوش" });
    await expect(receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: p.procurementId, quantity: "1" })).rejects.toMatchObject({ code: "CONFLICT" });
    const rows = await listProcurements(db, owner, {});
    expect(rows.find((r) => r.id === p.procurementId)).toMatchObject({ status: "CANCELLED", received: "1", remaining: "0", obligation: "500.00" });
    expect(rows.find((r) => r.id === again.procurementId)).toMatchObject({ status: "ORDERED", obligation: "0.00" });
    // Costs are only for those allowed.
    const viewer = await createTestUser(db, "STAFF", undefined, ["inventory:view"]);
    const seen = await listProcurements(db, viewer, {});
    expect(seen[0]).not.toHaveProperty("unitCost");
    expect(seen[0]).not.toHaveProperty("obligation");
    await expect(supplierObligations(db, viewer)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await listProducts(db, viewer, {}))[0]).not.toHaveProperty("value");
    expect((await listMovements(db, viewer, {})).items[0]).not.toHaveProperty("totalCost");
    expect(await db.orderCost.count()).toBe(0);
  });
});
