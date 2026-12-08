import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertPermission, isOwner } from "@/lib/auth/permissions";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { newPasswordSchema } from "@/lib/validations/auth";
import { MAX_UPLOAD_BYTES, sniffFileType, storeFile } from "@/server/storage/file-storage";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";

/**
 * «حسابي»: the signed-in person's own details, profile picture and password.
 * Job titles are display only (never a permission) and only management
 * (users:manage) edits them. Branding is separate (branding-service).
 */

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

export async function getMyAccount(db: DbClient, actor: Actor) {
  const u = await db.user.findUniqueOrThrow({
    where: { id: actor.id },
    select: { id: true, name: true, email: true, role: true, jobTitle: true, avatarKey: true, departmentMemberships: { select: { department: { select: { name: true } } } } },
  });
  return { id: u.id, name: u.name, email: u.email, role: u.role, jobTitle: u.jobTitle, hasAvatar: u.avatarKey !== null, departments: u.departmentMemberships.map((m) => m.department.name) };
}

const nameSchema = z.string().trim().min(2, "اكتب الاسم").max(100, "الاسم طويل جدًا");

export async function updateMyName(db: PrismaClient, actor: Actor, name: unknown) {
  const parsed = nameSchema.safeParse(name);
  if (!parsed.success) bad("name", parsed.error.issues[0]!.message);
  const before = await db.user.findUniqueOrThrow({ where: { id: actor.id }, select: { name: true } });
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: actor.id }, data: { name: parsed.data } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.USER_PROFILE_UPDATED, entityType: "User", entityId: actor.id, metadata: { name: { from: before.name, to: parsed.data } } });
  });
  return { changed: before.name !== parsed.data };
}

/** Profile picture: PNG / JPEG / WebP only, ≤ 8 MB (checked by content, not by name). */
export async function setMyAvatar(db: PrismaClient, actor: Actor, file: { bytes: Uint8Array }) {
  if (file.bytes.byteLength === 0 || file.bytes.byteLength > MAX_UPLOAD_BYTES) bad("avatar", "الصورة لازم تكون أقل من 8 ميجا");
  const type = sniffFileType(file.bytes);
  if (!type || !["image/png", "image/jpeg", "image/webp"].includes(type.mime)) bad("avatar", "اختار صورة PNG أو JPG أو WebP");
  const { key } = await storeFile(file.bytes, type);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: actor.id }, data: { avatarKey: key } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.USER_PROFILE_UPDATED, entityType: "User", entityId: actor.id, metadata: { avatar: true } });
  });
  return { key };
}

const changeSchema = z.object({ current: z.string().min(1, "اكتب كلمة السر الحالية").max(200), next: newPasswordSchema, confirm: z.string() });

/**
 * «تغيير كلمة السر»: the current password is verified; the new one is hashed
 * (Argon2, same as login). Every OTHER session of the account is signed out;
 * the current one stays.
 */
export async function changeMyPassword(db: PrismaClient, actor: Actor, payload: unknown, currentSessionId: string | null) {
  const parsed = changeSchema.safeParse(payload);
  if (!parsed.success) bad(String(parsed.error.issues[0]?.path[0] ?? "next"), parsed.error.issues[0]!.message);
  const input = parsed.data;
  if (input.next !== input.confirm) bad("confirm", "تأكيد كلمة السر مش مطابق");
  if (input.next === input.current) bad("next", "كلمة السر الجديدة لازم تختلف عن الحالية");
  const user = await db.user.findUniqueOrThrow({ where: { id: actor.id }, select: { passwordHash: true } });
  if (!(await verifyPassword(user.passwordHash, input.current))) bad("current", "كلمة السر الحالية غلط");
  const passwordHash = await hashPassword(input.next);
  const revoked = await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: actor.id }, data: { passwordHash } });
    const r = await tx.session.deleteMany({ where: { userId: actor.id, ...(currentSessionId ? { id: { not: currentSessionId } } : {}) } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.USER_PASSWORD_CHANGED, entityType: "User", entityId: actor.id, metadata: { otherSessionsRevoked: r.count } });
    return r.count;
  });
  return { otherSessionsRevoked: revoked };
}

/** Job title of any account (users:manage). Changing it never changes permissions. */
export async function setJobTitle(db: PrismaClient, actor: Actor, payload: { userId: unknown; jobTitle: unknown }) {
  assertPermission(actor, "users:manage");
  const userId = z.uuid().safeParse(payload.userId);
  if (!userId.success) throw new AppError("NOT_FOUND", "الحساب مش موجود");
  const title = typeof payload.jobTitle === "string" ? payload.jobTitle.trim().slice(0, 80) || null : null;
  const target = await db.user.findUnique({ where: { id: userId.data }, select: { role: true, jobTitle: true } });
  if (!target) throw new AppError("NOT_FOUND", "الحساب مش موجود");
  // Only an owner edits an owner's details.
  if (target.role === "OWNER_ADMIN" && !isOwner(actor)) throw new AppError("FORBIDDEN");
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId.data }, data: { jobTitle: title } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.USER_JOB_TITLE_CHANGED, entityType: "User", entityId: userId.data, metadata: { from: target.jobTitle, to: title } as Prisma.InputJsonValue });
  });
  return { changed: target.jobTitle !== title };
}

/** «الاسم — المسمى الوظيفي» for display. */
export function displayName(u: { name: string; jobTitle?: string | null }) {
  return u.jobTitle ? `${u.name} — ${u.jobTitle}` : u.name;
}
