import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import { resolveMonth } from "@/lib/period/month";
import type { CreateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { createProduct, reconcileBalances } from "@/server/services/inventory-service";
import {
  adjustCountLine,
  checkCountLine,
  createEquipment,
  createWarehouseProduct,
  getInventoryCount,
  listEquipment,
  listPurchases,
  openInventoryCount,
  purchasesByDepartment,
  registerPurchase,
  searchInventory,
  setEquipmentCondition,
} from "@/server/services/operations-inventory-service";
import { createOption, listOptions, updateOption } from "@/server/services/option-service";
import { createOrder, listOrders } from "@/server/services/order-service";
import { loadGroupProgress, recordDeliveryBatch, recordProductionBatch } from "@/server/services/production-service";
import { createSupplier } from "@/server/services/supplier-service";
import { advanceToStage } from "@/server/services/workflow-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 1 (operations): purchases, batch production / delivery, timeline, warehouses, equipment, monthly counts. */
const TODAY = todayDateString();
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };

describe.skipIf(!hasTestDatabase)("operations phase 1 (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (category: string, code: string) => string;
  let dep: Record<string, string>;
  let wh: Record<string, string>;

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
  });

  const order = (groups: Record<string, unknown>[]): CreateOrderPayload => ({
    idempotencyKey: randomUUID(),
    customer: { mode: "new", name: "معاذ", phone: "01012345678" },
    title: "روتكس",
    productType: "متعدد",
    pricing: "items",
    unit: "PIECE",
    groups: groups as CreateOrderPayload["groups"],
    receivedDate: TODAY,
    deliveryDate: "2099-12-31",
  });
  const dtf = (quantity: string, placements = ["LEFT_CHEST", "UPPER_BACK"]) => ({
    serviceType: "DTF",
    quantity,
    unitPrice: "50",
    spec: { pass: opt("DTF_PASS", "PASS_6_80") },
    placements: placements.map((p) => ({ optionId: opt("PLACEMENT", p) })),
  });

  async function thread() {
    const supplier = await createSupplier(db, owner, { name: "مورد الخيوط", phone: "", notes: "" } as never);
    const supplierId = "supplierId" in supplier ? (supplier as { supplierId: string }).supplierId : (supplier as { id: string }).id;
    const p = await createWarehouseProduct(db, owner, { idempotencyKey: randomUUID(), warehouseId: wh.EMBROIDERY!, name: "خيط كحلي", classification: "RAW_MATERIAL", unit: "CONE", availability: "STOCK", variant: "كحلي", minStock: "5" });
    return { productId: p.productId, supplierId };
  }

  it("1–2. purchasing 10 thread cones adds stock once, allocates the department and creates the supplier payable; a retry duplicates nothing", async () => {
    const { productId, supplierId } = await thread();
    const product = await db.productPreset.findUniqueOrThrow({ where: { id: productId } });
    expect(product.departmentId).toBe(dep.EMBROIDERY);
    const key = randomUUID();
    const body = { idempotencyKey: key, productId, departmentId: dep.EMBROIDERY!, quantity: "10", unitCost: "25", date: TODAY, supplierId, payment: "CREDIT" as const };
    const first = await registerPurchase(db, owner, body);
    expect(first).toMatchObject({ created: true, total: "250.00" });
    const again = await registerPurchase(db, owner, body);
    expect(again).toMatchObject({ created: false, procurementId: first.procurementId, movementId: first.movementId });
    const bal = await db.stockBalance.findUniqueOrThrow({ where: { productId_sizeLabel: { productId, sizeLabel: "" } } });
    expect(bal.onHand.toString()).toBe("10");
    expect(await db.procurement.count()).toBe(1);
    expect(await db.stockMovement.count({ where: { type: "PURCHASE_RECEIPT" } })).toBe(1);
    expect(await db.outgoingPayment.count()).toBe(0); // on credit: owed, not paid
    const proc = await db.procurement.findUniqueOrThrow({ where: { id: first.procurementId } });
    expect(proc.departmentId).toBe(dep.EMBROIDERY);
    const history = await listPurchases(db, owner, resolveMonth(null));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: "CREDIT", total: "250.00", quantity: "10" });
    const byDept = await purchasesByDepartment(db, resolveMonth(null));
    expect(byDept.get(dep.EMBROIDERY!)).toBe("250.00");
    // Purchases are stock: no general expense or order cost is created.
    expect(await db.generalExpense.count()).toBe(0);
    expect(await db.orderCost.count()).toBe(0);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("a paid purchase pays the procurement from the treasury once; credit needs a supplier", async () => {
    const { productId } = await thread();
    await expect(registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.EMBROIDERY!, quantity: "2", unitCost: "30", payment: "CREDIT" })).rejects.toMatchObject({ fieldErrors: { supplierId: [expect.any(String)] } });
    const key = randomUUID();
    const body = { idempotencyKey: key, productId, departmentId: dep.EMBROIDERY!, quantity: "2", unitCost: "30", payment: "PAID" as const, method: "CASH" as const };
    await registerPurchase(db, owner, body);
    await registerPurchase(db, owner, body);
    const pays = await db.outgoingPayment.findMany();
    expect(pays).toHaveLength(1);
    expect(pays[0]!.amount.toString()).toBe("60");
    expect(pays[0]!.procurementId).not.toBeNull();
    expect((await listPurchases(db, owner, resolveMonth(null)))[0]!.status).toBe("PAID");
  });

  it("3–5. production: several items and placements in one submission; 2 placements × 50 = 50 garments; full registers only the remainder", async () => {
    const { orderId } = await createOrder(db, owner, order([dtf("148"), dtf("113"), dtf("10", ["LEFT_CHEST"])]));
    await completeGates(db, owner, orderId);
    const [a, b] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" }, include: { placements: { orderBy: { position: "asc" } } } });
    const key = randomUUID();
    const partial = {
      orderId,
      idempotencyKey: key,
      mode: "PARTIAL" as const,
      date: TODAY,
      lines: [
        { orderGroupId: a!.id, placementId: a!.placements[0]!.id, quantity: 50 },
        { orderGroupId: a!.id, placementId: a!.placements[1]!.id, quantity: 50 },
        { orderGroupId: b!.id, placementId: b!.placements[0]!.id, quantity: 30 },
      ],
    };
    const r = await recordProductionBatch(db, owner, partial);
    expect(r.created).toBe(true);
    expect(await recordProductionBatch(db, owner, partial)).toMatchObject({ created: false });
    let groups = await loadGroupProgress(db, orderId);
    expect(groups[0]!.ready).toBe(50); // not 100: both placements are on the same garments
    expect(groups[0]!.placement[a!.placements[0]!.id]).toBe(50);
    expect(groups[1]!.ready).toBe(0); // one placement of two done
    expect(groups[1]!.placement[b!.placements[0]!.id]).toBe(30);
    // Overproduction is refused (148 − 50 = 98 left on that placement).
    await expect(recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", date: TODAY, lines: [{ orderGroupId: a!.id, placementId: a!.placements[0]!.id, quantity: 99 }] })).rejects.toThrow(/فاضل/);
    // Full: exactly the remainder, never the already recorded work again.
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    groups = await loadGroupProgress(db, orderId);
    expect(groups.map((g) => g.ready)).toEqual([148, 113, 10]);
    expect(groups[0]!.placement[a!.placements[0]!.id]).toBe(148);
    const stageSum = await db.productionStageProgress.aggregate({ where: { orderGroupId: a!.id, placementId: a!.placements[0]!.id }, _sum: { quantity: true } });
    expect(stageSum._sum.quantity).toBe(148);
    await expect(recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY })).rejects.toThrow(/بالكامل/);
  });

  it("8–9. deliveries: full is refused until production is complete; partial never exceeds produced or ordered; repeated deliveries update the remainder", async () => {
    const { orderId } = await createOrder(db, owner, order([dtf("20", ["LEFT_CHEST"]), dtf("10", ["UPPER_BACK"])]));
    await completeGates(db, owner, orderId);
    const [a, b] = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", date: TODAY, lines: [{ orderGroupId: a!.id, placementId: (await db.orderItemPlacement.findFirstOrThrow({ where: { orderGroupId: a!.id } })).id, quantity: 12 }] });
    await expect(recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", deliveredAt: TODAY })).rejects.toThrow(/الإنتاج لسه مخلصش/);
    expect(await db.delivery.count()).toBe(0);
    await expect(recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", deliveredAt: TODAY, lines: [{ orderGroupId: a!.id, quantity: 13 }] })).rejects.toThrow(/12/);
    const key = randomUUID();
    const first = { orderId, idempotencyKey: key, mode: "PARTIAL" as const, deliveredAt: TODAY, lines: [{ orderGroupId: a!.id, quantity: 5 }] };
    await recordDeliveryBatch(db, owner, first);
    expect(await recordDeliveryBatch(db, owner, first)).toMatchObject({ created: false });
    await recordDeliveryBatch(db, owner, { ...first, idempotencyKey: randomUUID(), lines: [{ orderGroupId: a!.id, quantity: 7 }] });
    let groups = await loadGroupProgress(db, orderId);
    expect(groups[0]!.delivered).toBe(12);
    await expect(recordDeliveryBatch(db, owner, { ...first, idempotencyKey: randomUUID(), lines: [{ orderGroupId: a!.id, quantity: 1 }] })).rejects.toThrow();
    // Finish production, then deliver everything left in one go.
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    await recordDeliveryBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", deliveredAt: TODAY });
    groups = await loadGroupProgress(db, orderId);
    expect(groups.map((g) => g.delivered)).toEqual([20, 10]);
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("COMPLETED");
    expect(b).toBeDefined();
  });

  it("6–7. timeline: jumps several stages (each completed and logged); missing paper asks for confirmation; going back needs production:correct", async () => {
    const { productId } = await createProduct(db, owner, { name: "رول DTF 60", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "MADE_TO_ORDER", materialKind: "DTF_PAPER" });
    const paper = { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: opt("DTF_PASS", "PASS_6_100") }, paperMaterial: { productId, supplier: { mode: "existing", id: (await db.supplier.create({ data: { name: "مورد الورق", createdById: owner.id } })).id }, unitCost: "100" } };
    const { orderId } = await createOrder(db, owner, order([paper]));
    const stages = await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } });
    const target = stages[3]!; // CONSUMPTION — three earlier stages in between
    const ask = await advanceToStage(db, owner, { stageId: target.id, expectedVersion: target.version });
    expect(ask).toMatchObject({ needsConfirmation: true, missing: [{ productId, missing: "6" }] });
    expect(await db.itemWorkflowStage.count({ where: { orderGroup: { orderId }, status: { not: "PENDING" } } })).toBe(0);
    const done = await advanceToStage(db, owner, { stageId: target.id, expectedVersion: target.version, confirmMissingMaterial: true });
    expect(done).toMatchObject({ changed: 4 });
    const after = await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } });
    expect(after.map((s) => s.status)).toEqual(["COMPLETED", "COMPLETED", "COMPLETED", "IN_PROGRESS", "PENDING"]);
    expect(after.every((s) => s.status === "PENDING" || s.startedById === owner.id)).toBe(true);
    expect(await db.itemWorkflowEvent.count()).toBe(4);
    expect(await db.auditLog.count({ where: { action: "WORKFLOW_STAGE_CHANGED" } })).toBe(4);
    // No stock moved by advancing (consumption stays a separate record).
    expect(await db.stockMovement.count()).toBe(0);
    // Stale screen refused; going back needs production:correct.
    await expect(advanceToStage(db, owner, { stageId: target.id, expectedVersion: target.version })).rejects.toThrow(/اتغيرت/);
    const staff = await createTestUser(db, "STAFF", undefined, ["orders:view", "production:record", "production:view"]);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_STAFF" } as never }).catch(() => undefined);
    const first = after[0]!;
    await expect(advanceToStage(db, { ...staff, role: "STAFF" } as Actor, { stageId: first.id, expectedVersion: first.version })).rejects.toThrow();
    await advanceToStage(db, owner, { stageId: first.id, expectedVersion: first.version });
    const back = await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } });
    expect(back.map((s) => s.status)).toEqual(["IN_PROGRESS", "PENDING", "PENDING", "PENDING", "PENDING"]);
  });

  it("11 & 14. inventory search shows recorded, reserved and available; department members only see their department", async () => {
    const { productId, supplierId } = await thread();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.EMBROIDERY!, quantity: "10", unitCost: "25", supplierId, payment: "CREDIT" });
    await db.stockBalance.update({ where: { productId_sizeLabel: { productId, sizeLabel: "" } }, data: { reserved: "3" } });
    await createWarehouseProduct(db, owner, { idempotencyKey: randomUUID(), warehouseId: wh.DTF!, name: "رول DTF", classification: "RAW_MATERIAL", unit: "LINEAR_METER", availability: "STOCK", materialKind: "DTF_PAPER", openingQuantity: "25.5", openingUnitCost: "110" });
    const rows = await searchInventory(db, owner, { q: "خيط" });
    expect(rows).toEqual([expect.objectContaining({ name: "خيط كحلي", onHand: "10", reserved: "3", available: "7", unit: "CONE", department: expect.objectContaining({ id: dep.EMBROIDERY }) })]);
    const roll = (await searchInventory(db, owner, { warehouseId: wh.DTF! }))[0]!;
    expect(roll).toMatchObject({ onHand: "25.5", unit: "LINEAR_METER" });
    expect(await db.stockMovement.count({ where: { type: "OPENING", productId: roll.id } })).toBe(1);
    // A DTF member (no inventory permission) sees DTF products only — never embroidery.
    const member = await createTestUser(db, "STAFF", undefined, []);
    await db.departmentMember.create({ data: { userId: member.id, departmentId: dep.PAPER_PRINTING!, canViewWork: true, canViewInventory: true, grantedById: owner.id } });
    const scoped = await searchInventory(db, member as Actor, {});
    expect(scoped.map((r) => r.name)).toEqual(["رول DTF"]);
    const outsider = await createTestUser(db, "STAFF", undefined, []);
    await expect(searchInventory(db, outsider as Actor, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("12. equipment units are tracked one by one and never enter the stock ledger", async () => {
    await createEquipment(db, owner, { name: "طابعة DTF", departmentId: dep.PAPER_PRINTING, quantity: 2, condition: "READY" });
    const units = await listEquipment(db, owner);
    expect(units.map((u) => u.code)).toEqual(["طابعة DTF #1", "طابعة DTF #2"]);
    await setEquipmentCondition(db, owner, { id: units[1]!.id, condition: "NEEDS_REPAIR", notes: "رأس الطباعة" });
    const again = await listEquipment(db, owner);
    expect(again.map((u) => u.condition)).toEqual(["READY", "NEEDS_REPAIR"]);
    expect(await db.stockMovement.count()).toBe(0);
    expect(await db.productPreset.count({ where: { name: { contains: "طابعة" } } })).toBe(0);
  });

  it("13. monthly count: differences never change stock until approved; one adjustment per line; history kept per month", async () => {
    const { productId, supplierId } = await thread();
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.EMBROIDERY!, quantity: "10", unitCost: "25", supplierId, payment: "CREDIT" });
    const month = TODAY.slice(0, 7);
    const { countId } = await openInventoryCount(db, owner, { month, warehouseId: wh.EMBROIDERY });
    expect(await openInventoryCount(db, owner, { month, warehouseId: wh.EMBROIDERY })).toMatchObject({ countId, created: false });
    const count = (await getInventoryCount(db, owner, countId))!;
    const line = count.lines.find((l) => l.product.id === productId)!;
    await expect(checkCountLine(db, owner, { lineId: line.id, countedQuantity: "8" })).rejects.toMatchObject({ fieldErrors: { reason: [expect.any(String)] } });
    await checkCountLine(db, owner, { lineId: line.id, countedQuantity: "8", reason: "هالك" });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId } })).onHand.toString()).toBe("10");
    const adj = await adjustCountLine(db, owner, { lineId: line.id });
    expect(await adjustCountLine(db, owner, { lineId: line.id })).toMatchObject({ movementId: adj.movementId, created: false });
    expect((await db.stockBalance.findFirstOrThrow({ where: { productId } })).onHand.toString()).toBe("8");
    expect(await db.stockMovement.count({ where: { type: "ADJUSTMENT" } })).toBe(1);
    await expect(checkCountLine(db, owner, { lineId: line.id, countedQuantity: "9", reason: "تعديل" })).rejects.toThrow(/اتسوّى/);
    const saved = (await getInventoryCount(db, owner, countId))!.lines.find((l) => l.id === line.id)!;
    expect(saved).toMatchObject({ recorded: "10", counted: "8", difference: "-2", adjusted: true });
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it("10. custom sizes persist, are selectable at once, refuse duplicates and keep stock history when renamed", async () => {
    const r = await createOption(db, owner, { category: "SIZE", labelAr: "5XL" });
    expect(r.created).toBe(true);
    expect((await createOption(db, owner, { category: "SIZE", labelAr: "5xl" })).created).toBe(false);
    expect((await listOptions(db, owner, { categories: ["SIZE"] })).map((o) => o.labelAr)).toContain("5XL");
    const { productId } = await createWarehouseProduct(db, owner, { idempotencyKey: randomUUID(), warehouseId: wh.FINISHED!, name: "تيشيرت قطن", classification: "FINISHED_PRODUCT", unit: "PIECE", availability: "STOCK", sizes: ["M", "5XL"] });
    expect((await db.productPreset.findUniqueOrThrow({ where: { id: productId } })).sizes).toEqual(["M", "5XL"]);
    await expect(updateOption(db, owner, { id: r.option.id, labelAr: "XXXXXL" })).rejects.toMatchObject({ fieldErrors: { labelAr: [expect.any(String)] } });
  });

  it("orders filter «تحت الإنتاج» follows real production records", async () => {
    const { orderId } = await createOrder(db, owner, order([dtf("10", ["LEFT_CHEST"])]));
    await completeGates(db, owner, orderId);
    const producing = () => listOrders(db, owner, { status: "producing" } as never).then((r) => r.items.map((o) => o.id));
    expect(await producing()).toEqual([]);
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: true } });
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "PARTIAL", date: TODAY, lines: [{ orderGroupId: g.id, placementId: g.placements[0]!.id, quantity: 4 }] });
    expect(await producing()).toEqual([orderId]);
    await recordProductionBatch(db, owner, { orderId, idempotencyKey: randomUUID(), mode: "FULL", date: TODAY });
    expect(await producing()).toEqual([]);
  });
});
