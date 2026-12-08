import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { hashPassword } from "@/lib/auth/password";
import { todayDateString } from "@/lib/dates";
import { changeMyPassword, setJobTitle, setMyAvatar, updateMyName } from "@/server/services/account-service";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { addPayrollAdjustment, approvePayroll, cairoInstant, checkIn, checkOut, correctAttendance, getPayroll, markAbsent, monthlyAttendance, setPayrollSettings } from "@/server/services/attendance-service";
import { login } from "@/server/services/auth-service";
import { loadBranding, updateBranding } from "@/server/services/branding-service";
import { getDepartmentOrder, setDepartmentMembership } from "@/server/services/department-service";
import { canSeeAttachment, readFinancialAttachment, uploadFinancialAttachment } from "@/server/services/financial-attachment-service";
import { createWarehouseProduct, registerPurchase, searchInventory } from "@/server/services/operations-inventory-service";
import { createOrder } from "@/server/services/order-service";
import { recordPayment } from "@/server/services/payment-service";
import { paySupplier, supplierTotals } from "@/server/services/supplier-account-service";
import { createStaffAccount, setStaffActive, updateStaffPermissions } from "@/server/services/staff-access-service";
import { resetSystemData, RESET_PHRASE } from "@/server/services/system-reset-service";
import { balanceAt, createAccount, loadAccounts, loadEntries } from "@/server/services/treasury-service";
import { payWorker } from "@/server/services/worker-payment-service";
import { createWorker, createWorkerAccount } from "@/server/services/worker-service";
import { createTestPrisma, hasTestDatabase, migrateTestDatabase, resetDatabase } from "../support/test-db";

/** Phase 3 — people, permissions, account, branding and the data reset (disposable test database only). */
const TODAY = todayDateString();
const MONTH = TODAY.slice(0, 7);
const OWNER = { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" };
// 1×1 PNG
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const ctx = { ipAddress: "127.0.0.1" };

describe.skipIf(!hasTestDatabase)("people & system phase 3 (PostgreSQL)", () => {
  let db: PrismaClient;
  let owner: Actor;
  let dep: Record<string, string>;

  beforeAll(async () => {
    process.env.UPLOAD_DIR = mkdtempSync(path.join(tmpdir(), "bp-phase3-"));
    migrateTestDatabase();
    db = createTestPrisma();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase(db);
    await db.systemSetting.deleteMany();
    await createFirstOwnerAdmin(db, OWNER);
    owner = await db.user.findFirstOrThrow({ where: { role: "OWNER_ADMIN" }, select: { id: true, role: true, permissions: true } });
    dep = Object.fromEntries((await db.department.findMany({ select: { id: true, kind: true } })).filter((d) => d.kind).map((d) => [d.kind!, d.id]));
  });

  const worker = async (extra: Record<string, unknown> = {}) => (await createWorker(db, owner, { name: "محمد", job: "OTHER", dailyWage: "300", hourlyRate: "40", shiftStart: "09:00", shiftEnd: "17:00", departmentId: dep.EMBROIDERY, ...extra } as never)).id;
  const actorOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id }, select: { id: true, role: true, permissions: true } })) as Actor;

  it("15. a worker gets a real login (mixed-case email works, disabled accounts can't sign in)", async () => {
    const id = await worker();
    const { userId } = await createWorkerAccount(db, owner, { workerId: id, email: "Mohamed.Worker@Test.COM ", password: "worker-pass-1", ownerPassword: OWNER.password });
    expect((await db.worker.findUniqueOrThrow({ where: { id } })).userId).toBe(userId);
    const ok = await login(db, { email: "mohamed.worker@test.com", password: "worker-pass-1" }, ctx);
    expect(ok.ok).toBe(true);
    expect((await login(db, { email: "mohamed.worker@test.com", password: "wrong-pass" }, ctx)).ok).toBe(false);
    const u = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(u.passwordHash).not.toContain("worker-pass-1");
    await setStaffActive(db, owner, { userId, active: false, expectedVersion: u.permissionsVersion });
    expect(await login(db, { email: "mohamed.worker@test.com", password: "worker-pass-1" }, ctx)).toMatchObject({ ok: false, reason: "INACTIVE" });
  });

  it("16–18. attendance (late, absence, hours), configurable overtime, payroll with advances / deductions and treasury payments", async () => {
    const id = await worker();
    const cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "5000", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
    const { userId } = await createWorkerAccount(db, owner, { workerId: id, email: "w@test.com", password: "worker-pass-1", ownerPassword: OWNER.password });
    const me = await actorOf(userId);
    // The worker checks in for themself (no permission needed); late 20 minutes.
    const r = await checkIn(db, me, { now: cairoInstant(TODAY, "09:20") });
    expect(r.lateMinutes).toBe(20);
    await expect(checkIn(db, me, { now: cairoInstant(TODAY, "09:30") })).rejects.toThrow(/متسجل/);
    // Someone else can't record it for another worker without «تسجيل يومية».
    const other = await worker({ name: "علي" });
    await expect(checkIn(db, me, { workerId: other, now: cairoInstant(TODAY, "09:00") })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const out = await checkOut(db, me, { now: cairoInstant(TODAY, "18:20") });
    expect(out).toMatchObject({ workedMinutes: 540, wage: "320.00" }); // 8 paid hours × 40; overtime unpaid by default
    await expect(checkOut(db, me, { now: cairoInstant(TODAY, "19:00") })).rejects.toThrow(/مفيش حضور مفتوح/);
    // Overtime paid ×1.5 → a correction recomputes the day: 320 + 60 min × 40 × 1.5 = 380.
    await setPayrollSettings(db, owner, { overtimePaid: true, overtimeMultiplier: "1.5" });
    const rec = await db.attendanceRecord.findFirstOrThrow({ where: { workerId: id } });
    await correctAttendance(db, owner, { id: rec.id, expectedVersion: rec.version, checkIn: "09:20", checkOut: "18:20", reason: "مراجعة الوقت الإضافي" });
    expect((await db.workerWorkday.findFirstOrThrow({ where: { workerId: id } })).wage.toString()).toBe("380");
    expect(await db.auditLog.count({ where: { action: "ATTENDANCE_CORRECTED" } })).toBe(1);
    await expect(correctAttendance(db, me, { id: rec.id, expectedVersion: rec.version + 1, checkIn: "09:00", reason: "x x x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await markAbsent(db, owner, { workerId: other });
    const report = await monthlyAttendance(db, owner, MONTH);
    expect(report.find((x) => x.workerId === id)).toMatchObject({ present: 1, lateMinutes: 20, workedMinutes: 540 });
    expect(report.find((x) => x.workerId === other)).toMatchObject({ absent: 1, present: 0 });
    // Payroll: 380 − 20 deduction − 100 advance = 260; approve; pay 260 → nothing left; treasury out exactly 360.
    await addPayrollAdjustment(db, owner, { idempotencyKey: randomUUID(), workerId: id, month: MONTH, amount: "20", kind: "DEDUCTION", reason: "تأخير متكرر" });
    await payWorker(db, owner, { workerId: id, idempotencyKey: randomUUID(), type: "ADVANCE", amount: "100", paidAt: TODAY, method: "CASH", accountId: cash });
    let row = (await getPayroll(db, owner, MONTH, id))[0]!;
    expect(row).toMatchObject({ earned: "380.00", adjustments: "-20.00", advances: "100.00", calculatedNet: "260.00", approvedNet: null });
    await approvePayroll(db, owner, { workerId: id, month: MONTH });
    await payWorker(db, owner, { workerId: id, idempotencyKey: randomUUID(), type: "WAGE", amount: "260", paidAt: TODAY, method: "CASH", accountId: cash });
    row = (await getPayroll(db, owner, MONTH, id))[0]!;
    expect(row).toMatchObject({ approvedNet: "260.00", paidWages: "260.00", remaining: "0.00" });
    const accounts = await loadAccounts(db);
    expect(balanceAt(accounts[0]!, await loadEntries(db, accounts, TODAY), TODAY)!.toString()).toBe(String((5000n - 360n) * 100n));
    await expect(getPayroll(db, me, MONTH)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("21–22. password change, profile name / picture, job title (never a permission)", async () => {
    const staffId = (await createStaffAccount(db, owner, { name: "أحمد", email: "a@test.com", password: "staff-pass-1", ownerPassword: OWNER.password })).userId;
    const s1 = await login(db, { email: "a@test.com", password: "staff-pass-1" }, ctx);
    const s2 = await login(db, { email: "a@test.com", password: "staff-pass-1" }, ctx);
    const staff = await actorOf(staffId);
    const current = await db.session.findFirstOrThrow({ where: { userId: staffId }, orderBy: { createdAt: "desc" } });
    await expect(changeMyPassword(db, staff, { current: "wrong", next: "new-pass-123", confirm: "new-pass-123" }, current.id)).rejects.toMatchObject({ fieldErrors: { current: [expect.any(String)] } });
    await expect(changeMyPassword(db, staff, { current: "staff-pass-1", next: "new-pass-123", confirm: "other-123" }, current.id)).rejects.toMatchObject({ fieldErrors: { confirm: [expect.any(String)] } });
    expect(await changeMyPassword(db, staff, { current: "staff-pass-1", next: "new-pass-123", confirm: "new-pass-123" }, current.id)).toEqual({ otherSessionsRevoked: 1 });
    expect((await db.session.findMany({ where: { userId: staffId } })).map((x) => x.id)).toEqual([current.id]);
    expect((await login(db, { email: "a@test.com", password: "new-pass-123" }, ctx)).ok).toBe(true);
    expect((await login(db, { email: "a@test.com", password: "staff-pass-1" }, ctx)).ok).toBe(false);
    expect(s1.ok && s2.ok).toBe(true);
    await updateMyName(db, staff, "أحمد محمد");
    await setMyAvatar(db, staff, { bytes: PNG });
    await expect(setMyAvatar(db, staff, { bytes: new TextEncoder().encode("not an image") })).rejects.toMatchObject({ fieldErrors: { avatar: [expect.any(String)] } });
    await setJobTitle(db, owner, { userId: staffId, jobTitle: "مدير الإنتاج" });
    const after = await db.user.findUniqueOrThrow({ where: { id: staffId } });
    expect(after).toMatchObject({ name: "أحمد محمد", jobTitle: "مدير الإنتاج", permissions: [] });
    await expect(setJobTitle(db, staff, { userId: owner.id, jobTitle: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("19–20. delegated managers stay inside their own scope; department switches are independent and enforced", async () => {
    const mgrId = (await createStaffAccount(db, owner, { name: "مدير", email: "m@test.com", password: "manager-pass-1", ownerPassword: OWNER.password })).userId;
    await updateStaffPermissions(db, owner, { userId: mgrId, permissions: ["users:delegate", "orders:view", "production:view", "production:record"], expectedVersion: 0 });
    const mgr = await actorOf(mgrId);
    const emp = (await createStaffAccount(db, mgr, { name: "موظف", email: "e@test.com", password: "employee-pass-1", ownerPassword: "manager-pass-1" })).userId;
    await updateStaffPermissions(db, mgr, { userId: emp, permissions: ["orders:view", "production:view"], expectedVersion: 0 });
    await expect(updateStaffPermissions(db, mgr, { userId: emp, permissions: ["orders:view", "production:view", "orders:view-prices"], expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(updateStaffPermissions(db, mgr, { userId: emp, permissions: ["users:delegate"], expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createStaffAccount(db, mgr, { name: "شريك", email: "p@test.com", password: "partner-pass-1", ownerPassword: "manager-pass-1", kind: "PARTNER" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(updateStaffPermissions(db, mgr, { userId: owner.id, permissions: [], expectedVersion: 0 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(updateStaffPermissions(db, mgr, { userId: mgrId, permissions: ["orders:view"], expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A plain employee can't manage accounts at all.
    await expect(createStaffAccount(db, await actorOf(emp), { name: "x", email: "x@test.com", password: "xxxxxxxx1", ownerPassword: "employee-pass-1" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Partner: order list yes, details / inventory / delivery only with their own switches.
    const partnerId = (await createStaffAccount(db, owner, { name: "شريك", email: "partner@test.com", password: "partner-pass-1", ownerPassword: OWNER.password, kind: "PARTNER" })).userId;
    const base = { userId: partnerId, departmentId: dep.EMBROIDERY!, canViewWork: true, canViewMoney: false, canRecordProduction: false };
    await setDepartmentMembership(db, owner, { ...base, canViewOrderDetails: false });
    const partner = await actorOf(partnerId);
    const opt = async (category: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category, code } })).id;
    const { orderId } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "01012345678" }, title: "تطريز", productType: "متعدد", pricing: "items", unit: "PIECE", groups: [{ serviceType: "EMBROIDERY", quantity: "5", unitPrice: "20", spec: { threadTypes: [await opt("THREAD_TYPE", "POLYESTER")], threadColors: [await opt("THREAD_COLOR", "WHITE")] }, placements: [{ optionId: await opt("PLACEMENT", "LEFT_CHEST") }] }] as never, receivedDate: TODAY, deliveryDate: "2099-12-31" } as never);
    await expect(getDepartmentOrder(db, partner, dep.EMBROIDERY!, orderId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(searchInventory(db, partner, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await setDepartmentMembership(db, owner, { ...base, canViewOrderDetails: true, canViewInventory: true });
    expect((await getDepartmentOrder(db, partner, dep.EMBROIDERY!, orderId)).order.id).toBe(orderId);
    expect(await searchInventory(db, partner, {})).toEqual([]);
    // Another department stays invisible.
    await expect(getDepartmentOrder(db, partner, dep.PRINTING!, orderId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("10–11. supplier payment from a real treasury account with a proof image — one outflow, liability down, proof readable only by who may see it", async () => {
    const cash = (await createAccount(db, owner, { name: "إنستاباي", type: "BANK", openingBalance: "10000", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
    const supplierId = (await db.supplier.create({ data: { name: "مورد", createdById: owner.id } })).id;
    const wh = await db.warehouse.findFirstOrThrow({ where: { key: "PRINTING" } });
    const { productId } = await createWarehouseProduct(db, owner, { idempotencyKey: randomUUID(), warehouseId: wh.id, name: "فيلم", classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK" });
    await registerPurchase(db, owner, { idempotencyKey: randomUUID(), productId, departmentId: dep.PRINTING!, quantity: "10", unitCost: "30", supplierId, payment: "CREDIT" });
    const proof = await uploadFinancialAttachment(db, owner, { bytes: PNG, name: "transfer.png" }, "PAYMENT_PROOF");
    const key = randomUUID();
    const body = { idempotencyKey: key, supplierId, amount: "200", paidAt: TODAY, method: "INSTAPAY", accountId: cash, attachmentId: proof.id };
    await paySupplier(db, owner, body);
    await paySupplier(db, owner, body);
    expect(await db.outgoingPayment.count({ where: { accountId: cash } })).toBe(1);
    const t = (await supplierTotals(db, [supplierId])).get(supplierId)!;
    expect([t.obligations, t.paid, t.balance].map(String)).toEqual(["30000", "20000", "10000"]);
    const accounts = await loadAccounts(db);
    expect(balanceAt(accounts[0]!, await loadEntries(db, accounts, TODAY), TODAY)!.toString()).toBe("980000");
    const file = await readFinancialAttachment(db, owner, proof.id);
    expect(file).toBeTruthy();
    const outsider = await actorOf((await createStaffAccount(db, owner, { name: "دخيل", email: "o@test.com", password: "outsider-pass-1", ownerPassword: OWNER.password })).userId);
    expect(await canSeeAttachment(db, outsider, proof.id)).toBe(false);
  });

  it("23. branding persists across a restart (new database client) and reads the stored files", async () => {
    await expect(updateBranding(db, await actorOf((await createStaffAccount(db, owner, { name: "موظف", email: "s@test.com", password: "staff-pass-1", ownerPassword: OWNER.password })).userId), { companyName: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(updateBranding(db, owner, { files: { logo: new TextEncoder().encode("<svg/>") } })).rejects.toMatchObject({ fieldErrors: { logo: [expect.any(String)] } });
    const saved = await updateBranding(db, owner, { systemName: "نظام المطبعة", companyName: "مطبعة النجمة", files: { logo: PNG, icon: PNG } });
    const fresh = createTestPrisma();
    try {
      const b = await loadBranding(fresh);
      expect(b).toMatchObject({ systemName: "نظام المطبعة", companyName: "مطبعة النجمة", version: saved.version });
      expect(existsSync(path.join(process.env.UPLOAD_DIR!, b.logoKey!))).toBe(true);
    } finally {
      await fresh.$disconnect();
    }
  });

  it("24–25. owner-only reset on the disposable database: everything operational is zero; owner, branding and configuration stay; a second concurrent reset is refused", async () => {
    const cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "1000", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
    await updateBranding(db, owner, { companyName: "مطبعة النجمة", files: { logo: PNG } });
    const ownerBefore = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
    const opt = async (category: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category, code } })).id;
    const { orderId } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "01012345678" }, title: "طباعة", productType: "متعدد", pricing: "items", unit: "PIECE", groups: [{ serviceType: "DTF", quantity: "5", unitPrice: "50", spec: { pass: await opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await opt("PLACEMENT", "LEFT_CHEST") }] }] as never, receivedDate: TODAY, deliveryDate: "2099-12-31" } as never);
    await recordPayment(db, owner, { orderId, idempotencyKey: randomUUID(), amount: "100", paidAt: TODAY, method: "CASH", accountId: cash });
    await worker();
    const proof = await uploadFinancialAttachment(db, owner, { bytes: Uint8Array.from([...PNG, 1]), name: "p.png" }, "OTHER");
    const proofKey = (await db.financialAttachment.findUniqueOrThrow({ where: { id: proof.id } })).storageKey;
    const staffId = (await createStaffAccount(db, owner, { name: "موظف", email: "s@test.com", password: "staff-pass-1", ownerPassword: OWNER.password })).userId;
    const optionsBefore = await db.optionValue.count();

    await expect(resetSystemData(db, await actorOf(staffId), { password: "staff-pass-1", phrase: RESET_PHRASE })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(resetSystemData(db, owner, { password: "wrong", phrase: RESET_PHRASE })).rejects.toMatchObject({ fieldErrors: { password: [expect.any(String)] } });
    await expect(resetSystemData(db, owner, { password: OWNER.password, phrase: "تصفير" })).rejects.toMatchObject({ fieldErrors: { phrase: [expect.any(String)] } });
    // Concurrency: while another reset holds the lock, a second one is refused (nothing deleted).
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7301995001)`;
      const other = createTestPrisma();
      try {
        await expect(resetSystemData(other, owner, { password: OWNER.password, phrase: RESET_PHRASE })).rejects.toThrow(/تصفير شغال/);
      } finally {
        await other.$disconnect();
      }
    });
    expect(await db.order.count()).toBe(1);

    const r = await resetSystemData(db, owner, { password: OWNER.password, phrase: RESET_PHRASE });
    expect(r.remaining).toEqual({ orders: 0, customers: 0, suppliers: 0, product_presets: 0, stock_balances: 0, stock_movements: 0, order_payments: 0, outgoing_payments: 0, treasury_movements: 0, workers: 0, attendance_records: 0, openingBalances: 0 });
    expect(r.usersRemoved).toBe(1);
    const ownerAfter = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect([ownerAfter.email, ownerAfter.passwordHash, ownerAfter.role]).toEqual([ownerBefore.email, ownerBefore.passwordHash, ownerBefore.role]);
    expect(await db.user.count()).toBe(1);
    expect((await loadBranding(db)).companyName).toBe("مطبعة النجمة");
    expect(existsSync(path.join(process.env.UPLOAD_DIR!, (await loadBranding(db)).logoKey!))).toBe(true);
    expect(existsSync(path.join(process.env.UPLOAD_DIR!, proofKey))).toBe(false);
    expect(await db.optionValue.count()).toBe(optionsBefore);
    expect(await db.department.count()).toBeGreaterThan(0);
    expect(await db.warehouse.count()).toBe(5);
    expect(await db.workflowTemplate.count()).toBeGreaterThan(0);
    expect(await db.financialAccount.count()).toBe(1);
    expect((await db.counter.findUniqueOrThrow({ where: { key: "order_number" } })).value).toBe(0);
    expect(await db.auditLog.count({ where: { action: "SYSTEM_DATA_RESET" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "PAYMENT_RECORDED" } })).toBe(0);
    // The system still works: a new order starts again at #1.
    const again = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "جديد", phone: "01012345679" }, title: "أول أوردر", productType: "متعدد", pricing: "items", unit: "PIECE", groups: [{ serviceType: "DTF", quantity: "1", unitPrice: "50", spec: { pass: await opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await opt("PLACEMENT", "LEFT_CHEST") }] }] as never, receivedDate: TODAY, deliveryDate: "2099-12-31" } as never);
    expect((await db.order.findUniqueOrThrow({ where: { id: again.orderId } })).number).toBe(1);
  });

  it("24b. reset vs concurrent writes: in-flight writes finish first and are wiped; queued writes can't recreate pre-reset data", async () => {
    const opt = async (category: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category, code } })).id;
    const { orderId } = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "عميل", phone: "01012345678" }, title: "طباعة", productType: "متعدد", pricing: "items", unit: "PIECE", groups: [{ serviceType: "DTF", quantity: "5", unitPrice: "50", spec: { pass: await opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await opt("PLACEMENT", "LEFT_CHEST") }] }] as never, receivedDate: TODAY, deliveryDate: "2099-12-31" } as never);
    const workerId = await worker();
    const clients = Array.from({ length: 4 }, () => createTestPrisma());
    const [inflight, resetter, queuedTx, queuedSvc] = clients;
    const waiting = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        const [{ c }] = await db.$queryRaw<{ c: bigint }[]>`SELECT count(*) AS c FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        if (Number(c) >= n) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`expected ${n} waiting sessions`);
    };
    try {
      // 1. An in-flight business write holds "workers" (the last table the reset locks).
      let releaseInflight!: () => void;
      const hold = new Promise<void>((r) => (releaseInflight = r));
      let inflightStarted!: () => void;
      const started = new Promise<void>((r) => (inflightStarted = r));
      const inflightDone = inflight.$transaction(async (tx) => {
        await tx.worker.update({ where: { id: workerId }, data: { name: "قديم" } });
        inflightStarted();
        await hold;
      }, { timeout: 30_000 });
      await started;
      // 2. The reset starts and waits for it (every other table already locked).
      const resetDone = resetSystemData(resetter, owner, { password: OWNER.password, phrase: RESET_PHRASE });
      await waiting(1);
      // 3. Writes queued behind the reset: an independent insert in a transaction that began
      //    before the reset, and a payment on the old order through the real service.
      const queuedInsert = queuedTx.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        await tx.customer.create({ data: { name: "عميل قديم", createdById: owner.id } });
      }, { timeout: 30_000 });
      const queuedPayment = recordPayment(queuedSvc, owner, { orderId, idempotencyKey: randomUUID(), amount: "50", paidAt: TODAY, method: "CASH" });
      const queued = Promise.allSettled([queuedInsert, queuedPayment]);
      await waiting(3);
      releaseInflight();
      await inflightDone;
      const r = await resetDone;
      const [ins, pay] = await queued;
      expect(ins.status === "rejected" && String(ins.reason)).toMatch(/SYSTEM_RESET_STALE_WRITE/);
      expect(pay.status === "rejected" && pay.reason).toMatchObject({ code: "NOT_FOUND" });
      expect(r.remaining).toMatchObject({ orders: 0, customers: 0, order_payments: 0, workers: 0, treasury_movements: 0 });
      expect(await db.customer.count()).toBe(0);
      expect(await db.orderPayment.count()).toBe(0);
      expect(await db.worker.count()).toBe(0);
      // New writes after the reset work normally.
      const fresh = await createOrder(db, owner, { idempotencyKey: randomUUID(), customer: { mode: "new", name: "جديد", phone: "01012345679" }, title: "بعد التصفير", productType: "متعدد", pricing: "items", unit: "PIECE", groups: [{ serviceType: "DTF", quantity: "1", unitPrice: "50", spec: { pass: await opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await opt("PLACEMENT", "LEFT_CHEST") }] }] as never, receivedDate: TODAY, deliveryDate: "2099-12-31" } as never);
      expect((await db.order.findUniqueOrThrow({ where: { id: fresh.orderId } })).number).toBe(1);
      await recordPayment(db, owner, { orderId: fresh.orderId, idempotencyKey: randomUUID(), amount: "10", paidAt: TODAY, method: "CASH" });
      expect(await db.orderPayment.count()).toBe(1);
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  }, 60_000);

  it("password hashing never stores plaintext", async () => {
    const h = await hashPassword("secret-pass-1");
    expect(h.startsWith("$argon2")).toBe(true);
  });
});
