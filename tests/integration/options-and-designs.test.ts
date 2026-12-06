import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { todayDateString } from "@/lib/dates";
import type { CreateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { setDepartmentMembership } from "@/server/services/department-service";
import { canAccessDesign, listDesigns, readDesignFile, updateDesign, uploadDesign } from "@/server/services/design-service";
import { createOption, listOptions, optionUsage, updateOption } from "@/server/services/option-service";
import { createOrder, getOrderDetails, updateOrder } from "@/server/services/order-service";
import { attachStagePhoto } from "@/server/services/workflow-service";
import { createTestPrisma, createTestUser, hasTestDatabase, LEGACY_STAFF_PERMISSIONS, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Configurable options (5, 6, 7) and the design archive (11). */
const TODAY = todayDateString();
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };

/** A real (tiny) PNG: signature + IHDR, then arbitrary bytes to vary the hash. */
function png(seed: string): Uint8Array {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
  return new Uint8Array([...head, ...Buffer.from(seed)]);
}

describe.skipIf(!hasTestDatabase)("configurable options & design archive (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let uploadDir: string;
  const previousUploadDir = process.env.UPLOAD_DIR;

  beforeAll(async () => {
    migrateTestDatabase();
    db = createTestPrisma();
    uploadDir = mkdtempSync(path.join(tmpdir(), "benuuprint-uploads-"));
    process.env.UPLOAD_DIR = uploadDir;
  });
  afterAll(async () => {
    await db?.$disconnect();
    process.env.UPLOAD_DIR = previousUploadDir;
    rmSync(uploadDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await resetDatabase(db);
    await createFirstOwnerAdmin(db, OWNER);
    owner = await db.user.findFirstOrThrow({ where: { role: "OWNER_ADMIN" }, select: { id: true, role: true, permissions: true } });
  });

  const optionId = async (category: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category, code } })).id;

  async function dtfOrder(actor: Actor, extra: Record<string, unknown> = {}, orderExtra: Partial<CreateOrderPayload> = {}) {
    return createOrder(db, actor, {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "عميل", phone: "" },
      title: "DTF",
      productType: "x",
      pricing: "items",
      unit: "PIECE",
      groups: [{ serviceType: "DTF", quantity: "10", unitPrice: "50", spec: { pass: await optionId("DTF_PASS", "PASS_4") }, ...extra }] as CreateOrderPayload["groups"],
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
      ...orderExtra,
    });
  }

  // ─── 5. Create & reuse ───

  it("«+» adds a new option that is saved, audited and offered (and usable) in later orders", async () => {
    const sales = await createTestUser(db, "STAFF", undefined, [...LEGACY_STAFF_PERMISSIONS, "options:add"]);
    const { option, created } = await createOption(db, sales, { category: "THREAD_COLOR", labelAr: "تركواز", labelEn: "Turquoise" });
    expect(created).toBe(true);
    expect(await db.auditLog.count({ where: { action: "OPTION_CREATED", entityId: option.id, userId: sales.id } })).toBe(1);
    expect((await listOptions(db, sales)).some((o) => o.id === option.id)).toBe(true);
    const { orderId } = await createOrder(db, sales, {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "عميل", phone: "" },
      title: "تطريز",
      productType: "x",
      pricing: "items",
      unit: "PIECE",
      groups: [{ serviceType: "EMBROIDERY", quantity: "5", unitPrice: "30", spec: { threadTypes: [await optionId("THREAD_TYPE", "COTTON")], threadColors: [option.id] } }] as CreateOrderPayload["groups"],
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
    });
    expect((await getOrderDetails(db, owner, orderId))!.groups[0]!.service!.lines[0]).toEqual({ label: "ألوان الخيط", value: "تركواز" });
    expect((await optionUsage(db, owner)).get(option.id)).toBe(1);
    // Without the permission: refused. DTF pass has its own «+ Add New Pass» (§3.4).
    const plain = await createTestUser(db, "STAFF", undefined, LEGACY_STAFF_PERMISSIONS);
    await expect(createOption(db, plain, { category: "THREAD_COLOR", labelAr: "بني" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await createOption(db, sales, { category: "DTF_PASS", labelAr: "8 Pass" })).created).toBe(true);
    await expect(updateOption(db, sales, { id: option.id, labelAr: "تركوازي" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  // ─── 6. Duplicates ───

  it("prevents duplicates (normalized Arabic/English, spacing, case) — also under concurrency", async () => {
    // «أبيض» exists; «ابيض» / « أبيض » are the same option.
    const again = await createOption(db, owner, { category: "THREAD_COLOR", labelAr: "  ابيض " });
    expect(again.created).toBe(false);
    expect(again.option.code).toBe("WHITE");
    await expect(createOption(db, owner, { category: "VINYL_TYPE", labelAr: "بف" }, "settings")).rejects.toMatchObject({ fieldErrors: { labelAr: [expect.stringContaining("موجود")] } });
    // Same label in another category is fine.
    expect((await createOption(db, owner, { category: "FABRIC_COLOR", labelAr: "دهبي" })).created).toBe(true);
    // Concurrent «+» of the same new label: exactly one row.
    const results = await Promise.all(Array.from({ length: 5 }, () => createOption(db, owner, { category: "THREAD_COLOR", labelAr: "Neon Green" })));
    expect(new Set(results.map((r) => r.option.id)).size).toBe(1);
    expect(await db.optionValue.count({ where: { category: "THREAD_COLOR", normalizedLabel: "neon green" } })).toBe(1);
    // Renaming into an existing label is refused.
    const { option } = await createOption(db, owner, { category: "THREAD_COLOR", labelAr: "زيتي" });
    await expect(updateOption(db, owner, { id: option.id, labelAr: "أسود" })).rejects.toMatchObject({ fieldErrors: { labelAr: [expect.any(String)] } });
    // Parent must belong to the declared parent category.
    await expect(createOption(db, owner, { category: "VINYL_COLOR", labelAr: "ذهبي لامع", parentId: await optionId("THREAD_TYPE", "COTTON") }, "settings")).rejects.toMatchObject({ fieldErrors: { parentId: [expect.any(String)] } });
  });

  it("deactivated options leave the forms but stay in settings; reactivation brings them back", async () => {
    const id = await optionId("FIT", "SLIM");
    await updateOption(db, owner, { id, isActive: false });
    expect((await listOptions(db, owner)).some((o) => o.id === id)).toBe(false);
    expect((await listOptions(db, owner, { includeInactive: true })).find((o) => o.id === id)?.isActive).toBe(false);
    await updateOption(db, owner, { id, isActive: true });
    expect((await listOptions(db, owner)).some((o) => o.id === id)).toBe(true);
    expect(await db.auditLog.count({ where: { action: "OPTION_UPDATED", entityId: id } })).toBe(2);
  });

  // ─── 11. Design archive ───

  it("validates uploads by content, de-duplicates, links designs to customers / orders / items and reuses them", async () => {
    await expect(uploadDesign(db, owner, { bytes: new TextEncoder().encode("<svg onload=alert(1)></svg>"), name: "x.png" }, {})).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(uploadDesign(db, owner, { bytes: new Uint8Array(8 * 1024 * 1024 + 1), name: "big.png" }, {})).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const pdf = await uploadDesign(db, owner, { bytes: new TextEncoder().encode("%PDF-1.4 test"), name: "brief.pdf" }, { kind: "ATTACHMENT" });
    expect(pdf.design.mimeType).toBe("application/pdf");

    const first = await uploadDesign(db, owner, { bytes: png("logo"), name: "GHE logo.png" }, { title: "لوجو GHE" });
    const dup = await uploadDesign(db, owner, { bytes: png("logo"), name: "copy.png" }, {});
    expect(dup.created).toBe(false);
    expect(dup.design.id).toBe(first.design.id);

    const a = await dtfOrder(owner, { designAssetIds: [first.design.id] }, { attachmentIds: [pdf.design.id] });
    const orderA = (await getOrderDetails(db, owner, a.orderId))!;
    expect(orderA.groups[0]!.service!.designs.map((d) => d.id)).toEqual([first.design.id]);
    expect(orderA.attachments.map((d) => d.id)).toEqual([pdf.design.id]);
    // Uploaded without a customer → now the order's customer's design.
    const asset = await db.designAsset.findUniqueOrThrow({ where: { id: first.design.id } });
    expect(asset.customerId).toBe(orderA.customerId);
    // Reused in a second order (from the archive search).
    const found = await listDesigns(db, owner, { q: "GHE" });
    expect(found.items.map((d) => d.id)).toContain(first.design.id);
    const b = await dtfOrder(owner, { designAssetIds: [first.design.id] });
    expect(await db.orderDesignLink.count({ where: { designAssetId: first.design.id } })).toBe(2);
    expect((await listDesigns(db, owner, { customerId: orderA.customerId })).items.map((d) => d.id)).toContain(first.design.id);
    expect(b.created).toBe(true);
    // The stored bytes come back unchanged.
    expect(Buffer.compare((await readDesignFile(db, owner, first.design.id)).bytes, Buffer.from(png("logo")))).toBe(0);
  });

  it("archiving hides a design from new orders but never breaks the orders that used it", async () => {
    const { design } = await uploadDesign(db, owner, { bytes: png("archived"), name: "old.png" }, {});
    const { orderId } = await dtfOrder(owner, { designAssetIds: [design.id] });
    const plain = await createTestUser(db, "STAFF", undefined, LEGACY_STAFF_PERMISSIONS);
    await expect(updateDesign(db, plain, { id: design.id, archived: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await updateDesign(db, owner, { id: design.id, archived: true });
    expect((await listDesigns(db, owner, {})).items.map((d) => d.id)).not.toContain(design.id);
    await expect(dtfOrder(owner, { designAssetIds: [design.id] })).rejects.toMatchObject({ fieldErrors: { "groups.0.designAssetIds": [expect.any(String)] } });
    // The old order still shows (and can be edited keeping) the archived design.
    const o = (await getOrderDetails(db, owner, orderId))!;
    expect(o.groups[0]!.service!.designs.map((d) => d.id)).toEqual([design.id]);
    await updateOrder(db, owner, {
      orderId,
      customer: { mode: "existing", id: o.customerId },
      title: "DTF معدّل",
      productType: o.productType,
      pricing: "items",
      unit: "PIECE",
      status: "NEW",
      receivedDate: o.receivedDate,
      deliveryDate: o.deliveryDate,
      groups: [{ id: o.groups[0]!.id, serviceType: "DTF", quantity: "10", unitPrice: "50", spec: { pass: await optionId("DTF_PASS", "PASS_4") }, designAssetIds: [design.id] }] as CreateOrderPayload["groups"],
    });
    expect(await db.designAsset.count({ where: { id: design.id } })).toBe(1);
    expect(await canAccessDesign(db, owner, design.id)).toBe(true);
  });

  it("serves files only to accounts that may see them (order visibility, department + work type)", async () => {
    const { design } = await uploadDesign(db, owner, { bytes: png("private"), name: "p.png" }, {});
    const { orderId } = await dtfOrder(owner, { designAssetIds: [design.id] });
    const viewer = await createTestUser(db, "STAFF", undefined, ["orders:view"]);
    // Private order: the viewer can't see it, so can't open its design.
    expect(await canAccessDesign(db, viewer, design.id)).toBe(false);
    await expect(readDesignFile(db, viewer, design.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    expect(await canAccessDesign(db, viewer, design.id)).toBe(true);

    const printing = (await db.department.findFirstOrThrow({ where: { kind: "PRINTING" } })).id;
    const dtfTech = await createTestUser(db, "STAFF", undefined, []);
    const vinylTech = await createTestUser(db, "STAFF", undefined, []);
    await setDepartmentMembership(db, owner, { userId: dtfTech.id, departmentId: printing, canViewWork: true, canViewMoney: false, canRecordProduction: true, workTypes: ["DTF"] });
    await setDepartmentMembership(db, owner, { userId: vinylTech.id, departmentId: printing, canViewWork: true, canViewMoney: false, canRecordProduction: true, workTypes: ["VINYL"] });
    expect(await canAccessDesign(db, dtfTech, design.id)).toBe(true);
    expect(await canAccessDesign(db, vinylTech, design.id)).toBe(false);
    // Technicians can't browse or upload to the archive.
    await expect(listDesigns(db, dtfTech, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(uploadDesign(db, dtfTech, { bytes: png("t"), name: "t.png" }, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Unknown / malformed ids look the same as hidden ones.
    expect(await canAccessDesign(db, owner, randomUUID())).toBe(false);
    expect(await canAccessDesign(db, owner, "../../etc/passwd")).toBe(false);
  });

  it("stage photos: the DTF technician attaches a photo to a DTF stage; it is linked to the item and stays inside the work type", async () => {
    const { orderId } = await dtfOrder(owner);
    const stage = await db.itemWorkflowStage.findFirstOrThrow({ where: { orderGroup: { orderId } }, orderBy: { position: "asc" } });
    const printing = (await db.department.findFirstOrThrow({ where: { kind: "PRINTING" } })).id;
    const dtfTech = await createTestUser(db, "STAFF", undefined, []);
    const vinylTech = await createTestUser(db, "STAFF", undefined, []);
    await setDepartmentMembership(db, owner, { userId: dtfTech.id, departmentId: printing, canViewWork: true, canViewMoney: false, canRecordProduction: true, workTypes: ["DTF"] });
    await setDepartmentMembership(db, owner, { userId: vinylTech.id, departmentId: printing, canViewWork: true, canViewMoney: false, canRecordProduction: true, workTypes: ["VINYL"] });

    const { id } = await attachStagePhoto(db, dtfTech, stage.id, { bytes: png("stage"), name: "cut.png" }, { departmentId: printing });
    const after = await db.itemWorkflowStage.findUniqueOrThrow({ where: { id: stage.id } });
    expect(after.attachmentIds).toEqual([id]);
    expect(after.version).toBe(stage.version + 1);
    expect(await db.orderDesignLink.count({ where: { designAssetId: id, orderGroupId: stage.orderGroupId } })).toBe(1);
    expect(await canAccessDesign(db, dtfTech, id)).toBe(true);
    expect(await canAccessDesign(db, vinylTech, id)).toBe(false);
    expect(await db.auditLog.count({ where: { entityId: id } })).toBe(1);

    // Other work types, no access, bad files: refused, nothing stored.
    await expect(attachStagePhoto(db, vinylTech, stage.id, { bytes: png("x"), name: "x.png" }, { departmentId: printing })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(attachStagePhoto(db, await createTestUser(db, "STAFF", undefined, []), stage.id, { bytes: png("y"), name: "y.png" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(attachStagePhoto(db, owner, stage.id, { bytes: new TextEncoder().encode("<svg/>"), name: "a.svg" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(attachStagePhoto(db, owner, randomUUID(), { bytes: png("z"), name: "z.png" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await db.itemWorkflowStage.findUniqueOrThrow({ where: { id: stage.id } })).attachmentIds).toHaveLength(1);
  });

  it("spec option additions migration: adds Silk / Blue / Green / Boxy once, never duplicating an owner's own choice", async () => {
    // The owner already added «Blue» (English label) before the migration.
    await createOption(db, owner, { category: "VINYL_COLOR", labelAr: "Blue" });
    const migration = readFileSync(path.join(process.cwd(), "prisma/migrations/20261230090000_spec_option_additions/migration.sql"), "utf8");
    await db.$executeRawUnsafe(migration);
    await db.$executeRawUnsafe(migration); // re-running adds nothing
    const codes = async (category: string) => (await db.optionValue.findMany({ where: { category }, select: { code: true, labelEn: true } })).map((o) => o.code);
    expect(await codes("THREAD_TYPE")).toContain("SILK");
    expect(await codes("VINYL_COLOR")).toContain("GREEN");
    expect(await codes("VINYL_COLOR")).not.toContain("BLUE");
    expect(await codes("FIT")).toContain("BOXY");
    expect(await db.optionValue.count({ where: { category: "VINYL_COLOR", normalizedLabel: { in: ["blue", "ازرق"] } } })).toBe(1);
    expect(await db.optionValue.count({ where: { code: { in: ["SILK", "GREEN", "BOXY"] } } })).toBe(3);
  });
});
