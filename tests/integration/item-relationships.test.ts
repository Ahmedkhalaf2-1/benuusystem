import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { itemRef, newItemDraft, removeItem, groupPayload } from "@/components/orders/invoice/draft";
import type { UpdateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { createOrder, getOrderDetails, updateOrder } from "@/server/services/order-service";
import { completeGates, createTestPrisma, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/**
 * Stable manufacturing → decoration relationships: references are item ids
 * (saved) or client keys (unsaved) — never positions — so deleting, adding or
 * reordering items can't silently relink a decoration item.
 */
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
const TODAY = new Date().toISOString().slice(0, 10);

describe("invoice item references in the form (no database)", () => {
  it("removing a manufacturing item flags the decoration items linked to it instead of relinking them", () => {
    const a = newItemDraft({ serviceType: "GARMENT" });
    const b = newItemDraft({ serviceType: "GARMENT" });
    const emb = newItemDraft({ serviceType: "EMBROIDERY", appliesTo: itemRef(b) });
    const dtf = newItemDraft({ serviceType: "DTF", appliesTo: itemRef(a) });
    const after = removeItem([a, b, emb, dtf], 0);
    expect(after.map((x) => x.key)).toEqual([b.key, emb.key, dtf.key]);
    // Embroidery still points at B (its position changed from 2 to 1 — irrelevant).
    expect(after[1]).toMatchObject({ appliesTo: itemRef(b) });
    expect(after[1]!.appliesToMissing).toBeUndefined();
    // DTF pointed at the removed A: flagged, still pointing at A's ref (never at B).
    expect(after[2]).toMatchObject({ appliesTo: itemRef(a), appliesToMissing: true });
    // The payload carries the stable ref, so the server refuses it too.
    expect(groupPayload(after[2]!).appliesTo).toBe(itemRef(a));
    expect(groupPayload(a).clientKey).toBe(a.key);
    expect(groupPayload({ ...a, id: randomUUID() }).clientKey).toBeUndefined();
  });
});

describe.skipIf(!hasTestDatabase)("manufacturing ↔ decoration references (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let opt: (c: string, code: string) => string;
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
  });

  const garment = (key: string, name: string) => ({ clientKey: key, name, serviceType: "GARMENT", quantity: "50", unitPrice: "300", spec: { productType: opt("PRODUCT_TYPE", "TSHIRT"), fit: opt("FIT", "REGULAR"), fabricType: opt("FABRIC_TYPE", "COTTON"), fabricColor: opt("FABRIC_COLOR", "WHITE") } });
  const embroidery = (appliesTo: string | undefined, extra: Record<string, unknown> = {}) => ({ clientKey: `e-${randomUUID().slice(0, 6)}`, serviceType: "EMBROIDERY", quantity: "50", unitPrice: "20", spec: { threadTypes: [opt("THREAD_TYPE", "POLYESTER")], threadColors: [opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: opt("PLACEMENT", "LEFT_CHEST") }], appliesTo, ...extra });
  const create = (groups: Record<string, unknown>[]) =>
    createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "" }, title: "x", productType: "x", pricing: "items", unit: "PIECE", groups: groups as never, receivedDate: TODAY, deliveryDate: "2099-12-31" });
  const sourceOf = async (orderId: string) => {
    const deps = await db.itemDependency.findMany({ where: { orderId }, include: { source: { select: { name: true } }, dependent: { select: { position: true } } } });
    return Object.fromEntries(deps.map((d) => [d.dependent.position, d.source.name]));
  };
  function edit(o: NonNullable<Awaited<ReturnType<typeof getOrderDetails>>>, groups: Record<string, unknown>[]): UpdateOrderPayload {
    return { orderId: o.id, customer: { mode: "existing", id: o.customerId }, title: o.title, productType: o.productType, pricing: "items", unit: "PIECE", status: o.status as "NEW", receivedDate: o.receivedDate, deliveryDate: o.deliveryDate, expectedUpdatedAt: o.updatedAt, groups: groups as never };
  }
  const saved = (o: NonNullable<Awaited<ReturnType<typeof getOrderDetails>>>, i: number) => {
    const g = o.groups[i]!;
    const spec: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(g.service!.specs.fields)) spec[k] = v.type === "option" ? v.value.id : v.type === "options" ? v.values.map((x) => x.id) : String(v.value);
    return { id: g.id, name: g.name, serviceType: g.service!.type, quantity: String(g.quantity), unitPrice: g.unitPrice!, spec, placements: g.service!.placements.map((p) => ({ optionId: p.optionId })), appliesTo: g.service!.appliesTo ?? undefined };
  };

  it("links by client key with several manufacturing items, in any order", async () => {
    // The decoration item is listed BEFORE its manufacturing item, and between two of them.
    const { orderId } = await create([embroidery("polo"), garment("tee", "تيشيرت"), embroidery("tee"), garment("polo", "بولو")]);
    expect(await sourceOf(orderId)).toEqual({ 1: "بولو", 3: "تيشيرت" });
  });

  it("refuses unknown, removed, self and non-manufacturing references — never relinks", async () => {
    await expect(create([garment("tee", "تيشيرت"), embroidery("gone")])).rejects.toMatchObject({ fieldErrors: { "groups.1.appliesTo": [expect.any(String)] } });
    await expect(create([garment("tee", "تيشيرت"), embroidery("emb-self", { clientKey: "emb-self" })])).rejects.toMatchObject({ fieldErrors: { "groups.1.appliesTo": [expect.any(String)] } });
    await expect(create([garment("tee", "تيشيرت"), embroidery(undefined, { clientKey: "other" }), embroidery("other")])).rejects.toMatchObject({ fieldErrors: { "groups.2.appliesTo": [expect.any(String)] } });
    // A random id of another order's item is not "in this order".
    const other = await create([garment("x", "خارجي")]);
    const foreign = (await db.orderGroup.findFirstOrThrow({ where: { orderId: other.orderId } })).id;
    await expect(create([garment("tee", "تيشيرت"), embroidery(foreign)])).rejects.toMatchObject({ fieldErrors: { "groups.1.appliesTo": [expect.any(String)] } });
    expect(await db.order.count()).toBe(1);
  });

  it("invoice edit: references by id survive deleting and reordering items; a removed target is refused", async () => {
    const { orderId } = await create([garment("tee", "تيشيرت"), garment("polo", "بولو"), embroidery("polo")]);
    let o = (await getOrderDetails(db, owner, orderId))!;
    const [tee, polo, emb] = [saved(o, 0), saved(o, 1), saved(o, 2)];
    expect(emb.appliesTo).toBe(polo.id);
    // Delete the FIRST item and move the embroidery to the top: still on «بولو».
    await updateOrder(db, owner, edit(o, [emb, polo]));
    expect(await sourceOf(orderId)).toEqual({ 1: "بولو" });
    // Add a new manufacturing item (unsaved, by key) and move the embroidery to it.
    o = (await getOrderDetails(db, owner, orderId))!;
    await updateOrder(db, owner, edit(o, [saved(o, 1), garment("hoodie", "هودي"), { ...saved(o, 0), appliesTo: "hoodie" }]));
    expect(await sourceOf(orderId)).toEqual({ 3: "هودي" });
    // Removing the linked manufacturing item while the decoration still points to it: refused.
    o = (await getOrderDetails(db, owner, orderId))!;
    const decoration = saved(o, 2);
    await expect(updateOrder(db, owner, edit(o, [saved(o, 0), decoration]))).rejects.toMatchObject({ fieldErrors: { "groups.1.appliesTo": [expect.any(String)] } });
    expect(await sourceOf(orderId)).toEqual({ 3: "هودي" });
    expect(tee.id).toBeTruthy();
  });

  it("a link with recorded work (handover / production) can't be moved", async () => {
    const { orderId } = await create([garment("tee", "تيشيرت"), garment("polo", "بولو"), embroidery("tee")]);
    await completeGates(db, owner, orderId);
    const { recordStageProgress } = await import("@/server/services/production-service");
    const { recordHandover } = await import("@/server/services/production-flow-service");
    const tee = await db.orderGroup.findFirstOrThrow({ where: { orderId, position: 1 } });
    const emb = await db.orderGroup.findFirstOrThrow({ where: { orderId, position: 3 } });
    await recordStageProgress(db, owner, { orderId, orderGroupId: tee.id, operation: "MANUFACTURING", quantity: "10", workDate: TODAY, idempotencyKey: randomUUID() });
    await recordHandover(db, owner, { idempotencyKey: randomUUID(), dependentGroupId: emb.id, quantity: "10" });
    const o = (await getOrderDetails(db, owner, orderId))!;
    await expect(updateOrder(db, owner, edit(o, [saved(o, 0), saved(o, 1), { ...saved(o, 2), appliesTo: saved(o, 1).id }]))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await sourceOf(orderId)).toEqual({ 3: "تيشيرت" });
  });
});
