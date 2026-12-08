import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { BUSINESS_TIME_ZONE, dateFromString, dateToString, monthRange, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { centsToDecimalString, parseMoney, toCents, type Cents } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { MONTH_RE } from "@/lib/period/month";
import { lockWorker } from "@/server/repositories/worker-repository";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { assertPeriodOpen } from "./period-lock";
import { findValidWorkday, insertWorkday } from "./work-service";

/**
 * Attendance («الحضور والانصراف») and payroll («المرتبات») on top of the
 * existing worker ledger — no parallel payroll:
 *
 *  - A day's attendance (Africa/Cairo date) is one row per worker. Check-out
 *    writes the worker's WORKDAY (wage snapshot) — the same record the labour
 *    cost of orders is split from, so labour is never counted twice.
 *  - Pay rule (no new policy invented): a worker with an HOURLY rate earns the
 *    minutes actually worked, capped at the scheduled shift (lateness and early
 *    leave therefore reduce pay by themselves; overtime is not paid unless the
 *    owner corrects the day). Without an hourly rate the agreed DAILY wage
 *    applies, as before. Absence = an unpaid day (no wage).
 *  - Payroll: earned (workdays) + audited adjustments − advances = net;
 *    approving stores a snapshot; money paid stays in the treasury
 *    (outgoing payments, WAGE / ADVANCE). Advances are cash paid ahead, deducted
 *    once from the net — never an extra expense.
 */

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

const TIME_FMT = new Intl.DateTimeFormat("en-GB", { timeZone: BUSINESS_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** Minutes after midnight in Cairo. */
export function cairoMinutes(at: Date): number {
  const [h, m] = TIME_FMT.format(at).split(":").map(Number) as [number, number];
  return h * 60 + m;
}
const hhmm = (v: string | null) => (v ? Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5)) : null);
export function scheduledMinutesOf(w: { shiftStart: string | null; shiftEnd: string | null }): number | null {
  const s = hhmm(w.shiftStart);
  const e = hhmm(w.shiftEnd);
  if (s === null || e === null) return null;
  return e > s ? e - s : e + 1440 - s;
}

/** Who may record attendance for this worker: the worker themself (own account) or «تسجيل يومية». */
async function workerFor(db: DbClient, actor: Actor, workerId: string | undefined) {
  const w = workerId
    ? await db.worker.findUnique({ where: { id: workerId } })
    : await db.worker.findUnique({ where: { userId: actor.id } });
  if (!w) throw new AppError("NOT_FOUND", workerId ? "العامل مش موجود" : "حسابك مش مربوط بعامل — كلّم المدير");
  const self = w.userId === actor.id;
  if (!self) assertPermission(actor, "work:record");
  if (!w.isActive) throw new AppError("CONFLICT", "العامل ده موقوف");
  return { worker: w, self };
}

/**
 * Overtime policy (owner setting, «إعدادات المرتبات»): minutes worked beyond
 * the scheduled shift are unpaid (default — the rule before this setting
 * existed) or paid at a multiplier of the hourly rate (e.g. 1 or 1.5).
 * Applies to hourly workers only; daily-wage workers keep their daily wage.
 */
export type PayrollSettings = { overtimePaid: boolean; overtimeMultiplier: string };
export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = { overtimePaid: false, overtimeMultiplier: "1.00" };

export async function getPayrollSettings(db: DbClient): Promise<PayrollSettings> {
  const row = await db.systemSetting.findUnique({ where: { key: "payroll" } });
  return row ? { ...DEFAULT_PAYROLL_SETTINGS, ...(row.value as Partial<PayrollSettings>) } : DEFAULT_PAYROLL_SETTINGS;
}

export async function setPayrollSettings(db: PrismaClient, actor: Actor, payload: { overtimePaid: unknown; overtimeMultiplier: unknown }) {
  assertPermission(actor, "workers:pay");
  const m = String(payload.overtimeMultiplier ?? "1").trim();
  if (!/^\d(\.\d{1,2})?$/.test(m) || Number(m) < 1 || Number(m) > 3) bad("overtimeMultiplier", "المعامل من 1 لـ 3 (مثال: 1.5)");
  const next: PayrollSettings = { overtimePaid: payload.overtimePaid === true || payload.overtimePaid === "on", overtimeMultiplier: Number(m).toFixed(2) };
  const before = await getPayrollSettings(db);
  await db.$transaction(async (tx) => {
    await tx.systemSetting.upsert({ where: { key: "payroll" }, create: { key: "payroll", value: next }, update: { value: next } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PAYROLL_ADJUSTED, entityType: "SystemSetting", entityId: "payroll", metadata: { settings: true, before, after: next } });
  });
  return next;
}

/** Wage of a worked day: hourly (shift minutes + overtime per setting) or the daily wage. */
export function wageFor(w: { hourlyRate: { toString(): string } | null; dailyWage: { toString(): string } }, workedMinutes: number, scheduled: number | null, settings: PayrollSettings = DEFAULT_PAYROLL_SETTINGS): Cents {
  if (w.hourlyRate === null) return toCents(w.dailyWage);
  const rate = toCents(w.hourlyRate);
  const regular = scheduled !== null ? Math.min(workedMinutes, scheduled) : workedMinutes;
  const over = scheduled !== null ? Math.max(0, workedMinutes - scheduled) : 0;
  const mult = BigInt(Math.round(Number(settings.overtimeMultiplier) * 100));
  // Exact piasters: rate × minutes / 60 (+ overtime × multiplier / 100), rounded half up once.
  const num = rate * BigInt(regular) * 100n + (settings.overtimePaid ? rate * BigInt(over) * mult : 0n);
  return (num + 3000n) / 6000n;
}

export async function checkIn(db: PrismaClient, actor: Actor, payload: { workerId?: string; now?: Date } = {}) {
  const now = payload.now ?? new Date();
  const date = todayDateString(now);
  const { worker } = await workerFor(db, actor, payload.workerId);
  return db.$transaction(async (tx) => {
    await lockWorker(tx, worker.id);
    const existing = await tx.attendanceRecord.findUnique({ where: { workerId_workDate: { workerId: worker.id, workDate: dateFromString(date) } } });
    if (existing) throw new AppError("CONFLICT", existing.status === "ABSENT" ? "اليوم ده متسجل غياب" : "الحضور متسجل بالفعل النهارده");
    const start = hhmm(worker.shiftStart);
    const late = start === null ? 0 : Math.max(0, cairoMinutes(now) - start);
    const row = await tx.attendanceRecord.create({
      data: { workerId: worker.id, workDate: dateFromString(date), status: "PRESENT", checkInAt: now, scheduledMinutes: scheduledMinutesOf(worker), lateMinutes: late, recordedById: actor.id },
      select: { id: true },
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ATTENDANCE_CHECK_IN, entityType: "AttendanceRecord", entityId: row.id, metadata: { workerId: worker.id, date, at: now.toISOString(), lateMinutes: late, departmentId: worker.departmentId } });
    return { id: row.id, lateMinutes: late };
  });
}

export async function checkOut(db: PrismaClient, actor: Actor, payload: { workerId?: string; now?: Date } = {}) {
  const now = payload.now ?? new Date();
  const { worker } = await workerFor(db, actor, payload.workerId);
  return db.$transaction(async (tx) => {
    await lockWorker(tx, worker.id);
    // The open day (normally today; a night shift may close after midnight).
    const open = await tx.attendanceRecord.findFirst({ where: { workerId: worker.id, status: "PRESENT", checkOutAt: null, checkInAt: { not: null } }, orderBy: { workDate: "desc" } });
    if (!open) throw new AppError("CONFLICT", "مفيش حضور مفتوح — سجّل الحضور الأول");
    if (now <= open.checkInAt!) throw new AppError("CONFLICT", "وقت الانصراف لازم يكون بعد الحضور");
    const date = dateToString(open.workDate);
    await assertPeriodOpen(tx, date, "الانصراف");
    const worked = Math.floor((now.getTime() - open.checkInAt!.getTime()) / 60000);
    const wage = wageFor(worker, worked, open.scheduledMinutes, await getPayrollSettings(tx));
    const workdayId = await upsertWorkday(tx, actor, worker.id, date, wage);
    await tx.attendanceRecord.update({ where: { id: open.id }, data: { checkOutAt: now, workedMinutes: worked, workdayId, version: { increment: 1 } } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ATTENDANCE_CHECK_OUT, entityType: "AttendanceRecord", entityId: open.id, metadata: { workerId: worker.id, date, at: now.toISOString(), workedMinutes: worked, wage: centsToDecimalString(wage), departmentId: worker.departmentId } });
    return { id: open.id, workedMinutes: worked, wage: centsToDecimalString(wage) };
  });
}

/** The day's workday: created, or (when a work log already created it) its wage set from attendance. */
async function upsertWorkday(tx: DbTransaction, actor: Actor, workerId: string, date: string, wage: Cents, worked = true): Promise<string> {
  const existing = await findValidWorkday(tx, workerId, date);
  if (!existing) {
    return (await insertWorkday(tx, actor, { workerId, workDate: date, worked, wage, idempotencyKey: randomUUID(), notes: "من الحضور والانصراف" })).id;
  }
  const before = await tx.workerWorkday.findUniqueOrThrow({ where: { id: existing.id }, select: { wage: true, worked: true } });
  await tx.workerWorkday.update({ where: { id: existing.id }, data: { worked, wage: centsToDecimalString(worked ? wage : 0n) } });
  await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.WORKDAY_RECORDED, entityType: "WorkerWorkday", entityId: existing.id, metadata: { fromAttendance: true, before: { wage: before.wage.toString(), worked: before.worked }, after: { wage: centsToDecimalString(worked ? wage : 0n), worked } } });
  return existing.id;
}

/** «غياب»: an unpaid day, recorded by whoever records attendance for others. */
export async function markAbsent(db: PrismaClient, actor: Actor, payload: { workerId: string; date?: string; notes?: string }) {
  assertPermission(actor, "work:record");
  const date = payload.date && /^\d{4}-\d{2}-\d{2}$/.test(payload.date) ? payload.date : todayDateString();
  if (date > todayDateString()) bad("date", "التاريخ مينفعش يكون في المستقبل");
  return db.$transaction(async (tx) => {
    const w = await lockWorker(tx, payload.workerId);
    if (!w) throw new AppError("NOT_FOUND", "العامل مش موجود");
    await assertPeriodOpen(tx, date, "الغياب");
    if (await tx.attendanceRecord.findUnique({ where: { workerId_workDate: { workerId: w.id, workDate: dateFromString(date) } } })) throw new AppError("CONFLICT", "اليوم ده متسجل بالفعل");
    if (await findValidWorkday(tx, w.id, date)) throw new AppError("CONFLICT", "في يومية متسجلة لليوم ده — صححها الأول");
    const day = await insertWorkday(tx, actor, { workerId: w.id, workDate: date, worked: false, wage: 0n, idempotencyKey: randomUUID(), notes: payload.notes ?? "غياب" });
    const row = await tx.attendanceRecord.create({ data: { workerId: w.id, workDate: dateFromString(date), status: "ABSENT", workdayId: day.id, notes: payload.notes ?? null, recordedById: actor.id }, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ATTENDANCE_ABSENT, entityType: "AttendanceRecord", entityId: row.id, metadata: { workerId: w.id, date } });
    return { id: row.id };
  });
}

const correctSchema = z.object({
  id: z.uuid(),
  expectedVersion: z.number().int().min(0),
  checkIn: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "اكتب وقت الحضور"),
  checkOut: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "اكتب وقت الانصراف").optional(),
  reason: z.string().trim().min(3, "اكتب سبب التصحيح").max(300),
});

/** Cairo wall time on a business date → instant. */
export function cairoInstant(date: string, time: string): Date {
  const guess = new Date(`${date}T${time}:00Z`);
  const offset = cairoMinutes(guess) - (guess.getUTCHours() * 60 + guess.getUTCMinutes());
  const fixed = ((offset + 720 + 1440) % 1440) - 720;
  return new Date(guess.getTime() - fixed * 60000);
}

/**
 * «تصحيح حضور» (workers:correct): new times with a reason. Late / worked
 * minutes and the day's wage are recomputed; before / after go to the audit log.
 */
export async function correctAttendance(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "workers:correct");
  const parsed = correctSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "checkIn"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const rec = await tx.attendanceRecord.findUnique({ where: { id: input.id }, include: { worker: true } });
    if (!rec) throw new AppError("NOT_FOUND", "السجل مش موجود");
    await lockWorker(tx, rec.workerId);
    const fresh = await tx.attendanceRecord.findUniqueOrThrow({ where: { id: rec.id } });
    if (fresh.version !== input.expectedVersion) throw new AppError("CONFLICT", "السجل اتغير — افتح الصفحة من جديد");
    const date = dateToString(rec.workDate);
    await assertPeriodOpen(tx, date, "تصحيح الحضور");
    const inAt = cairoInstant(date, input.checkIn);
    let outAt = input.checkOut ? cairoInstant(date, input.checkOut) : null;
    if (outAt && outAt <= inAt) outAt = new Date(outAt.getTime() + 86400000);
    const start = hhmm(rec.worker.shiftStart);
    const late = start === null ? 0 : Math.max(0, cairoMinutes(inAt) - start);
    const worked = outAt ? Math.floor((outAt.getTime() - inAt.getTime()) / 60000) : null;
    let workdayId = rec.workdayId;
    if (outAt && worked !== null) workdayId = await upsertWorkday(tx, actor, rec.workerId, date, wageFor(rec.worker, worked, rec.scheduledMinutes, await getPayrollSettings(tx)));
    await tx.attendanceRecord.update({ where: { id: rec.id }, data: { status: "PRESENT", checkInAt: inAt, checkOutAt: outAt, lateMinutes: late, workedMinutes: worked, workdayId, version: { increment: 1 } } });
    await recordAudit(tx, {
      userId: actor.id,
      action: AUDIT_ACTIONS.ATTENDANCE_CORRECTED,
      entityType: "AttendanceRecord",
      entityId: rec.id,
      metadata: { workerId: rec.workerId, date, reason: input.reason, before: { checkIn: rec.checkInAt?.toISOString() ?? null, checkOut: rec.checkOutAt?.toISOString() ?? null, status: rec.status }, after: { checkIn: inAt.toISOString(), checkOut: outAt?.toISOString() ?? null, lateMinutes: late, workedMinutes: worked }, departmentId: rec.worker.departmentId },
    });
    return { changed: true };
  });
}

// ───────────────────────────── Reads ─────────────────────────────

export type AttendanceDay = { id: string; date: string; status: string; checkIn: Date | null; checkOut: Date | null; lateMinutes: number; workedMinutes: number | null; scheduledMinutes: number | null; version: number };

export async function attendanceHistory(db: DbClient, actor: Actor, workerId: string, month: string): Promise<AttendanceDay[]> {
  const w = await db.worker.findUnique({ where: { id: workerId }, select: { userId: true } });
  if (!w) return [];
  if (w.userId !== actor.id) assertPermission(actor, "workers:view");
  const { from, to } = monthRange(`${month}-01`);
  const rows = await db.attendanceRecord.findMany({ where: { workerId, workDate: { gte: dateFromString(from), lte: dateFromString(to) } }, orderBy: { workDate: "desc" } });
  return rows.map((r) => ({ id: r.id, date: dateToString(r.workDate), status: r.status, checkIn: r.checkInAt, checkOut: r.checkOutAt, lateMinutes: r.lateMinutes, workedMinutes: r.workedMinutes, scheduledMinutes: r.scheduledMinutes, version: r.version }));
}

export type AttendanceSummaryRow = { workerId: string; name: string; jobTitle: string | null; department: string | null; present: number; absent: number; lateDays: number; lateMinutes: number; workedMinutes: number; scheduledMinutes: number; open: number };

/** Monthly attendance report (workers:view). */
export async function monthlyAttendance(db: DbClient, actor: Actor, month: string): Promise<AttendanceSummaryRow[]> {
  assertPermission(actor, "workers:view");
  if (!MONTH_RE.test(month)) bad("month", "اختار الشهر");
  const { from, to } = monthRange(`${month}-01`);
  const [workers, rows] = await Promise.all([
    db.worker.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, jobTitle: true, department: { select: { name: true } } } }),
    db.attendanceRecord.findMany({ where: { workDate: { gte: dateFromString(from), lte: dateFromString(to) } } }),
  ]);
  return workers.map((w) => {
    const mine = rows.filter((r) => r.workerId === w.id);
    const present = mine.filter((r) => r.status === "PRESENT");
    return {
      workerId: w.id,
      name: w.name,
      jobTitle: w.jobTitle,
      department: w.department?.name ?? null,
      present: present.length,
      absent: mine.filter((r) => r.status === "ABSENT").length,
      lateDays: present.filter((r) => r.lateMinutes > 0).length,
      lateMinutes: present.reduce((s, r) => s + r.lateMinutes, 0),
      workedMinutes: present.reduce((s, r) => s + (r.workedMinutes ?? 0), 0),
      scheduledMinutes: present.reduce((s, r) => s + (r.scheduledMinutes ?? 0), 0),
      open: present.filter((r) => r.checkInAt && !r.checkOutAt).length,
    };
  });
}

/** The signed-in worker's own state today (for the check-in / check-out buttons). */
export async function myAttendanceToday(db: DbClient, actor: Actor) {
  const w = await db.worker.findUnique({ where: { userId: actor.id }, select: { id: true, name: true, shiftStart: true, shiftEnd: true, isActive: true } });
  if (!w) return null;
  const open = await db.attendanceRecord.findFirst({ where: { workerId: w.id, status: "PRESENT", checkOutAt: null, checkInAt: { not: null } }, orderBy: { workDate: "desc" } });
  const today = await db.attendanceRecord.findUnique({ where: { workerId_workDate: { workerId: w.id, workDate: dateFromString(todayDateString()) } } });
  return { worker: w, open: open ? { checkIn: open.checkInAt, lateMinutes: open.lateMinutes } : null, today: today ? { status: today.status, checkIn: today.checkInAt, checkOut: today.checkOutAt, workedMinutes: today.workedMinutes, lateMinutes: today.lateMinutes } : null };
}

// ───────────────────────────── Payroll ─────────────────────────────

export type PayrollRow = {
  workerId: string;
  name: string;
  department: string | null;
  days: number;
  workedMinutes: number;
  lateMinutes: number;
  absent: number;
  earned: string;
  adjustments: string;
  advances: string;
  calculatedNet: string;
  approvedNet: string | null;
  approvedAt: Date | null;
  paidWages: string;
  remaining: string;
};

/**
 * Monthly payroll (workers:view-pay): earned from the month's workdays,
 * adjustments, advances paid in the month, the calculated net, the approved
 * snapshot and wages actually paid (treasury).
 */
export async function getPayroll(db: DbClient, actor: Actor, month: string, workerId?: string): Promise<PayrollRow[]> {
  assertPermission(actor, "workers:view-pay");
  if (!MONTH_RE.test(month)) bad("month", "اختار الشهر");
  const { from, to } = monthRange(`${month}-01`);
  const range = { gte: dateFromString(from), lte: dateFromString(to) };
  const workers = await db.worker.findMany({ where: workerId ? { id: workerId } : { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, department: { select: { name: true } } } });
  const ids = workers.map((w) => w.id);
  const [days, adj, pays, runs, att] = await Promise.all([
    db.workerWorkday.findMany({ where: { workerId: { in: ids }, voidedAt: null, workDate: range }, select: { workerId: true, worked: true, wage: true } }),
    db.payrollAdjustment.groupBy({ by: ["workerId"], where: { workerId: { in: ids }, month, voidedAt: null }, _sum: { amount: true } }),
    db.outgoingPayment.findMany({ where: { workerId: { in: ids }, voidedAt: null, paidAt: range }, select: { workerId: true, amount: true, workerPaymentType: true } }),
    db.payrollRun.findMany({ where: { workerId: { in: ids }, month } }),
    db.attendanceRecord.findMany({ where: { workerId: { in: ids }, workDate: range }, select: { workerId: true, status: true, workedMinutes: true, lateMinutes: true } }),
  ]);
  return workers.map((w) => {
    const mine = days.filter((d) => d.workerId === w.id);
    const earned = mine.filter((d) => d.worked).reduce((s, d) => s + toCents(d.wage), 0n);
    const adjustments = toCents(adj.find((a) => a.workerId === w.id)?._sum.amount ?? 0);
    const advances = pays.filter((p) => p.workerId === w.id && p.workerPaymentType === "ADVANCE").reduce((s, p) => s + toCents(p.amount), 0n);
    const paidWages = pays.filter((p) => p.workerId === w.id && p.workerPaymentType !== "ADVANCE").reduce((s, p) => s + toCents(p.amount), 0n);
    const net = earned + adjustments - advances;
    const run = runs.find((r) => r.workerId === w.id);
    const target = run ? toCents(run.approvedNet) : net;
    const a = att.filter((r) => r.workerId === w.id);
    return {
      workerId: w.id,
      name: w.name,
      department: w.department?.name ?? null,
      days: mine.filter((d) => d.worked).length,
      workedMinutes: a.reduce((s, r) => s + (r.workedMinutes ?? 0), 0),
      lateMinutes: a.reduce((s, r) => s + r.lateMinutes, 0),
      // Absences are unpaid workdays (attendance «غياب» creates one; older manual ones count too).
      absent: mine.filter((d) => !d.worked).length,
      earned: centsToDecimalString(earned),
      adjustments: centsToDecimalString(adjustments),
      advances: centsToDecimalString(advances),
      calculatedNet: centsToDecimalString(net),
      approvedNet: run ? centsToDecimalString(toCents(run.approvedNet)) : null,
      approvedAt: run?.approvedAt ?? null,
      paidWages: centsToDecimalString(paidWages),
      remaining: centsToDecimalString(target - paidWages),
    };
  });
}

/** Labour cost of a month per worker department (earned wages; the same figure orders are costed from). */
export async function laborByDepartment(db: DbClient, actor: Actor, month: string) {
  const rows = await getPayroll(db, actor, month);
  const out = new Map<string, Cents>();
  for (const r of rows) out.set(r.department ?? "من غير قسم", (out.get(r.department ?? "من غير قسم") ?? 0n) + toCents(r.earned));
  return [...out.entries()].map(([department, total]) => ({ department, total: centsToDecimalString(total) }));
}

const adjustSchema = z.object({
  idempotencyKey: z.uuid(),
  workerId: z.uuid(),
  month: z.string().regex(MONTH_RE, "اختار الشهر"),
  amount: z.union([z.string(), z.number()]),
  kind: z.enum(["DEDUCTION", "ADDITION"]),
  reason: z.string().trim().min(3, "اكتب السبب").max(300),
});

/** «خصم» / «إضافة» on a month's payroll — audited, idempotent, period-locked. */
export async function addPayrollAdjustment(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "workers:pay");
  const parsed = adjustSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "amount"), parsed.error.issues[0]?.message ?? "راجع البيانات");
  const input = parsed.data;
  const cents = parseMoney(normalizeDigits(String(input.amount)).trim());
  if (cents === null || cents <= 0n) bad("amount", "اكتب مبلغ صحيح");
  const prior = await db.payrollAdjustment.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  return db.$transaction(async (tx) => {
    if (!(await lockWorker(tx, input.workerId))) throw new AppError("NOT_FOUND", "العامل مش موجود");
    await assertPeriodOpen(tx, monthRange(`${input.month}-01`).to, "تعديل المرتب");
    const signed = input.kind === "DEDUCTION" ? -cents : cents;
    const row = await tx.payrollAdjustment.create({ data: { workerId: input.workerId, month: input.month, amount: centsToDecimalString(signed), reason: input.reason, idempotencyKey: input.idempotencyKey, recordedById: actor.id }, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PAYROLL_ADJUSTED, entityType: "PayrollAdjustment", entityId: row.id, metadata: { workerId: input.workerId, month: input.month, amount: centsToDecimalString(signed), reason: input.reason } });
    return { id: row.id, created: true };
  });
}

/** «اعتماد المرتب»: stores the approved net (default = calculated). Re-approval keeps before / after in the audit. */
export async function approvePayroll(db: PrismaClient, actor: Actor, payload: { workerId: unknown; month: unknown; approvedNet?: unknown; notes?: unknown }) {
  assertPermission(actor, "workers:pay");
  const workerId = z.uuid().safeParse(payload.workerId);
  const month = typeof payload.month === "string" && MONTH_RE.test(payload.month) ? payload.month : null;
  if (!workerId.success || !month) bad("month", "اختار العامل والشهر");
  const row = (await getPayroll(db, actor, month, workerId.data))[0];
  if (!row) throw new AppError("NOT_FOUND", "العامل مش موجود");
  const custom = payload.approvedNet !== undefined && payload.approvedNet !== null && String(payload.approvedNet).trim() !== "" ? parseMoney(normalizeDigits(String(payload.approvedNet)).trim()) : null;
  if (payload.approvedNet && custom === null) bad("approvedNet", "اكتب المبلغ المعتمد");
  const approved = custom ?? toCents(row.calculatedNet);
  return db.$transaction(async (tx) => {
    await lockWorker(tx, workerId.data);
    await assertPeriodOpen(tx, monthRange(`${month}-01`).to, "اعتماد المرتب");
    const before = await tx.payrollRun.findUnique({ where: { workerId_month: { workerId: workerId.data, month } } });
    const data = { earned: row.earned, adjustments: row.adjustments, advances: row.advances, approvedNet: centsToDecimalString(approved), approvedAt: new Date(), approvedById: actor.id, notes: typeof payload.notes === "string" ? payload.notes.slice(0, 500) : null };
    const run = await tx.payrollRun.upsert({ where: { workerId_month: { workerId: workerId.data, month } }, create: { workerId: workerId.data, month, ...data }, update: data, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.PAYROLL_APPROVED, entityType: "PayrollRun", entityId: run.id, metadata: { workerId: workerId.data, month, calculated: row.calculatedNet, approved: centsToDecimalString(approved), before: before ? before.approvedNet.toString() : null } });
    return { id: run.id, approvedNet: centsToDecimalString(approved) };
  });
}

/** Can this account see / record its own attendance only (a worker login)? */
export function isSelfServiceOnly(actor: Actor) {
  return !hasPermission(actor, "work:record");
}
