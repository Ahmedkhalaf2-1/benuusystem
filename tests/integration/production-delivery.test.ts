import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import type { CreateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { setDepartmentMembership } from "@/server/services/department-service";
import { getDtfTracking } from "@/server/services/dtf-tracking-service";
import { consumeMaterial, createProduct, receivePurchase, reconcileBalances, recordOpeningBalance } from "@/server/services/inventory-service";
import { createOrder, getOrderDetails } from "@/server/services/order-service";
import { getDepartmentOperations, getOrderOperations, recordHandover, recordShortage, voidHandover } from "@/server/services/production-flow-service";
import { loadGroupProgress, recordDelivery, recordReady, recordStageProgress, voidDelivery } from "@/server/services/production-service";
import { changeStage, saveTemplate } from "@/server/services/workflow-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 2 — workflows, dependencies, placement/size production, delivery, POS, paper, DTF tracking. */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = new Date().toISOString().slice(0, 10);

describe.skipIf(!hasTestDatabase)("production, delivery & POS (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (category: string, code: string) => string;
  let dep: Record<string, string>;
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
    opt = (category, code) => options.find((o) => o.category === category && o.code === code)!.id;
    dep = Object.fromEntries((await db.department.findMany({ where: { kind: { not: null } } })).map((d) => [d.kind!, d.id]));
    supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
  });

  const order = (groups: Record<string, unknown>[], extra: Partial<CreateOrderPayload> = {}) =>
    createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "GHE", phone: "" }, title: "GHE", productType: "x", pricing: "items", unit: "PIECE", groups: groups as never, receivedDate: TODAY, deliveryDate: "2099-12-31", ...extra });

  /** GHE: 100 hoodies (M 60 / L 40), embroidery on them (left chest), DTF on them (back + right sleeve), all by size. */
  async function ghe() {
    const { orderId } = await order([
      { clientKey: "hoodies", serviceType: "GARMENT", quantity: "100", unitPrice: "500", spec: { productType: opt("PRODUCT_TYPE", "HOODIE"), fit: opt("FIT", "REGULAR"), fabricType: opt("FABRIC_TYPE", "COTTON"), fabricColor: opt("FABRIC_COLOR", "BLACK") }, sizes: [{ label: "M", quantity: "60" }, { label: "L", quantity: "40" }] },
      { serviceType: "EMBROIDERY", quantity: "100", unitPrice: "20", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }], sizes: [{ label: "M", quantity: "60" }, { label: "L", quantity: "40" }], appliesTo: "hoodies" },
      { serviceType: "DTF", quantity: "100", unitPrice: "50", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }, { optionId: opt("PLACEMENT", "RIGHT_SLEEVE") }], sizes: [{ label: "M", quantity: "60" }, { label: "L", quantity: "40" }], appliesTo: "hoodies" },
    ]);
    const groups = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" }, include: { sizes: true, placements: { orderBy: { position: "asc" } } } });
    const [m, e, d] = groups as [typeof groups[number], typeof groups[number], typeof groups[number]];
    const size = (g: typeof m, label: string) => g.sizes.find((s) => s.label === label)!.id;
    return { orderId, m, e, d, size };
  }
  const stage = (orderId: string, groupId: string, op: string, extra: Record<string, unknown>) =>
    recordStageProgress(db, owner, { orderId, orderGroupId: groupId, operation: op as never, workDate: TODAY, idempotencyKey: randomUUID(), ...extra });

  // ─── 21, 22, 23, 24, 26, 27, 28, 29, 32, 33, 36, 37 ───

  it("GHE: one 57,000 invoice; independent workflows; partial handover; placement × size production; physical delivery only of finished garments", async () => {
    const { orderId, m, e, d, size } = await ghe();
    expect((await getOrderDetails(db, owner, orderId))!.money!.totalPrice).toBe("57000.00");

    // 21. Each item has its OWN workflow from its service template; the transfer stage only where garments go to others.
    const stages = await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId } }, orderBy: [{ orderGroupId: "asc" }, { position: "asc" }] });
    const codes = (id: string) => stages.filter((s) => s.orderGroupId === id).map((s) => s.code);
    expect(codes(m.id)).toEqual(["FABRIC_PURCHASING", "PATTERN_SELECTION", "MEASUREMENTS", "CUTTING", "TRANSFER"]);
    expect(codes(e.id)).toEqual(["THREAD_PREP", "FILM_PREP", "WORK_PREP", "PRODUCTION_STARTED", "PRODUCTION_COMPLETED"]);
    expect(codes(d.id)).toEqual(["DESIGN_PREP", "FILE_PREP", "PAPER_PRINTING", "CUTTING", "HEAT_PRESS_PREP", "PRESSING", "PRODUCTION_REGISTRATION"]);

    // 27. Production waits for the preparatory stages.
    await expect(stage(orderId, m.id, "MANUFACTURING", { sizes: [{ sizeId: size(m, "M"), quantity: "40" }] })).rejects.toMatchObject({ fieldErrors: { workflow: [expect.stringContaining("شراء القماش")] } });
    // Stage changes are versioned and audited; reopening needs production:correct.
    const first = stages.find((s) => s.orderGroupId === m.id)!;
    await changeStage(db, owner, { stageId: first.id, action: "start", expectedVersion: 0 });
    await expect(changeStage(db, owner, { stageId: first.id, action: "complete", expectedVersion: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
    await changeStage(db, owner, { stageId: first.id, action: "complete", expectedVersion: 1 });
    expect(await db.itemWorkflowEvent.count({ where: { stageId: first.id } })).toBe(2);
    const worker = await createTestUser(db, "STAFF", undefined, ["orders:view", "production:view", "production:record"]);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    await expect(changeStage(db, worker, { stageId: first.id, action: "reopen", expectedVersion: 2 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await completeGates(db, owner, orderId);

    // 23. Manufacturing makes 40 M; 40 go to embroidery (partial handover).
    await stage(orderId, m.id, "MANUFACTURING", { sizes: [{ sizeId: size(m, "M"), quantity: "40" }] });
    await expect(recordHandover(db, owner, { idempotencyKey: randomUUID(), dependentGroupId: e.id, sourceSizeId: size(m, "M"), quantity: "41" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await recordHandover(db, owner, { idempotencyKey: randomUUID(), dependentGroupId: e.id, sourceSizeId: size(m, "M"), quantity: "40" });
    // 29. Embroidery can work the 40 received, not more; L has none yet.
    const leftChest = e.placements[0]!.id;
    await expect(stage(orderId, e.id, "EMBROIDERY", { placementId: leftChest, sizes: [{ sizeId: size(e, "M"), quantity: "41" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(stage(orderId, e.id, "EMBROIDERY", { placementId: leftChest, sizes: [{ sizeId: size(e, "L"), quantity: "1" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // 26 & 28. Recorded by placement and size; placements / sizes of another item are refused.
    await expect(stage(orderId, e.id, "EMBROIDERY", { sizes: [{ sizeId: size(e, "M"), quantity: "5" }] })).rejects.toMatchObject({ fieldErrors: { placementId: [expect.any(String)] } });
    await expect(stage(orderId, e.id, "EMBROIDERY", { placementId: d.placements[0]!.id, sizes: [{ sizeId: size(e, "M"), quantity: "5" }] })).rejects.toMatchObject({ fieldErrors: { placementId: [expect.any(String)] } });
    await expect(stage(orderId, e.id, "EMBROIDERY", { placementId: leftChest, sizes: [{ sizeId: size(d, "M"), quantity: "5" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await stage(orderId, e.id, "EMBROIDERY", { placementId: leftChest, sizes: [{ sizeId: size(e, "M"), quantity: "40" }], alsoReady: true });

    // DTF: 40 M handed over; back on 40, sleeve on 40 — each placement on its own.
    await recordHandover(db, owner, { idempotencyKey: randomUUID(), dependentGroupId: d.id, sourceSizeId: size(m, "M"), quantity: "40" });
    const [back, sleeve] = d.placements as [typeof d.placements[number], typeof d.placements[number]];
    await stage(orderId, d.id, "DTF", { placementId: back.id, sizes: [{ sizeId: size(d, "M"), quantity: "40" }] });
    // 36. One placement done is not a finished garment: «جاهز» waits for every placement of those pieces.
    await expect(recordReady(db, owner, { orderId, orderGroupId: d.id, sizes: [{ sizeId: size(d, "M"), quantity: "40" }], readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await stage(orderId, d.id, "DTF", { placementId: sleeve.id, sizes: [{ sizeId: size(d, "M"), quantity: "40" }] });
    await recordReady(db, owner, { orderId, orderGroupId: d.id, sizes: [{ sizeId: size(d, "M"), quantity: "40" }], readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });

    // 36. The decoration items never deliver on their own; the garment item delivers finished garments only.
    await expect(recordDelivery(db, owner, { orderId, orderGroupId: e.id, sizes: [{ sizeId: size(e, "M"), quantity: "1" }], deliveredAt: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Garments not yet «جاهز» on the manufacturing item itself can't leave.
    await expect(recordDelivery(db, owner, { orderId, orderGroupId: m.id, sizes: [{ sizeId: size(m, "M"), quantity: "40" }], deliveredAt: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await recordReady(db, owner, { orderId, orderGroupId: m.id, sizes: [{ sizeId: size(m, "M"), quantity: "40" }], readyDate: TODAY, idempotencyKey: randomUUID() });
    // 32, 33. Partial delivery by size: 30 M now.
    await recordDelivery(db, owner, { orderId, orderGroupId: m.id, sizes: [{ sizeId: size(m, "M"), quantity: "30" }], deliveredAt: TODAY, idempotencyKey: randomUUID() });
    const progress = await loadGroupProgress(db, orderId);
    const by = (id: string) => progress.find((g) => g.id === id)!;
    // Physical: 30 garments delivered — the decoration items show 30 delivered too, never 90.
    expect([by(m.id).delivered, by(e.id).delivered, by(d.id).delivered]).toEqual([30, 30, 30]);
    expect(by(d.id).placement).toEqual({ [back.id]: 40, [sleeve.id]: 40 });
    // 37. One department finished part of its work: the order is NOT complete.
    const ops = (await getOrderOperations(db, owner, orderId))!;
    expect(await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).toEqual({ status: "IN_PROGRESS" });
    expect(ops.dimensions).toMatchObject({ production: "IN_PROGRESS", delivery: "PARTIAL", delayed: false, readyToDeliver: true });
    expect(ops.items.find((i) => i.id === e.id)).toMatchObject({ dependency: { received: 40 }, delivered: 30, remainingDelivery: 70 });
    expect(ops.items.find((i) => i.id === d.id)!.matrix.map((r) => r.sizes.map((s) => `${s.size}:${s.done}/${s.required}`))).toEqual([["M:40/60", "L:0/40"], ["M:40/60", "L:0/40"]]);
    // A handover the decoration already worked on can't be voided.
    const h = await db.itemHandover.findFirstOrThrow({ where: { dependency: { dependentGroupId: e.id } } });
    await expect(voidHandover(db, owner, { id: h.id, reason: "غلط" })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // ─── 25. Customer-supplied garments ───

  it("decorates customer-supplied garments without any manufacturing item or handover", async () => {
    const { orderId } = await order([{ serviceType: "EMBROIDERY", quantity: "20", unitPrice: "30", spec: { threadTypes: [opt("THREAD_TYPE", "COTTON")], threadColors: [opt("THREAD_COLOR", "RED")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }, { optionId: opt("PLACEMENT", "RIGHT_SLEEVE"), quantity: "5" }] }]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: { orderBy: { position: "asc" } } } });
    await completeGates(db, owner, orderId);
    await stage(orderId, g.id, "EMBROIDERY", { placementId: g.placements[0]!.id, quantity: "20" });
    await stage(orderId, g.id, "EMBROIDERY", { placementId: g.placements[1]!.id, quantity: "5" });
    await expect(stage(orderId, g.id, "EMBROIDERY", { placementId: g.placements[1]!.id, quantity: "1" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "20", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "20", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("COMPLETED");
  });

  // ─── 30, 31, 34, 35, 38 ───

  it("shortages are informational; deliveries never exceed ready (also concurrently); the full-delivery date is the real last delivery", async () => {
    const { orderId } = await order([{ serviceType: "SUBLIMATION", quantity: "10", unitPrice: "40" }]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await stage(orderId, g.id, "SUBLIMATION", { quantity: "8", alsoReady: true });
    await recordShortage(db, owner, { orderGroupId: g.id, quantity: "2", reason: "قماش العميل ناقص" });
    await expect(recordShortage(db, owner, { orderGroupId: g.id, quantity: "1", reason: "تاني" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const details = (await getOrderDetails(db, owner, orderId))!;
    expect(details.groups[0]!.quantity).toBe(10);
    expect(details.money!.totalPrice).toBe("400.00");
    // 35. Two deliveries of 5 race for 8 ready: one succeeds.
    const both = await Promise.allSettled([1, 2].map(() => recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "5", deliveredAt: "2026-12-01", idempotencyKey: randomUUID() })));
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // 34. Beyond ready: refused.
    await expect(recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "4", deliveredAt: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const ops = (await getOrderOperations(db, owner, orderId))!;
    expect(ops.items[0]).toMatchObject({ shortage: 2, delivered: 5, remainingDelivery: 5 });
    expect(ops.dimensions.delivery).toBe("PARTIAL");
    // 38. Finish: the full-delivery date is the business date of the last delivery (not "now").
    await stage(orderId, g.id, "SUBLIMATION", { quantity: "2", alsoReady: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "5", deliveredAt: "2026-12-03", idempotencyKey: randomUUID() });
    const done = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect([done.status, done.deliveredOn?.toISOString().slice(0, 10)]).toEqual(["COMPLETED", "2026-12-03"]);
    // Voiding the last delivery reopens it and clears the date.
    const last = await db.delivery.findFirstOrThrow({ where: { orderId, deliveredAt: new Date("2026-12-03") } });
    await voidDelivery(db, owner, { id: last.id, reason: "اتسجل غلط" });
    expect(await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, deliveredOn: true } })).toEqual({ status: "IN_PROGRESS", deliveredOn: null });
  });

  it("31. editing a workflow template changes new items only; existing items keep their recorded stages", async () => {
    const before = await order([{ serviceType: "SUBLIMATION", quantity: "1", unitPrice: "1" }]);
    const t = await db.workflowTemplate.findUniqueOrThrow({ where: { serviceType: "SUBLIMATION" }, include: { stages: { orderBy: { position: "asc" } } } });
    await expect(saveTemplate(db, await createTestUser(db, "STAFF"), { templateId: t.id, stages: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await saveTemplate(db, owner, {
      templateId: t.id,
      stages: [{ id: t.stages[0]!.id, label: "تصميم وموافقة العميل", isActive: true, beforeProduction: true }, { label: "فحص الألوان", isActive: true, beforeProduction: true }, ...t.stages.slice(1).map((s) => ({ id: s.id, label: s.label, isActive: s.isActive, beforeProduction: s.beforeProduction }))],
    });
    const after = await order([{ serviceType: "SUBLIMATION", quantity: "1", unitPrice: "1" }]);
    const labels = async (orderId: string) => (await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } })).map((s) => s.label);
    expect(await labels(before.orderId)).toEqual(["تجهيز التصميم", "طباعة الورق", "الكبس", "تسجيل الإنتاج"]);
    expect(await labels(after.orderId)).toEqual(["تصميم وموافقة العميل", "فحص الألوان", "طباعة الورق", "الكبس", "تسجيل الإنتاج"]);
  });

  // ─── 15. Paper: actual consumption once ───

  it("paper printing: «جاهز» needs the actual consumption; completing the order never consumes again", async () => {
    const roll = (await createProduct(db, owner, { name: "ورق DTF", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "MADE_TO_ORDER", materialKind: "DTF_PAPER" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: roll, quantity: "20", unitCost: "35" });
    const { orderId } = await order([{ serviceType: "DTF_PAPER", quantity: "5", unitPrice: "100", fileLengthM: "2", spec: { pass: opt("DTF_PASS", "PASS_4") }, paperMaterial: { productId: roll } }]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await expect(recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "5", readyDate: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // 10.5 m actually used (10 billed + waste).
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g.id, productId: roll, quantity: "10.5" });
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "5", readyDate: TODAY, idempotencyKey: randomUUID() });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "5", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("COMPLETED");
    const moves = await db.stockMovement.findMany({ where: { productId: roll } });
    expect(moves.map((m) => [m.type, m.quantity.toString()])).toEqual([["OPENING", "20"], ["CONSUMPTION", "-10.5"]]);
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId: roll } })).onHand.toString()).toBe("9.5");
    // Phase 3: the ONE consumption is posted ONCE as the order's material cost (source = the movement),
    // with no supplier (the debt is the purchase) — completing the order posted nothing more.
    const consumption = moves.find((m) => m.type === "CONSUMPTION")!;
    expect(await db.orderCost.findMany({ select: { sourceType: true, sourceId: true, supplierId: true, amount: true } })).toEqual([
      { sourceType: "INVENTORY_MOVEMENT", sourceId: consumption.id, supplierId: null, amount: consumption.totalCost },
    ]);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  // ─── 16, 17. POS from stock, by size ───

  it("POS: sized stock is reserved at order time, deducted exactly once on delivery per size, restored if the delivery is voided", async () => {
    const shirt = (await createProduct(db, owner, { name: "تيشيرت أسود", classification: "PRODUCT_FOR_SALE", unit: "PIECE", availability: "STOCK", sizes: ["M", "L"] })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: shirt, size: "M", quantity: "10", unitCost: "80" });
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: shirt, size: "L", quantity: "5", unitCost: "80" });
    const pos = { serviceType: "READY_PRODUCT", quantity: "5", unitPrice: "150", productPresetId: shirt, saleUnit: "PIECE", sizes: [{ label: "M", quantity: "3" }, { label: "L", quantity: "2" }] };
    await expect(order([{ ...pos, sizes: [] }])).rejects.toMatchObject({ fieldErrors: { "groups.0.sizes": [expect.any(String)] } });
    const { orderId } = await order([pos]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { sizes: true } });
    const sid = (l: string) => g.sizes.find((s) => s.label === l)!.id;
    const bal = async (s: string) => {
      const b = await db.stockBalance.findUniqueOrThrow({ where: { productId_sizeLabel: { productId: shirt, sizeLabel: s } } });
      return `${b.onHand}/${b.reserved}`;
    };
    expect([await bal("M"), await bal("L")]).toEqual(["10/3", "5/2"]);
    await completeGates(db, owner, orderId);
    await recordReady(db, owner, { orderId, orderGroupId: g.id, sizes: [{ sizeId: sid("M"), quantity: "3" }, { sizeId: sid("L"), quantity: "2" }], readyDate: TODAY, idempotencyKey: randomUUID() });
    const key = randomUUID();
    const twice = await Promise.all([1, 2].map(() => recordDelivery(db, owner, { orderId, orderGroupId: g.id, sizes: [{ sizeId: sid("M"), quantity: "3" }, { sizeId: sid("L"), quantity: "1" }], deliveredAt: TODAY, idempotencyKey: key })));
    expect(new Set(twice.map((t) => t.id)).size).toBe(1);
    expect([await bal("M"), await bal("L")]).toEqual(["7/0", "4/1"]);
    const sales = await db.stockMovement.findMany({ where: { type: "POS_SALE" }, orderBy: { sizeLabel: "desc" } });
    expect(sales.map((m) => [m.sizeLabel, m.quantity.toString(), m.totalCost?.toString()])).toEqual([["M", "-3", "240"], ["L", "-1", "80"]]);
    // A voided delivery puts the stock back (reversal) and holds it again for the order.
    const dl = await db.delivery.findFirstOrThrow({ where: { orderId, orderGroupSize: { label: "L" } } });
    await voidDelivery(db, owner, { id: dl.id, reason: "العميل مستلمش" });
    expect(await bal("L")).toBe("5/2");
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("POS made-to-order: no stock → the order is taken but can't be fulfilled until the product is received", async () => {
    const mug = (await createProduct(db, owner, { name: "مج", classification: "MADE_TO_ORDER", unit: "PIECE", availability: "MADE_TO_ORDER" })).productId;
    const { orderId } = await order([{ serviceType: "READY_PRODUCT", quantity: "6", unitPrice: "70", productPresetId: mug, saleUnit: "PIECE" }]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId } });
    await completeGates(db, owner, orderId);
    await expect(recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "6", readyDate: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const ops = (await getOrderOperations(db, owner, orderId))!;
    expect(ops.dimensions.materials).toBe("WAITING");
    expect(ops.items[0]!.materials[0]).toMatchObject({ required: "6", toProcure: "6" });
    const req = await db.materialRequirement.findFirstOrThrow({ where: { orderId } });
    const { createProcurement } = await import("@/server/services/inventory-service");
    const p = await createProcurement(db, owner, { idempotencyKey: randomUUID(), productId: mug, supplierId, requirementId: req.id, quantity: "6", unitCost: "25" });
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), procurementId: p.procurementId, quantity: "6" });
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "6", readyDate: TODAY, idempotencyKey: randomUUID() });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "6", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId: mug } })).onHand.toString()).toBe("0");
  });

  // ─── 18, 44. DTF tracking ───

  it("DTF tracking: paper sales, garment consumption and POS material sales — item amounts only, no invented revenue, permission-filtered", async () => {
    const roll = (await createProduct(db, owner, { name: "رول DTF", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "STOCK", materialKind: "DTF_PAPER" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: roll, quantity: "100", unitCost: "30" });
    // (a) Paper sale inside a multi-item invoice.
    const paper = await order([
      { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: opt("DTF_PASS", "PASS_6_80") }, paperMaterial: { productId: roll } },
      { serviceType: "EMBROIDERY", quantity: "10", unitPrice: "1000", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] } },
    ], { advance: "500", advanceMethod: "CASH", advancePaidAt: TODAY });
    const pg = (await db.orderGroup.findFirstOrThrow({ where: { orderId: paper.orderId, position: 1 } })).id;
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: pg, productId: roll, quantity: "6.2" });
    // (b) DTF garment printing that used 3 m of the roll.
    const garment = await order([{ serviceType: "DTF", quantity: "20", unitPrice: "50", spec: { pass: opt("DTF_PASS", "PASS_4") } }]);
    const gg = (await db.orderGroup.findFirstOrThrow({ where: { orderId: garment.orderId } })).id;
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: gg, productId: roll, quantity: "3" });
    // (c) POS sale of 2.5 m of the roll.
    const pos = await order([{ serviceType: "RAW_MATERIAL", quantity: "2.5", unitPrice: "60", productPresetId: roll, saleUnit: "LINEAR_METER" }]);
    const posg = (await db.orderGroup.findFirstOrThrow({ where: { orderId: pos.orderId } })).id;
    await completeGates(db, owner, pos.orderId);
    await recordReady(db, owner, { orderId: pos.orderId, orderGroupId: posg, quantity: "1", readyDate: TODAY, idempotencyKey: randomUUID() });
    await recordDelivery(db, owner, { orderId: pos.orderId, orderGroupId: posg, quantity: "1", deliveredAt: TODAY, idempotencyKey: randomUUID() });

    const data = await getDtfTracking(db, owner, {});
    const row = (kind: string) => data.rows.find((r) => r.kind === kind)!;
    expect(row("PAPER")).toMatchObject({ linearMeters: "6", repetitions: 4, pass: "6 Pass 80%", consumed: "6.2", salesAmount: "720.00", pricePerMeter: "120.00", materialCost: "186.00", multiItemOrder: true, orderPaid: "500.00" });
    expect(row("GARMENT")).toMatchObject({ consumed: "3", salesAmount: null, materialCost: "90.00" });
    expect(row("POS")).toMatchObject({ consumed: "2.5", salesAmount: "150.00" });
    // 44. Sales = DTF items only (720 + 150), never the 10,720 multi-department invoice.
    expect(data.totals).toMatchObject({ soldMeters: "6", consumed: "11.7", sales: "870.00", materialCost: "351.00" });
    // Filters.
    expect((await getDtfTracking(db, owner, { kind: "GARMENT" })).rows).toHaveLength(1);
    expect((await getDtfTracking(db, owner, { pass: "4 Pass" })).rows.map((r) => r.kind)).toEqual(["GARMENT"]);
    // Permission filtering: quantities only for a tracker without prices / costs.
    const tracker = await createTestUser(db, "STAFF", undefined, ["orders:view", "dtf:track"]);
    await db.order.updateMany({ data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    const limited = await getDtfTracking(db, tracker, {});
    expect(limited.rows).toHaveLength(3);
    for (const r of limited.rows) for (const k of ["salesAmount", "pricePerMeter", "materialCost", "supplierObligation", "orderPaid"]) expect(r).not.toHaveProperty(k);
    expect(limited.totals).not.toHaveProperty("sales");
    await expect(getDtfTracking(db, await createTestUser(db, "STAFF", undefined, ["orders:view"]), {})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  // ─── 40, 41, 43. Department / technician / partner scope ───

  it("a DTF technician works only DTF items (stages, consumption) and sees quantities only; partners stay in their department", async () => {
    const { orderId, e, d } = await ghe();
    const roll = (await createProduct(db, owner, { name: "رول", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "STOCK", materialKind: "DTF_PAPER" })).productId;
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId: roll, quantity: "50", unitCost: "30" });
    const tech = await createTestUser(db, "STAFF", undefined, []);
    await setDepartmentMembership(db, owner, { userId: tech.id, departmentId: dep.PRINTING, canViewWork: true, canViewMoney: false, canRecordProduction: true, workTypes: ["DTF"] });
    const view = await getDepartmentOperations(db, tech, dep.PRINTING, orderId);
    expect(view.items.map((i) => i.id)).toEqual([d.id]);
    expect(JSON.stringify(view)).not.toMatch(/unitPrice|lineTotal|totalCost|unitCost|avgCost|obligation/);
    const dtfStage = await db.itemWorkflowStage.findFirstOrThrow({ where: { orderGroupId: d.id, position: 1 } });
    await changeStage(db, tech, { stageId: dtfStage.id, action: "complete", expectedVersion: 0 }, { departmentId: dep.PRINTING });
    const embStage = await db.itemWorkflowStage.findFirstOrThrow({ where: { orderGroupId: e.id, position: 1 } });
    await expect(changeStage(db, tech, { stageId: embStage.id, action: "complete", expectedVersion: 0 }, { departmentId: dep.PRINTING })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await consumeMaterial(db, tech, { idempotencyKey: randomUUID(), orderGroupId: d.id, productId: roll, quantity: "2" }, { departmentId: dep.PRINTING });
    await expect(consumeMaterial(db, tech, { idempotencyKey: randomUUID(), orderGroupId: e.id, productId: roll, quantity: "1" }, { departmentId: dep.PRINTING })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // No company inventory access, no adjustments.
    const { listProducts, recordAdjustment } = await import("@/server/services/inventory-service");
    await expect(listProducts(db, tech, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(recordAdjustment(db, tech, { idempotencyKey: randomUUID(), productId: roll, quantity: "5", reason: "زيادة" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getOrderOperations(db, tech, orderId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A partner of embroidery can't reach printing items.
    const { createStaffAccount } = await import("@/server/services/staff-access-service");
    const { userId } = await createStaffAccount(db, owner, { name: "ورشة", email: "p@benuuprint.test", password: "partner-pass-123", ownerPassword: OWNER.password, kind: "PARTNER" });
    const partner = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, role: true, permissions: true } });
    await setDepartmentMembership(db, owner, { userId, departmentId: dep.EMBROIDERY, canViewWork: true, canViewMoney: false, canRecordProduction: true });
    await expect(getDepartmentOperations(db, partner, dep.PRINTING, orderId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await getDepartmentOperations(db, partner, dep.EMBROIDERY, orderId)).items.map((i) => i.id)).toEqual([e.id]);
  });
});
