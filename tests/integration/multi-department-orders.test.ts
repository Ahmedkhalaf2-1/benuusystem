import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import { isItemSpecs } from "@/lib/orders/services";
import type { CreateOrderPayload, UpdateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { closeOrderCosts, getCostWorkspace } from "@/server/services/cost-review-service";
import { createOption, updateOption } from "@/server/services/option-service";
import { createOrder, getOrderDetails, listOrders, updateOrder } from "@/server/services/order-service";
import { recordPayment } from "@/server/services/payment-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, LEGACY_STAFF_PERMISSIONS, migrateTestDatabase, resetDatabase } from "../support/test-db";

/**
 * Phase 1 — multi-department orders: one customer, one order, one
 * consolidated invoice with items of several departments, dynamic
 * specifications, sizes, placements, paper printing and invoice editing.
 */
const TODAY = todayDateString();
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };

describe.skipIf(!hasTestDatabase)("multi-department orders (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (category: string, code: string) => string;
  let dep: Record<string, string>;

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
    const departments = await db.department.findMany({ select: { id: true, kind: true } });
    dep = Object.fromEntries(departments.filter((d) => d.kind).map((d) => [d.kind!, d.id]));
  });

  const manufacturing = (overrides: Record<string, unknown> = {}) => ({
    serviceType: "GARMENT",
    quantity: "100",
    unitPrice: "500",
    spec: { productType: opt("PRODUCT_TYPE", "TSHIRT"), fit: opt("FIT", "REGULAR"), fabricType: opt("FABRIC_TYPE", "COTTON"), fabricColor: opt("FABRIC_COLOR", "BLACK") },
    sizes: [
      { label: "M", quantity: "40" },
      { label: "L", quantity: "40" },
      { label: "XL", quantity: "20" },
    ],
    ...overrides,
  });
  const embroidery = (overrides: Record<string, unknown> = {}) => ({
    serviceType: "EMBROIDERY",
    quantity: "100",
    unitPrice: "20",
    spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE"), opt("THREAD_COLOR", "GOLD")] },
    placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }],
    ...overrides,
  });
  const dtf = (overrides: Record<string, unknown> = {}) => ({
    serviceType: "DTF",
    quantity: "100",
    unitPrice: "50",
    spec: { pass: opt("DTF_PASS", "PASS_6_80") },
    placements: [{ optionId: opt("PLACEMENT", "UPPER_BACK") }, { optionId: opt("PLACEMENT", "RIGHT_SLEEVE"), quantity: "60" }],
    ...overrides,
  });

  function payload(groups: Record<string, unknown>[], overrides: Partial<CreateOrderPayload> = {}): CreateOrderPayload {
    return {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "GHE", phone: "01012345678" },
      title: "يونيفورم GHE",
      productType: "متعدد",
      pricing: "items",
      unit: "PIECE",
      groups: groups as CreateOrderPayload["groups"],
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
      ...overrides,
    };
  }

  // ─── 1. Single department ───

  it("creates a single-department order with specifications, label snapshots, sizes and placements", async () => {
    const { orderId } = await createOrder(db, owner, payload([embroidery({ sizes: [{ label: "S", quantity: "30" }, { label: "M", quantity: "70" }] })]));
    const order = await getOrderDetails(db, owner, orderId);
    expect(order!.money!.totalPrice).toBe("2000.00");
    const g = order!.groups[0]!;
    expect(g.department?.id).toBe(dep.EMBROIDERY);
    expect(g.operations).toEqual(["EMBROIDERY"]);
    expect(g.service!.type).toBe("EMBROIDERY");
    expect(g.service!.lines).toEqual([
      { label: "نوع الخيط", value: "خيط بوليستر" },
      { label: "ألوان الخيط", value: "أبيض، دهبي" },
    ]);
    expect(g.sizes.map((s) => [s.label, s.quantity])).toEqual([["S", 30], ["M", 70]]);
    expect(g.service!.placements.map((p) => p.label)).toEqual(["صدر شمال"]);
    // Embroidery never needs a supplier at order time: no cost row is created.
    expect(await db.orderCost.count({ where: { orderId } })).toBe(0);
  });

  // ─── 2 & 3. Multi-department + the GHE invoice ───

  it("GHE: manufacturing 100×500 + embroidery 100×20 + DTF 100×50 = one invoice of 57,000 EGP", async () => {
    const { orderId } = await createOrder(db, owner, payload([manufacturing(), embroidery(), dtf()]));
    const order = (await getOrderDetails(db, owner, orderId))!;
    expect(order.money!.totalPrice).toBe("57000.00");
    expect(order.groups.map((g) => g.lineTotal)).toEqual(["50000.00", "2000.00", "5000.00"]);
    expect(order.groups.map((g) => g.department?.id)).toEqual([dep.MANUFACTURING, dep.EMBROIDERY, dep.PRINTING]);
    expect(order.multiDepartment).toBe(true);
    // ONE order, ONE invoice — never one per department.
    expect(await db.order.count()).toBe(1);
    expect(await db.orderGroup.count({ where: { orderId } })).toBe(3);
    // Placement-specific quantities are work on the same garments, not extra pieces.
    const printing = order.groups[2]!;
    expect(printing.quantity).toBe(100);
    expect(printing.service!.placements.map((p) => [p.label, p.quantity])).toEqual([["ضهر فوق", null], ["كم يمين", 60]]);
    // The server is authoritative: a browser total is ignored.
    const tampered = await createOrder(db, owner, payload([manufacturing(), embroidery(), dtf()], { totalPrice: "1" } as Partial<CreateOrderPayload>));
    expect((await getOrderDetails(db, owner, tampered.orderId))!.money!.totalPrice).toBe("57000.00");
  });

  it("department filtering lists the same order once in each relevant department, never in others", async () => {
    const ghe = await createOrder(db, owner, payload([manufacturing(), embroidery(), dtf()]));
    const embOnly = await createOrder(db, owner, payload([embroidery()], { title: "تطريز بس" }));
    const ids = async (department?: string) => (await listOrders(db, owner, { department })).items.map((o) => o.id).sort();
    expect(await ids("EMBROIDERY")).toEqual([ghe.orderId, embOnly.orderId].sort());
    expect(await ids("PRINTING")).toEqual([ghe.orderId]);
    expect(await ids("MANUFACTURING")).toEqual([ghe.orderId]);
    expect(await ids("PAPER_PRINTING")).toEqual([]);
    expect(await ids()).toHaveLength(2);
    // Consolidated identity: each listing shows the whole invoice total.
    const row = (await listOrders(db, owner, { department: "PRINTING" })).items[0]!;
    expect(row.money!.totalPrice).toBe("57000.00");
  });

  it("operational views: new, delayed, ready, produced, delivered and awaiting costs (overlapping, independent)", async () => {
    const a = await createOrder(db, owner, payload([embroidery({ quantity: "10", placements: [] })], { title: "A" }));
    const late = await createOrder(db, owner, payload([embroidery({ quantity: "5", placements: [] })], { title: "late", receivedDate: "2020-01-01", deliveryDate: "2020-01-05" }));
    const g = (await db.orderGroup.findFirstOrThrow({ where: { orderId: a.orderId } })).id;
    await completeGates(db, owner, a.orderId);
    const { recordStageProgress, recordDelivery } = await import("@/server/services/production-service");
    await recordStageProgress(db, owner, { orderId: a.orderId, orderGroupId: g, operation: "EMBROIDERY", quantity: "10", workDate: TODAY, idempotencyKey: randomUUID(), alsoReady: true });
    const view = async (status: Parameters<typeof listOrders>[2]["status"]) => (await listOrders(db, owner, { status })).items.map((o) => o.title).sort();
    expect(await view("overdue")).toEqual(["late"]);
    expect(await view("ready")).toEqual(["A"]);
    expect(await view("produced")).toEqual(["A"]);
    expect(await view("costs")).toEqual(["A", "late"]);
    await recordDelivery(db, owner, { orderId: a.orderId, orderGroupId: g, quantity: "10", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    expect(await view("COMPLETED")).toEqual(["A"]);
    expect(await view("ready")).toEqual([]);
    expect(late.orderId).toBeTruthy();
  });

  // ─── 4. Dynamic dependent validation ───

  it("validates each service's own questions: required fields, categories, unknown fields and parent options", async () => {
    await expect(createOrder(db, owner, payload([dtf({ spec: {} })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.spec.pass": [expect.any(String)] } });
    // An option of another category (a thread colour as a DTF pass).
    await expect(createOrder(db, owner, payload([dtf({ spec: { pass: opt("THREAD_COLOR", "WHITE") } })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.spec.pass": [expect.stringContaining("مش موجود")] } });
    // A field the service doesn't have.
    await expect(createOrder(db, owner, payload([dtf({ spec: { pass: opt("DTF_PASS", "PASS_4"), threadColors: [opt("THREAD_COLOR", "WHITE")] } })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.spec.threadColors": [expect.any(String)] } });
    // Silkscreen: number of colours in range.
    const silk = { serviceType: "SILKSCREEN", quantity: "10", unitPrice: "30", spec: { ink: opt("SILK_INK", "PLASTISOL"), effects: [opt("SILK_EFFECT", "PUFF")], colorsCount: "40" } };
    await expect(createOrder(db, owner, payload([silk]))).rejects.toMatchObject({ fieldErrors: { "groups.0.spec.colorsCount": [expect.any(String)] } });
    // Parent rule: a vinyl colour limited to «رابر» can't go with «بف» only.
    const { option: rubberRed } = await createOption(db, owner, { category: "VINYL_COLOR", labelAr: "أحمر رابر", parentId: opt("VINYL_TYPE", "RUBBER") }, "settings");
    const vinyl = (types: string[]) => ({ serviceType: "VINYL", quantity: "10", unitPrice: "40", spec: { vinylTypes: types, vinylColors: [rubberRed.id] } });
    await expect(createOrder(db, owner, payload([vinyl([opt("VINYL_TYPE", "PUFF")])]))).rejects.toMatchObject({ fieldErrors: { "groups.0.spec.vinylColors": [expect.stringContaining("رابر")] } });
    const ok = await createOrder(db, owner, payload([vinyl([opt("VINYL_TYPE", "PUFF"), opt("VINYL_TYPE", "RUBBER")])]));
    expect(ok.created).toBe(true);
    // Unknown service.
    await expect(createOrder(db, owner, payload([{ serviceType: "SPACE_PRINT", quantity: "1", unitPrice: "1" }]))).rejects.toMatchObject({ fieldErrors: { "groups.0.serviceType": [expect.any(String)] } });
  });

  // ─── 7. Historical option values ───

  it("renaming or deactivating an option never changes saved orders; edits may keep it, new orders can't use it", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf()]));
    await updateOption(db, owner, { id: opt("DTF_PASS", "PASS_6_80"), labelAr: "سته باس ٨٠" });
    await updateOption(db, owner, { id: opt("PLACEMENT", "UPPER_BACK"), isActive: false });
    const before = (await getOrderDetails(db, owner, orderId))!;
    expect(before.groups[0]!.service!.lines).toEqual([{ label: "الباس", value: "6 Pass 80%" }]);
    expect(before.groups[0]!.service!.placements[0]!.label).toBe("ضهر فوق");
    // New order with the deactivated placement: refused.
    await expect(createOrder(db, owner, payload([dtf()]))).rejects.toMatchObject({ fieldErrors: { "groups.0.placements.0.optionId": [expect.stringContaining("متوقف")] } });
    // Editing the old order with the same (inactive) placement: allowed, snapshot kept.
    const o = before;
    await updateOrder(db, owner, editPayload(o, { notes: "ملاحظة جديدة" }));
    const after = (await getOrderDetails(db, owner, orderId))!;
    expect(after.groups[0]!.service!.placements[0]!.label).toBe("ضهر فوق");
    expect(after.groups[0]!.service!.lines[0]!.value).toBe("6 Pass 80%");
  });

  // ─── 8 & 9 & 10. Sizes and placements ───

  it("size breakdowns reconcile per item; items may have different breakdowns or none", async () => {
    await expect(createOrder(db, owner, payload([manufacturing({ sizes: [{ label: "M", quantity: "50" }] })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.sizes": [expect.stringContaining("50")] } });
    await expect(createOrder(db, owner, payload([manufacturing({ sizes: [{ label: "M", quantity: "50" }, { label: "m", quantity: "50" }] })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.sizes": [expect.stringContaining("متكرر")] } });
    const { orderId } = await createOrder(db, owner, payload([manufacturing(), embroidery({ sizes: [{ label: "XXL", quantity: "100" }] }), dtf()]));
    const groups = (await getOrderDetails(db, owner, orderId))!.groups;
    expect(groups.map((g) => g.sizes.map((s) => `${s.label}:${s.quantity}`).join(","))).toEqual(["M:40,L:40,XL:20", "XXL:100", ""]);
  });

  it("allows several placements per item with stable ids, and refuses placements for paper and material sales", async () => {
    const { orderId } = await createOrder(db, owner, payload([dtf()]));
    const rows = await db.orderItemPlacement.findMany({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } });
    expect(rows).toHaveLength(2);
    const paper = { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: opt("DTF_PASS", "PASS_4") }, paperMaterial: { productId: randomUUID() }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }] };
    await expect(createOrder(db, owner, payload([paper]))).rejects.toMatchObject({ fieldErrors: { "groups.0.placements": [expect.any(String)] } });
    const raw = { serviceType: "RAW_MATERIAL", name: "حبر", saleUnit: "LITER", quantity: "2.5", unitPrice: "300", placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }] };
    await expect(createOrder(db, owner, payload([raw]))).rejects.toMatchObject({ fieldErrors: { "groups.0.placements": [expect.any(String)] } });
    // A placement can't name more pieces than the item has.
    await expect(createOrder(db, owner, payload([dtf({ placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST"), quantity: "101" }] })]))).rejects.toMatchObject({ fieldErrors: { "groups.0.placements.0.quantity": [expect.any(String)] } });
    // Editing keeps the ids of placements that stay.
    const o = (await getOrderDetails(db, owner, orderId))!;
    const keptId = rows[0]!.id;
    const item = o.groups[0]!;
    await updateOrder(db, owner, editPayload(o, {}, [{ ...groupFromDetails(item), placements: [{ optionId: rows[0]!.optionId }, { optionId: opt("PLACEMENT", "CENTER_CHEST") }] }]));
    const after = await db.orderItemPlacement.findMany({ where: { orderGroupId: item.id }, orderBy: { position: "asc" } });
    expect(after.map((p) => p.id)[0]).toBe(keptId);
    expect(after).toHaveLength(2);
  });

  // ─── 23. Paper printing: linear meters + inventory material (Phase 2 replaces the Phase 1 draft cost) ───

  it("paper printing keeps the linear-meter rule; its material is a requirement on inventory, never a draft supplier cost", async () => {
    const { createProduct, recordOpeningBalance } = await import("@/server/services/inventory-service");
    const { productId } = await createProduct(db, owner, { name: "رول DTF 60", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "MADE_TO_ORDER", materialKind: "DTF_PAPER" });
    await recordOpeningBalance(db, owner, { idempotencyKey: randomUUID(), productId, quantity: "50", unitCost: "40" });
    const paper = { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: opt("DTF_PASS", "PASS_6_100") }, paperMaterial: { productId } };
    // The material reference is required.
    await expect(createOrder(db, owner, payload([{ ...paper, paperMaterial: undefined }]))).rejects.toMatchObject({ fieldErrors: { "groups.0.paperMaterial.productId": [expect.any(String)] } });
    const { orderId } = await createOrder(db, owner, payload([paper]));
    const order = (await getOrderDetails(db, owner, orderId))!;
    // 1.5 m × 4 copies = 6 linear meters × 120 = 720.
    expect(order.money!.totalPrice).toBe("720.00");
    expect(order.groups[0]!.work).toMatchObject({ pricingBasis: "LINEAR_METER", fileLengthMm: 1500, billableLengthMm: 6000, workKind: "DTF_PAPER" });
    expect(order.groups[0]!.department?.id).toBe(dep.PAPER_PRINTING);
    expect(order.groups[0]!.service!.lines).toContainEqual({ label: "الخامة", value: "رول DTF 60" });
    // No cost row and no supplier payable: 6 m of the 50 in stock are reserved for the order.
    expect(await db.orderCost.count({ where: { orderId } })).toBe(0);
    const req = await db.materialRequirement.findFirstOrThrow({ where: { orderId } });
    expect([req.required.toString(), req.reserved.toString(), req.purpose]).toEqual(["6", "6", "MATERIAL"]);
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId } })).reserved.toString()).toBe("6");
    expect(await db.stockMovement.count({ where: { orderId } })).toBe(0);
  });

  it("point of sale items reference an active product record and never simulate stock", async () => {
    const product = await db.productPreset.findFirstOrThrow({ where: { name: "كاب" } });
    const pos = { serviceType: "READY_PRODUCT", quantity: "12", unitPrice: "90", productPresetId: product.id, saleUnit: "PIECE" };
    await expect(createOrder(db, owner, payload([{ ...pos, productPresetId: undefined }]))).rejects.toMatchObject({ fieldErrors: { "groups.0.productPresetId": [expect.any(String)] } });
    await db.productPreset.update({ where: { id: product.id }, data: { isActive: false } });
    await expect(createOrder(db, owner, payload([pos]))).rejects.toMatchObject({ fieldErrors: { "groups.0.productPresetId": [expect.any(String)] } });
    await db.productPreset.update({ where: { id: product.id }, data: { isActive: true } });
    // An older «منتج جاهز» preset is made-to-order: the order is taken, the need is recorded, no stock moves.
    const { orderId } = await createOrder(db, owner, payload([pos]));
    const g = (await getOrderDetails(db, owner, orderId))!.groups[0]!;
    expect(g.service!.lines[0]).toEqual({ label: "المنتج", value: "كاب" });
    expect(g.lineTotal).toBe("1080.00");
    expect(g.operations).toEqual([]);
    expect(await db.stockMovement.count()).toBe(0);
    expect((await db.materialRequirement.findFirstOrThrow({ where: { orderId } })).required.toString()).toBe("12");
  });

  // ─── 12 & 13. Invoice editing ───

  function groupFromDetails(g: NonNullable<Awaited<ReturnType<typeof getOrderDetails>>>["groups"][number]) {
    const spec: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(g.service!.specs.fields)) spec[k] = v.type === "option" ? v.value.id : v.type === "options" ? v.values.map((x) => x.id) : String(v.value);
    return {
      id: g.id,
      serviceType: g.service!.type,
      spec,
      name: g.name ?? undefined,
      quantity: String(g.quantity),
      saleUnit: g.service!.unit ?? undefined,
      unitPrice: g.unitPrice ?? "",
      sizes: g.sizes.map((s) => ({ label: s.label, quantity: String(s.quantity) })),
      placements: g.service!.placements.map((p) => ({ optionId: p.optionId, quantity: p.quantity ? String(p.quantity) : undefined })),
      designAssetIds: g.service!.designs.map((d) => d.id),
      productPresetId: g.service!.specs.product?.id,
      fileLengthM: g.work.fileLengthMm ? String(g.work.fileLengthMm / 1000) : undefined,
    };
  }

  function editPayload(o: NonNullable<Awaited<ReturnType<typeof getOrderDetails>>>, overrides: Partial<UpdateOrderPayload> = {}, groups?: Record<string, unknown>[]): UpdateOrderPayload {
    return {
      orderId: o.id,
      customer: { mode: "existing", id: o.customerId },
      title: o.title,
      productType: o.productType,
      pricing: "items",
      unit: "PIECE",
      status: o.status as "NEW",
      receivedDate: o.receivedDate,
      deliveryDate: o.deliveryDate,
      notes: o.notes ?? undefined,
      expectedUpdatedAt: o.updatedAt,
      groups: (groups ?? o.groups.map(groupFromDetails)) as UpdateOrderPayload["groups"],
      ...overrides,
    };
  }

  it("edits the invoice with permissions, server totals and a full before/after revision (who and when)", async () => {
    const { orderId } = await createOrder(db, owner, payload([manufacturing(), embroidery(), dtf()]));
    let o = (await getOrderDetails(db, owner, orderId))!;
    const groups = o.groups.map(groupFromDetails);
    groups[1] = { ...groups[1]!, unitPrice: "25" };

    // Staff with orders:edit only: price changes refused.
    const editor = await createTestUser(db, "STAFF", undefined, LEGACY_STAFF_PERMISSIONS);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    o = (await getOrderDetails(db, owner, orderId))!;
    await expect(updateOrder(db, editor, editPayload(o, {}, groups))).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Granted «تعديل الفاتورة»: allowed.
    const invoiceEditor = await createTestUser(db, "STAFF", undefined, [...LEGACY_STAFF_PERMISSIONS, "invoices:edit"]);
    await updateOrder(db, invoiceEditor, editPayload(o, { editReason: "العميل طلب لون خيط إضافي" }, groups));
    o = (await getOrderDetails(db, owner, orderId))!;
    expect(o.money!.totalPrice).toBe("57500.00");
    expect(o.groups[1]!.lineTotal).toBe("2500.00");

    const rev = await db.orderRevision.findFirstOrThrow({ where: { orderId } });
    expect(rev).toMatchObject({ version: 1, changedById: invoiceEditor.id, reason: "العميل طلب لون خيط إضافي" });
    expect(rev.totalBefore.toString()).toBe("57000");
    expect(rev.totalAfter.toString()).toBe("57500");
    expect(JSON.stringify(rev.before)).toContain('"unitPrice":"20.00"');
    expect(JSON.stringify(rev.after)).toContain('"unitPrice":"25.00"');
    expect(await db.auditLog.count({ where: { action: "INVOICE_EDITED", entityId: orderId, userId: invoiceEditor.id } })).toBe(1);
    expect(o.revisions).toHaveLength(1);
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).invoiceVersion).toBe(1);

    // A stale edit screen can't overwrite the newer invoice.
    await expect(updateOrder(db, owner, { ...editPayload(o, {}, groups), expectedUpdatedAt: new Date(0).toISOString() })).rejects.toMatchObject({ code: "CONFLICT" });

    // Staff without prices never see revision money.
    const noPrices = await createTestUser(db, "STAFF", undefined, ["orders:view"]);
    expect((await getOrderDetails(db, noPrices, orderId))!.revisions).toBeNull();
  });

  it("protects collected payments: the invoice total can't go below what was paid", async () => {
    const { orderId } = await createOrder(db, owner, payload([embroidery()], { advance: "1500", advanceMethod: "CASH", advancePaidAt: TODAY }));
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "400", paidAt: TODAY, method: "CASH" });
    const o = (await getOrderDetails(db, owner, orderId))!;
    const groups = o.groups.map(groupFromDetails);
    groups[0] = { ...groups[0]!, unitPrice: "15" }; // 1,500 < 1,900 paid
    await expect(updateOrder(db, owner, editPayload(o, {}, groups))).rejects.toMatchObject({ fieldErrors: { totalPrice: [expect.stringContaining("المدفوع")] } });
    expect(await db.orderPayment.count({ where: { orderId, voidedAt: null } })).toBe(2);
    expect(await db.orderRevision.count({ where: { orderId } })).toBe(0);
    // Down to exactly what was paid is fine; payments are untouched.
    groups[0] = { ...groups[0]!, unitPrice: "19" };
    await updateOrder(db, owner, editPayload(o, {}, groups));
    const after = (await getOrderDetails(db, owner, orderId))!;
    expect(after.money).toMatchObject({ totalPrice: "1900.00", paid: "1900.00", outstanding: "0.00" });
  });

  it("an invoice edit after costs were closed needs the owner's explicit confirmation, then flags them for review", async () => {
    const { orderId } = await createOrder(db, owner, payload([embroidery()]));
    const ws = await getCostWorkspace(db, owner, orderId);
    await closeOrderCosts(db, owner, { orderId, expectedVersion: ws!.order.costVersion, confirmZero: true });
    const o = (await getOrderDetails(db, owner, orderId))!;
    const groups = o.groups.map(groupFromDetails);
    groups[0] = { ...groups[0]!, quantity: "120", unitPrice: "20" };
    // Phase 2: closed costs are a lock — staff can't, and the owner must explicitly confirm reopening them.
    const editor = await createTestUser(db, "STAFF", undefined, [...LEGACY_STAFF_PERMISSIONS, "invoices:edit"]);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    const fresh = (await getOrderDetails(db, owner, orderId))!;
    await expect(updateOrder(db, editor, editPayload(fresh, {}, groups))).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(updateOrder(db, owner, editPayload(fresh, {}, groups))).rejects.toMatchObject({ fieldErrors: { acknowledgeClosedCosts: [expect.any(String)] } });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).costStatus).toBe("CLOSED");
    await updateOrder(db, owner, editPayload(fresh, { acknowledgeClosedCosts: true }, groups));
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).costStatus).toBe("NEEDS_REVIEW");
  });

  it("refuses edits that would rewrite recorded production (removing an item, cutting below produced)", async () => {
    const { orderId } = await createOrder(db, owner, payload([embroidery(), dtf()]));
    const o = (await getOrderDetails(db, owner, orderId))!;
    const { recordStageProgress } = await import("@/server/services/production-service");
    await completeGates(db, owner, orderId);
    await recordStageProgress(db, owner, { orderId, orderGroupId: o.groups[0]!.id, placementId: o.groups[0]!.service!.placements[0]!.id, operation: "EMBROIDERY", quantity: "50", workDate: TODAY, idempotencyKey: randomUUID() });
    const groups = o.groups.map(groupFromDetails);
    await expect(updateOrder(db, owner, editPayload((await getOrderDetails(db, owner, orderId))!, {}, [groups[1]!]))).rejects.toMatchObject({ code: "CONFLICT" });
    groups[0] = { ...groups[0]!, quantity: "40" };
    await expect(updateOrder(db, owner, editPayload((await getOrderDetails(db, owner, orderId))!, {}, groups))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  // ─── 22. Concurrency & duplicates ───

  it("concurrent identical submits create ONE order; order codes are unique", async () => {
    const p = payload([manufacturing(), embroidery(), dtf()], { code: "ghe-2026" });
    const results = await Promise.all([createOrder(db, owner, p), createOrder(db, owner, p), createOrder(db, owner, p)]);
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(await db.order.count()).toBe(1);
    expect(await db.orderItemPlacement.count()).toBe(3);
    expect((await db.order.findFirstOrThrow()).code).toBe("GHE-2026");
    await expect(createOrder(db, owner, payload([embroidery()], { code: "GHE-2026" }))).rejects.toMatchObject({ fieldErrors: { code: [expect.any(String)] } });
  });

  // ─── 21. Regression: payments, treasury, production, delivery, department finance ───

  it("a multi-department order flows through payments, treasury, department production, delivery and finance", async () => {
    const { createAccount, getTreasuryOverview } = await import("@/server/services/treasury-service");
    const { recordDepartmentStage, recordDepartmentReady, getDepartmentsOverview, setDepartmentMembership } = await import("@/server/services/department-service");
    const { recordDelivery } = await import("@/server/services/production-service");
    const account = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "0", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
    const { orderId } = await createOrder(db, owner, payload([manufacturing(), embroidery(), dtf()], { advance: "20000", advanceMethod: "CASH", advancePaidAt: TODAY, advanceAccountId: account }));
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "7000", paidAt: TODAY, method: "CASH", accountId: account });
    const range = { from: "2026-01-01", to: "2099-12-31" };
    expect((await getTreasuryOverview(db, owner, range)).accounts.find((a) => a.id === account)!.balance).toBe("27000.00");

    // The embroidery partner records its own item; the order is NOT complete because one department finished.
    const emb = await createTestUser(db, "STAFF", undefined, []);
    await setDepartmentMembership(db, owner, { userId: emb.id, departmentId: dep.EMBROIDERY, canViewWork: true, canViewMoney: false, canRecordProduction: true });
    const groups = (await getOrderDetails(db, owner, orderId))!.groups;
    const embItem = groups[1]!;
    await completeGates(db, owner, orderId);
    await recordDepartmentStage(db, emb, dep.EMBROIDERY, { orderId, orderGroupId: embItem.id, placementId: embItem.service!.placements[0]!.id, operation: "EMBROIDERY", quantity: "100", workDate: TODAY, idempotencyKey: randomUUID() });
    await recordDepartmentReady(db, emb, dep.EMBROIDERY, { orderId, orderGroupId: embItem.id, quantity: "100", readyDate: TODAY, idempotencyKey: randomUUID() });
    await recordDelivery(db, owner, { orderId, orderGroupId: embItem.id, quantity: "100", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    let order = (await getOrderDetails(db, owner, orderId))!;
    expect(order.status).toBe("IN_PROGRESS");
    // Department money reconciles with the one invoice (no double counting).
    const overview = await getDepartmentsOverview(db, owner);
    expect(overview.totals.valueBalanced).toBe(true);
    expect(overview.totals.collectionsBalanced).toBe(true);
    const value = (id: string) => overview.departments.find((d) => d.id === id)!.stats.money.workValue;
    expect([value(dep.MANUFACTURING), value(dep.EMBROIDERY), value(dep.PRINTING)]).toEqual(["50000.00", "2000.00", "5000.00"]);
    // Completing every item completes the order.
    const { recordStageProgress } = await import("@/server/services/production-service");
    // Manufacturing (sized: every record names its size).
    const m = groups[0]!;
    const bySize = { sizes: m.sizes.map((s) => ({ sizeId: s.id, quantity: String(s.quantity) })) };
    await recordStageProgress(db, owner, { orderId, orderGroupId: m.id, operation: "MANUFACTURING", ...bySize, workDate: TODAY, idempotencyKey: randomUUID(), alsoReady: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: m.id, ...bySize, deliveredAt: TODAY, idempotencyKey: randomUUID() });
    // DTF: each placement on its own (upper back on 100, right sleeve on 60), then the finished garments.
    const p = groups[2]!;
    for (const pl of p.service!.placements) await recordStageProgress(db, owner, { orderId, orderGroupId: p.id, placementId: pl.id, operation: "DTF", quantity: String(pl.quantity ?? 100), workDate: TODAY, idempotencyKey: randomUUID() });
    const { recordReady } = await import("@/server/services/production-service");
    await recordReady(db, owner, { orderId, orderGroupId: p.id, quantity: "100", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: p.id, quantity: "100", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    order = (await getOrderDetails(db, owner, orderId))!;
    expect(order.status).toBe("COMPLETED");
    expect(order.money).toMatchObject({ totalPrice: "57000.00", paid: "27000.00", outstanding: "30000.00" });
  });

  // ─── 19. Backward compatibility ───

  it("older orders keep working: created by the older payload, listed, filtered and edited without a revision", async () => {
    const legacy = await createOrder(db, owner, {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "عميل قديم", phone: "" },
      title: "تيشيرتات قديمة",
      productType: "تيشيرت",
      unit: "PIECE",
      quantity: "50",
      totalPrice: "5000",
      groups: [{ operations: ["DTF"] }],
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
    });
    const o = (await getOrderDetails(db, owner, legacy.orderId))!;
    expect(o.multiDepartment).toBe(false);
    expect(o.groups[0]!.service).toBeNull();
    // Derived work type for access (single DTF operation), department from the older rule.
    expect((await db.orderGroup.findFirstOrThrow({ where: { orderId: legacy.orderId } })).serviceType).toBe("DTF");
    expect((await listOrders(db, owner, { department: "PRINTING" })).items.map((x) => x.id)).toEqual([legacy.orderId]);
    // Edit the legacy order with the older payload: nothing about items changes → no invoice revision.
    await updateOrder(db, owner, {
      orderId: o.id,
      customer: { mode: "existing", id: o.customerId },
      title: "تيشيرتات قديمة (معدّل)",
      productType: o.productType,
      unit: "PIECE",
      quantity: "50",
      totalPrice: "5000",
      status: "NEW",
      groups: [{ id: o.groups[0]!.id, operations: ["DTF"] }],
      receivedDate: o.receivedDate,
      deliveryDate: o.deliveryDate,
    });
    expect(await db.orderRevision.count()).toBe(0);
    expect((await getOrderDetails(db, owner, legacy.orderId))!.money!.totalPrice).toBe("5000.00");
    expect(isItemSpecs((await db.orderGroup.findFirstOrThrow({ where: { orderId: legacy.orderId } })).specs)).toBe(false);
  });
});
