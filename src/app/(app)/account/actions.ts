"use server";

import { revalidatePath } from "next/cache";
import type { OkResult } from "@/app/(app)/inventory/actions";
import { toActionResult } from "@/lib/actions";
import { getCurrentSession, requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { changeMyPassword, setJobTitle, setMyAvatar, updateMyName } from "@/server/services/account-service";
import { updateBranding, type BrandingAsset } from "@/server/services/branding-service";
import { resetSystemData, type ResetResult } from "@/server/services/system-reset-service";
import { addPayrollAdjustment, approvePayroll, checkIn, checkOut, correctAttendance, markAbsent, setPayrollSettings } from "@/server/services/attendance-service";
import { createWorkerAccount } from "@/server/services/worker-service";

/** Account, settings and people actions. Every service re-checks who may do it. */
async function run(paths: string[], work: () => Promise<unknown>): Promise<OkResult> {
  const failure = await toActionResult(work);
  if (failure) return failure;
  for (const p of paths) revalidatePath(p);
  return { ok: true };
}
const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const bytesOf = async (f: FormData, k: string) => {
  const file = f.get(k);
  return file instanceof File && file.size > 0 ? new Uint8Array(await file.arrayBuffer()) : undefined;
};

export async function updateNameAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/", "/account"], () => updateMyName(prisma, user, f.get("name")));
}

export async function avatarAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/", "/account"], async () => {
    const bytes = await bytesOf(f, "avatar");
    if (!bytes) throw new (await import("@/lib/errors")).AppError("VALIDATION_ERROR", "اختار صورة", { fieldErrors: { avatar: ["اختار صورة"] } });
    await setMyAvatar(prisma, user, { bytes });
  });
}

export async function changePasswordAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  const session = await getCurrentSession();
  return run(["/account"], () => changeMyPassword(prisma, user, { current: str(f, "current"), next: str(f, "next"), confirm: str(f, "confirm") }, session?.sessionId ?? null));
}

export async function jobTitleAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/users", `/users/${str(f, "userId")}`], () => setJobTitle(prisma, user, { userId: str(f, "userId"), jobTitle: str(f, "jobTitle") }));
}

export async function brandingAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/", "/settings/branding", "/login"], async () => {
    const files: Partial<Record<BrandingAsset, Uint8Array>> = {};
    for (const a of ["logo", "icon", "favicon"] as const) {
      const b = await bytesOf(f, a);
      if (b) files[a] = b;
    }
    await updateBranding(prisma, user, { systemName: str(f, "systemName"), companyName: str(f, "companyName"), files, reset: f.getAll("reset").map(String) as BrandingAsset[] });
  });
}

export type ResetActionResult = OkResult & { result?: ResetResult };
export async function resetSystemAction(_p: ResetActionResult | null, f: FormData): Promise<ResetActionResult> {
  const user = await requireUser();
  let result: ResetResult | undefined;
  const failure = await toActionResult(async () => {
    result = await resetSystemData(prisma, user, { password: str(f, "password"), phrase: str(f, "phrase") });
  });
  if (failure) return failure;
  revalidatePath("/", "layout");
  return { ok: true, result };
}

// ───── Attendance & payroll ─────

export async function checkInAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/attendance"], () => checkIn(prisma, user, { workerId: str(f, "workerId") || undefined }));
}
export async function checkOutAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/attendance"], () => checkOut(prisma, user, { workerId: str(f, "workerId") || undefined }));
}
export async function absentAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/attendance"], () => markAbsent(prisma, user, { workerId: str(f, "workerId"), date: str(f, "date") || undefined, notes: str(f, "notes") || undefined }));
}
export async function correctAttendanceAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/attendance"], () => correctAttendance(prisma, user, { id: str(f, "id"), expectedVersion: Number(f.get("expectedVersion")), checkIn: str(f, "checkIn"), checkOut: str(f, "checkOut") || undefined, reason: str(f, "reason") }));
}
export async function payrollAdjustAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/payroll"], () => addPayrollAdjustment(prisma, user, { idempotencyKey: str(f, "idempotencyKey"), workerId: str(f, "workerId"), month: str(f, "month"), amount: str(f, "amount"), kind: str(f, "kind"), reason: str(f, "reason") }));
}
export async function payrollApproveAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/payroll"], () => approvePayroll(prisma, user, { workerId: str(f, "workerId"), month: str(f, "month"), approvedNet: str(f, "approvedNet") || undefined }));
}
export async function workerAccountAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run([`/workers/${str(f, "workerId")}`], () => createWorkerAccount(prisma, user, { workerId: str(f, "workerId"), email: f.get("email"), password: f.get("password"), ownerPassword: f.get("ownerPassword") }));
}

export async function payrollSettingsAction(_p: OkResult | null, f: FormData) {
  const user = await requireUser();
  return run(["/workers/payroll"], () => setPayrollSettings(prisma, user, { overtimePaid: f.get("overtimePaid") === "on", overtimeMultiplier: str(f, "overtimeMultiplier") }));
}
