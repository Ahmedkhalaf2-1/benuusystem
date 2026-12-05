import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { permissionsFor } from "@/lib/auth/permissions";
import { ROLE_TEMPLATE_CONFIG } from "@/lib/auth/role-templates";
import { todayDateString } from "@/lib/dates";
import type { CreateOrderPayload } from "@/lib/validations/order";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import {
  getDepartmentDashboard,
  getDepartmentOrder,
  listDepartmentOrders,
  recordDepartmentStage,
  setDepartmentMembership,
} from "@/server/services/department-service";
import { createOrder, getOrderDetails, listOrders } from "@/server/services/order-service";
import { getOrderInvoiceData } from "@/server/services/customer-documents-service";
import { applyRoleTemplate, createStaffAccount, getAccount } from "@/server/services/staff-access-service";
import { completeGates, createTestPrisma, createTestUser, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Permissions of multi-department orders (15–18) and role templates. */
const TODAY = todayDateString();
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };

/** Every key and string value in a JSON-able value (for leak scans). */
function flatten(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (v === null || v === undefined || v instanceof Date) return;
    if (Array.isArray(v)) return v.forEach(walk);
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        walk(x);
      }
      return;
    }
    out.push(String(v));
  };
  walk(value);
  return out;
}
// ("value" is not listed: specification lines are {label, value}; item money "value" is checked directly.)
const MONEY_KEYS = ["unitPrice", "lineTotal", "money", "workValue", "collected", "outstanding", "totalPrice", "paid", "allocations", "sharedWork"];

describe.skipIf(!hasTestDatabase)("multi-department permissions (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let dep: Record<string, string>;
  let orderId: string;
  let items: { dtf: string; vinyl: string; emb: string };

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
    dep = Object.fromEntries((await db.department.findMany({ where: { kind: { not: null } }, select: { id: true, kind: true } })).map((d) => [d.kind!, d.id]));
    const o = async (category: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category, code } })).id;
    const created = await createOrder(db, owner, {
      idempotencyKey: randomUUID(),
      customer: { mode: "new", name: "عميل سري", phone: "01099999999" },
      title: "أوردر مختلط",
      productType: "x",
      pricing: "items",
      unit: "PIECE",
      notes: "ملاحظة داخلية للمدير",
      advance: "1000",
      advanceMethod: "CASH",
      advancePaidAt: TODAY,
      groups: [
        { serviceType: "DTF", name: "ضهر DTF", quantity: "100", unitPrice: "50", spec: { pass: await o("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await o("PLACEMENT", "UPPER_BACK") }] },
        { serviceType: "VINYL", name: "رقم فينيل", quantity: "100", unitPrice: "35", spec: { vinylTypes: [await o("VINYL_TYPE", "RUBBER")], vinylColors: [await o("VINYL_COLOR", "WHITE")] } },
        { serviceType: "EMBROIDERY", name: "لوجو", quantity: "100", unitPrice: "20", spec: { threadTypes: [await o("THREAD_TYPE", "POLYESTER")], threadColors: [await o("THREAD_COLOR", "NAVY")] } },
      ] as CreateOrderPayload["groups"],
      receivedDate: TODAY,
      deliveryDate: "2099-12-31",
    });
    orderId = created.orderId;
    const groups = await db.orderGroup.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    items = { dtf: groups[0]!.id, vinyl: groups[1]!.id, emb: groups[2]!.id };
  });

  const member = (userId: string, departmentId: string, extra: Record<string, unknown> = {}) =>
    setDepartmentMembership(db, owner, { userId, departmentId, canViewWork: true, canViewMoney: false, canRecordProduction: true, ...extra });

  // ─── 17. DTF technician ───

  it("a DTF technician sees only DTF work with its specifications — no prices, costs, balances or other work", async () => {
    const tech = await createTestUser(db, "STAFF", undefined, []);
    await applyRoleTemplate(db, owner, { userId: tech.id, template: "TECHNICIAN", expectedVersion: 0 });
    await member(tech.id, dep.PRINTING, { workTypes: ["DTF"] });
    const actor = await db.user.findUniqueOrThrow({ where: { id: tech.id }, select: { id: true, role: true, permissions: true } });

    const view = await getDepartmentOrder(db, actor, dep.PRINTING, orderId);
    expect(view.items.map((i) => i.id)).toEqual([items.dtf]);
    expect(view.items[0]!.specs).toEqual([{ label: "الباس", value: "6 Pass 80%" }]);
    expect(view.items[0]!.placements.map((p) => p.label)).toEqual(["ضهر فوق"]);
    const keys = flatten(view);
    for (const k of MONEY_KEYS) expect(keys).not.toContain(k);
    expect(view.money).toBeUndefined();
    expect(view.items.every((i) => !("value" in i) && !("unitPrice" in i) && !("split" in i))).toBe(true);
    for (const amount of ["50.00", "5000.00", "10500.00", "1000.00"]) expect(keys).not.toContain(amount);
    expect(keys).not.toContain("01099999999");
    expect(keys).not.toContain("ملاحظة داخلية للمدير");
    expect(keys).not.toContain("رقم فينيل");

    const dash = await getDepartmentDashboard(db, actor, dep.PRINTING);
    expect(dash.stats.money).toBeNull();
    expect(dash.stats.items.total).toBe(1);
    expect(dash.recentOrders[0]!.items.map((i) => i.id)).toEqual([items.dtf]);
    expect((await listDepartmentOrders(db, actor, dep.PRINTING)).items[0]!.money).toBeUndefined();

    // Records production on DTF only (after its preparatory stages, per placement).
    await completeGates(db, owner, orderId);
    const upperBack = (await db.orderItemPlacement.findFirstOrThrow({ where: { orderGroupId: items.dtf } })).id;
    await recordDepartmentStage(db, actor, dep.PRINTING, { orderId, orderGroupId: items.dtf, placementId: upperBack, operation: "DTF", quantity: "10", workDate: TODAY, idempotencyKey: randomUUID() });
    await expect(recordDepartmentStage(db, actor, dep.PRINTING, { orderId, orderGroupId: items.vinyl, operation: "VINYL", quantity: "10", workDate: TODAY, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // No company-wide access at all.
    await expect(listOrders(db, actor, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getOrderDetails(db, actor, orderId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getOrderInvoiceData(db, actor, orderId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Money switches can't be combined with a work-type restriction.
    await expect(member(tech.id, dep.PRINTING, { workTypes: ["DTF"], canViewMoney: true })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // Work types must belong to the department.
    await expect(member(tech.id, dep.PRINTING, { workTypes: ["EMBROIDERY"] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  // ─── 15. Unauthorized department access ───

  it("a department the account isn't a member of (or an order without its work) looks like it doesn't exist", async () => {
    const emb = await createTestUser(db, "STAFF", undefined, []);
    await member(emb.id, dep.EMBROIDERY);
    await expect(getDepartmentOrder(db, emb, dep.PRINTING, orderId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(getDepartmentDashboard(db, emb, dep.PRINTING)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const view = await getDepartmentOrder(db, emb, dep.EMBROIDERY, orderId);
    expect(view.items.map((i) => i.id)).toEqual([items.emb]);
    // An order with no work of the restricted type is not found for that technician.
    const vinylOnly = await createTestUser(db, "STAFF", undefined, []);
    await member(vinylOnly.id, dep.PRINTING, { workTypes: ["SILKSCREEN"] });
    await expect(getDepartmentOrder(db, vinylOnly, dep.PRINTING, orderId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await listDepartmentOrders(db, vinylOnly, dep.PRINTING)).total).toBe(0);
  });

  // ─── 16. Financial data never leaves the server without permission ───

  it("order responses exclude money for accounts without price permission (not just hidden in the UI)", async () => {
    const viewer = await createTestUser(db, "STAFF", undefined, ["orders:view"]);
    await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
    const details = (await getOrderDetails(db, viewer, orderId))!;
    expect(details.money).toBeNull();
    expect(details.payments).toBeNull();
    expect(details.revisions).toBeNull();
    const keys = flatten(details);
    for (const k of ["unitPrice", "lineTotal"]) expect(keys).not.toContain(k);
    // Operational specs ARE there.
    expect(details.groups[0]!.service!.lines).toEqual([{ label: "الباس", value: "6 Pass 80%" }]);
    const list = await listOrders(db, viewer, { department: "PRINTING" });
    expect(list.items[0]!.money).toBeNull();
  });

  // ─── 18. Partner financial permissions ───

  it("partners see their department's work; money only with the money switch, and never company money", async () => {
    const { userId } = await createStaffAccount(db, owner, { name: "ورشة تطريز", email: "partner@benuuprint.test", password: "partner-pass-123", ownerPassword: OWNER.password, kind: "PARTNER" });
    const partner = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, role: true, permissions: true } });
    expect(permissionsFor(partner)).toEqual([]);
    await member(partner.id, dep.EMBROIDERY, { canRecordProduction: false });
    let view = await getDepartmentOrder(db, partner, dep.EMBROIDERY, orderId);
    expect(view.money).toBeUndefined();
    expect(flatten(view)).not.toContain("unitPrice");
    await member(partner.id, dep.EMBROIDERY, { canViewMoney: true, canRecordProduction: false });
    view = await getDepartmentOrder(db, partner, dep.EMBROIDERY, orderId);
    // Only the embroidery line's value (100 × 20) — never the 10,500 invoice total or the advance.
    expect(view.money!.value).toBe("2000.00");
    expect(view.items[0]!.unitPrice).toBe("20.00");
    expect(flatten(view)).not.toContain("10500.00");
    expect(view.money!.collected).toBeUndefined();
    await expect(listOrders(db, partner, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(applyRoleTemplate(db, owner, { userId: partner.id, template: "MANAGER", expectedVersion: 0 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  // ─── Role templates ───

  it("role templates set company permissions only — never department access, treasury or owner-only money", async () => {
    const acc = await createTestUser(db, "STAFF", undefined, []);
    await member(acc.id, dep.EMBROIDERY);
    await applyRoleTemplate(db, owner, { userId: acc.id, template: "ACCOUNTANT", expectedVersion: 0 });
    const details = (await getAccount(db, owner, acc.id))!;
    expect(details.roleTemplate).toBe("ACCOUNTANT");
    expect(new Set(details.permissions)).toEqual(new Set(ROLE_TEMPLATE_CONFIG.ACCOUNTANT.permissions));
    const actor = await db.user.findUniqueOrThrow({ where: { id: acc.id }, select: { id: true, role: true, permissions: true } });
    for (const p of ["treasury:manage", "finance:reports", "suppliers:view-balances", "workers:view-pay", "users:manage", "invoices:edit"] as const) expect(permissionsFor(actor)).not.toContain(p);
    // Membership untouched.
    expect(await db.departmentMember.count({ where: { userId: acc.id } })).toBe(1);
    // Stale version refused; audited.
    await expect(applyRoleTemplate(db, owner, { userId: acc.id, template: "SALES", expectedVersion: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.auditLog.count({ where: { action: "USER_PERMISSIONS_CHANGED", entityId: acc.id } })).toBe(1);
    // Staff can't apply templates.
    const staff = await createTestUser(db, "STAFF");
    await expect(applyRoleTemplate(db, staff, { userId: acc.id, template: "SALES", expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
