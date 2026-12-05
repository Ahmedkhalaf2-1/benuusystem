import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { closeOrderCosts, getCostWorkspace, reopenOrderCosts } from "@/server/services/cost-review-service";
import { consumeMaterial, createProduct, listProcurements, receivePurchase, reconcileBalances, recordOpeningBalance, recordReturn, reverseMovement, supplierObligations } from "@/server/services/inventory-service";
import { renderOrderInvoice } from "@/server/documents/customer-documents";
import { isolate, visualRuns } from "@/server/documents/pdf/arabic-text";
import { getOrderInvoiceData } from "@/server/services/customer-documents-service";
import { createOrder } from "@/server/services/order-service";
import { getOrderOperations, recordPlacementHandover, voidPlacementHandover } from "@/server/services/production-flow-service";
import { recordDelivery, recordReady, recordStageProgress, voidDelivery, voidStageProgress } from "@/server/services/production-service";
import { listOverdueReceivables } from "@/server/services/receivables-alert-service";
import { completeGates, createTestPrisma, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/**
 * Placement-level handovers vs physical customer delivery, and the
 * inventory → finance contracts Phase 3 relies on.
 */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = new Date().toISOString().slice(0, 10);

describe.skipIf(!hasTestDatabase)("placement handovers & financial contracts (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (c: string, code: string) => string;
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
    const options = await db.optionValue.findMany({ select: { id: true, category: true, code: true } });
    opt = (c, code) => options.find((o) => o.category === c && o.code === code)!.id;
    supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
  });
  const order = (groups: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "" }, title: "x", productType: "x", pricing: "items", unit: "PIECE", groups: groups as never, receivedDate: TODAY, deliveryDate: "2099-12-31", ...extra });

  /** Customer-supplied garments: 100 back, 50 sleeve, 30 chest (operations on the same 100 garments). */
  async function decoration() {
    const { orderId } = await order(
      [{ serviceType: "DTF", quantity: "100", unitPrice: "40", spec: { pass: opt("DTF_PASS", "PASS_4") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }, { optionId: opt("PLACEMENT", "RIGHT_SLEEVE"), quantity: "50" }, { optionId: opt("PLACEMENT", "CENTER_CHEST"), quantity: "30" }] }],
      { advance: "100", advanceMethod: "CASH", advancePaidAt: TODAY, receivedDate: "2026-01-01", deliveryDate: "2026-01-05" },
    );
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: { orderBy: { position: "asc" } } } });
    await completeGates(db, owner, orderId);
    const [back, sleeve, chest] = g.placements as [(typeof g.placements)[number], (typeof g.placements)[number], (typeof g.placements)[number]];
    return { orderId, g, back, sleeve, chest };
  }
  const produce = (orderId: string, groupId: string, placementId: string, quantity: string) =>
    recordStageProgress(db, owner, { orderId, orderGroupId: groupId, placementId, operation: "DTF", quantity, workDate: TODAY, idempotencyKey: randomUUID() });
  const hand = (groupId: string, placementId: string, quantity: string, key = randomUUID()) => recordPlacementHandover(db, owner, { idempotencyKey: key, orderGroupId: groupId, placementId, quantity });

  it("tracks 100 back / 50 sleeve / 30 chest independently; partial placement handovers never exceed that placement's production", async () => {
    const { orderId, g, back, sleeve, chest } = await decoration();
    await produce(orderId, g.id, back.id, "100");
    await produce(orderId, g.id, sleeve.id, "50");
    await produce(orderId, g.id, chest.id, "20");
    await hand(g.id, back.id, "60");
    await hand(g.id, sleeve.id, "50");
    await expect(hand(g.id, chest.id, "21")).rejects.toMatchObject({ fieldErrors: { quantity: [expect.stringContaining("20")] } });
    await expect(hand(g.id, back.id, "41")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // A placement of another item / a size on an unsized item: refused.
    await expect(recordPlacementHandover(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g.id, placementId: randomUUID(), quantity: "1" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Idempotent and concurrency-safe: the same request twice = one row; two different requests can't overdraw.
    const key = randomUUID();
    const same = await Promise.all([hand(g.id, chest.id, "5", key), hand(g.id, chest.id, "5", key)]);
    expect(new Set(same.map((x) => x.id)).size).toBe(1);
    const racing = await Promise.allSettled([hand(g.id, chest.id, "15"), hand(g.id, chest.id, "15")]);
    expect(racing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const ops = (await getOrderOperations(db, owner, orderId))!;
    const row = (pid: string) => ops.items[0]!.matrix.find((r) => r.placementId === pid)!.sizes[0]!;
    expect([row(back.id), row(sleeve.id), row(chest.id)].map((r) => [r.required, r.done, r.handed, r.remaining])).toEqual([
      [100, 100, 60, 0],
      [50, 50, 50, 0],
      [30, 20, 20, 10],
    ]);
    // Production that was handed over can't be voided away.
    const sleeveRec = await db.productionStageProgress.findFirstOrThrow({ where: { placementId: sleeve.id } });
    await expect(voidStageProgress(db, owner, { id: sleeveRec.id, reason: "غلط" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.auditLog.count({ where: { action: "PLACEMENT_HANDOVER_RECORDED" } })).toBe(4);
  });

  it("placement handovers are internal: no physical delivery, no completion, no delivery date, no payment countdown; garments count once", async () => {
    const { orderId, g, back, sleeve, chest } = await decoration();
    await produce(orderId, g.id, back.id, "100");
    await produce(orderId, g.id, sleeve.id, "50");
    await produce(orderId, g.id, chest.id, "30");
    for (const p of [back, sleeve, chest]) await hand(g.id, p.id, String(p.quantity ?? 100));
    let o = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect([o.status, o.deliveredOn]).toEqual(["IN_PROGRESS", null]);
    expect(await db.delivery.count()).toBe(0);
    expect((await listOverdueReceivables(db, owner)).map((r) => r.orderId)).not.toContain(orderId);
    // Physical: 100 garments verified finished (every placement they need), delivered ONCE.
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "100", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "100", deliveredAt: "2026-01-10", idempotencyKey: randomUUID() });
    await expect(recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "1", deliveredAt: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    o = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect([o.status, o.deliveredOn?.toISOString().slice(0, 10)]).toEqual(["COMPLETED", "2026-01-10"]);
    const ops = (await getOrderOperations(db, owner, orderId))!;
    expect(ops.items[0]).toMatchObject({ quantity: 100, delivered: 100 }); // not 180 operations
    // The countdown starts from the physical delivery only (advance 100 of 4,000 still owed).
    expect((await listOverdueReceivables(db, owner, new Date("2026-02-01T10:00:00Z"))).map((r) => r.orderId)).toContain(orderId);
    // Voiding a handover never touches the customer delivery.
    const h = await db.placementHandover.findFirstOrThrow({ where: { placementId: back.id } });
    await voidPlacementHandover(db, owner, { id: h.id, reason: "اتسجل مرتين" });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("COMPLETED");
  });

  it("customer delivery isn't blocked by placement handovers (they're optional) — only by garments not finished", async () => {
    const { orderId, g, back, sleeve, chest } = await decoration();
    await produce(orderId, g.id, back.id, "40");
    await produce(orderId, g.id, sleeve.id, "40");
    // 40 back + 40 sleeve; chest only on 30 garments → 70 garments don't need chest: 40 can be finished.
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "40", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    await expect(recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "1", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "40", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("IN_PROGRESS");
    expect(chest.id).toBeTruthy();
  });

  it("the invoice counts linked garments once: 100 hoodies + embroidery on them = 100 pieces to deliver, not 200", async () => {
    const { orderId } = await order([
      { clientKey: "h", serviceType: "GARMENT", quantity: "100", unitPrice: "500", spec: { productType: opt("PRODUCT_TYPE", "HOODIE"), fit: opt("FIT", "OVERSIZE"), fabricType: opt("FABRIC_TYPE", "MILTON"), fabricColor: opt("FABRIC_COLOR", "NAVY") } },
      { serviceType: "EMBROIDERY", quantity: "100", unitPrice: "20", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }], appliesTo: "h" },
      { serviceType: "DTF", quantity: "100", unitPrice: "50", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }], appliesTo: "h" },
    ]);
    const inv = (await getOrderInvoiceData(db, owner, orderId))!;
    expect(inv.order.totalPrice).toBe(5_700_000n); // 57,000.00 = 50,000 + 2,000 + 5,000
    expect(inv.deliveries).toMatchObject({ total: 100, delivered: 0, remaining: 100 });
    const pdf = await renderOrderInvoice(inv);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    // A Latin value inside an Arabic spec line stays one left-to-right unit.
    expect(visualRuns(`الباس: ${isolate("6 Pass 80%")}`)).toEqual([{ text: "6 Pass 80%", rtl: false }, { text: "الباس: ", rtl: true }]);
    expect(visualRuns("الباس: 6 Pass 80%").length).toBeGreaterThan(2); // without the isolate it was split
  });

  // ─── Inventory → finance contracts ───

  it("each consumption keeps the cost of its own day; later purchases never rewrite it", async () => {
    const ink = (await createProduct(db, owner, { name: "حبر", classification: "RAW_MATERIAL", unit: "LITER", availability: "STOCK" })).productId;
    const { orderId } = await order([{ serviceType: "SUBLIMATION", quantity: "1", unitPrice: "1000" }]);
    const item = (await db.orderGroup.findFirstOrThrow({ where: { orderId } })).id;
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: ink, supplierId, unitCost: "10", quantity: "10" });
    const first = await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: item, productId: ink, quantity: "5" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: ink, supplierId, unitCost: "22", quantity: "10" });
    const second = await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: item, productId: ink, quantity: "3" });
    const m1 = await db.stockMovement.findUniqueOrThrow({ where: { id: first.movementId } });
    const m2 = await db.stockMovement.findUniqueOrThrow({ where: { id: second.movementId } });
    // 5 @ 10 = 50 (unchanged after the 22 purchase); then average (5×10 + 10×22) / 15 = 18 → 3 × 18 = 54.
    expect([m1.unitCost?.toString(), m1.totalCost?.toString()]).toEqual(["10", "50"]);
    expect([m2.unitCost?.toString(), m2.totalCost?.toString()]).toEqual(["18", "54"]);
    // Attributed to the item and its department; the cost workspace lists them as already counted.
    const g = await db.orderGroup.findUniqueOrThrow({ where: { id: item }, select: { departmentId: true } });
    expect(m1.orderGroupId).toBe(item);
    expect(g.departmentId).toBeTruthy();
    const ws = (await getCostWorkspace(db, owner, orderId))!;
    expect(ws.inventory.total).toBe("104.00");
    expect(ws.inventory.lines.map((l) => l.movementId)).toEqual([first.movementId, second.movementId]);
    // Phase 3: the two consumptions ARE the order's posted cost (one row each, marked as inventory) — no manual row.
    expect(ws.totals.posted).toBe("104.00");
    expect(ws.entries.map((e) => [e.source, e.amount])).toEqual([["inventory", "50.00"], ["inventory", "54.00"]]);
  });

  it("supplier obligations: only received goods, partial receipts, returns and receipt reversals — each traceable to its source", async () => {
    const roll = (await createProduct(db, owner, { name: "رول", classification: "RAW_MATERIAL", unit: "ROLL", availability: "MADE_TO_ORDER" })).productId;
    const { createProcurement } = await import("@/server/services/inventory-service");
    const p = await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: roll, supplierId, quantity: "10", unitCost: "100" });
    expect((await supplierObligations(db, owner))[0]?.amount ?? "0.00").toBe("0.00"); // a request is not an obligation
    const r1 = await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: p.procurementId, quantity: "4" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: p.procurementId, quantity: "3" });
    expect((await supplierObligations(db, owner))[0]!.amount).toBe("700.00");
    await recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: roll, quantity: "1", direction: "TO_SUPPLIER", procurementId: p.procurementId, reason: "تالف" });
    await reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: r1.movementId, reason: "الاستلام اتسجل غلط" });
    // (4 + 3 − 1 − 4) × 100 = 200, every change a movement on the same purchase.
    expect((await listProcurements(db, owner, {}))[0]).toMatchObject({ received: "2", obligation: "200.00" });
    const moves = await db.stockMovement.findMany({ where: { procurementId: p.procurementId }, orderBy: { createdAt: "asc" } });
    expect(moves.map((m) => [m.type, m.quantity.toString()])).toEqual([["PURCHASE_RECEIPT", "4"], ["PURCHASE_RECEIPT", "3"], ["RETURN", "-1"], ["REVERSAL", "-4"]]);
    expect(moves[3]!.reversalOfId).toBe(r1.movementId);
    expect(new Set(moves.map((m) => m.idempotencyKey)).size).toBe(4); // one stable source key per posting
    expect(await db.orderCost.count()).toBe(0);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("a POS delivery voided twice (also concurrently) restores the stock once", async () => {
    const cap = (await createProduct(db, owner, { name: "كاب مطبوع", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: cap, quantity: "10", unitCost: "40" });
    const { orderId } = await order([{ serviceType: "READY_PRODUCT", quantity: "4", unitPrice: "90", productPresetId: cap, saleUnit: "PIECE" }]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "4", readyDate: TODAY, idempotencyKey: randomUUID() });
    const d = await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "4", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId: cap } })).onHand.toString()).toBe("6");
    const voids = await Promise.allSettled([voidDelivery(db, owner, { id: d.id, reason: "مرتجع" }), voidDelivery(db, owner, { id: d.id, reason: "مرتجع" })]);
    expect(voids.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    await expect(voidDelivery(db, owner, { id: d.id, reason: "تاني" })).rejects.toMatchObject({ code: "CONFLICT" });
    const b = await db.stockBalance.findFirstOrThrow({ where: { productId: cap } });
    expect([b.onHand.toString(), b.reserved.toString()]).toEqual(["10", "4"]);
    expect(await db.stockMovement.count({ where: { type: "REVERSAL" } })).toBe(1);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("closed costs can't be bypassed by consumption, reversals, item returns or POS deliveries", async () => {
    const ink = (await createProduct(db, owner, { name: "حبر", classification: "RAW_MATERIAL", unit: "LITER", availability: "STOCK" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: ink, quantity: "20", unitCost: "10" });
    const cap = (await createProduct(db, owner, { name: "كاب مطبوع", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: cap, quantity: "5" });
    const { orderId } = await order([{ serviceType: "SUBLIMATION", quantity: "1", unitPrice: "100" }, { serviceType: "READY_PRODUCT", quantity: "2", unitPrice: "50", productPresetId: cap, saleUnit: "PIECE" }]);
    const [sub, pos] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    const used = await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: sub!.id, productId: ink, quantity: "2" });
    await completeGates(db, owner, orderId);
    await recordReady(db, owner, { orderId, orderGroupId: pos!.id, quantity: "2", readyDate: TODAY, idempotencyKey: randomUUID() });
    let ws = (await getCostWorkspace(db, owner, orderId))!;
    await closeOrderCosts(db, owner, { orderId, expectedVersion: ws.order.costVersion, confirmZero: true });
    await expect(consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: sub!.id, productId: ink, quantity: "1" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(reverseMovement(db, owner, { idempotencyKey: randomUUID(), movementId: used.movementId, reason: "غلط" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(recordReturn(db, owner, { idempotencyKey: randomUUID(), productId: ink, quantity: "1", direction: "FROM_CUSTOMER", orderGroupId: sub!.id, reason: "رجع" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(recordDelivery(db, owner, { orderId, orderGroupId: pos!.id, quantity: "2", deliveredAt: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    // Production records carry no cost and stay allowed.
    await recordStageProgress(db, owner, { orderId, orderGroupId: sub!.id, operation: "SUBLIMATION", quantity: "1", workDate: TODAY, idempotencyKey: randomUUID() });
    // After the owner reopens the costs, the same actions work.
    ws = (await getCostWorkspace(db, owner, orderId))!;
    await reopenOrderCosts(db, owner, { orderId, expectedVersion: ws.order.costVersion, reason: "استهلاك إضافي" });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: sub!.id, productId: ink, quantity: "1" });
    await recordDelivery(db, owner, { orderId, orderGroupId: pos!.id, quantity: "2", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect(await reconcileBalances(db)).toEqual([]);
  });
});
