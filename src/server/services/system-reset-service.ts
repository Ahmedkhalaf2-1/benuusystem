import { unlink } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import { isOwner } from "@/lib/auth/permissions";
import { verifyPassword } from "@/lib/auth/password";
import { AppError } from "@/lib/errors";
import { uploadDir } from "@/server/storage/file-storage";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { brandingKeys } from "./branding-service";

/**
 * «تصفير بيانات النظام» (owner only): deletes every operational and financial
 * record and keeps the system itself.
 *
 * Kept: owner accounts (id, email, password hash, permissions, profile
 * picture) and their sessions, departments, warehouses, options (sizes,
 * placements …), workflow templates, treasury account DEFINITIONS (opening
 * balances → 0), expense categories, finance / work-kind settings, system
 * settings and branding, the migration history, login-attempt protection and
 * the security audit history (logins, account changes, branding, resets).
 *
 * One transaction. A second reset at the same time is refused by an advisory
 * lock. The reset first takes ACCESS EXCLUSIVE locks on every table it changes
 * (in-flight writers finish first; new readers and writers queue), then stamps
 * system_settings 'data_reset'.lockedAt. The reset_write_guard triggers
 * (migration 20270122090000) refuse any write from a transaction that began
 * before that stamp, so a queued write can never recreate pre-reset data; a
 * queued write that references a removed row also fails its foreign key. Business files (designs, payment proofs) are removed only
 * after the commit, never branding or profile pictures. Backups are untouched.
 */

export const RESET_PHRASE = "تصفير بيانات النظام";
const KEEP = [
  "_prisma_migrations", "users", "sessions", "login_attempts", "audit_logs", "departments", "warehouses", "option_values",
  "workflow_templates", "workflow_template_stages", "financial_accounts", "expense_categories", "finance_settings",
  "work_kind_settings", "counters", "system_settings", "suppliers",
];
const SECURITY_AUDIT = ["LOGIN_SUCCESS", "LOGIN_FAILED", "LOGIN_BLOCKED_INACTIVE", "LOGIN_RATE_LIMITED", "USER_CREATED", "USER_PASSWORD_RESET", "USER_ACTIVATED", "USER_DEACTIVATED", "USER_SESSIONS_REVOKED", "USER_PERMISSIONS_CHANGED", "USER_PASSWORD_CHANGED", "USER_PROFILE_UPDATED", "USER_JOB_TITLE_CHANGED", "BRANDING_UPDATED", "SYSTEM_DATA_RESET"];
const LOCK_ID = 7_301_995_001;
const LOCK_FIRST = ["counters", "financial_accounts", "sessions", "users", "suppliers", "audit_logs"];

export type ResetResult = { tablesCleared: number; usersRemoved: number; filesRemoved: number; remaining: Record<string, number> };

export async function resetSystemData(db: PrismaClient, actor: Actor, payload: { password: unknown; phrase: unknown }): Promise<ResetResult> {
  if (!isOwner(actor)) throw new AppError("FORBIDDEN");
  if (payload.phrase !== RESET_PHRASE) throw new AppError("VALIDATION_ERROR", "اكتب جملة التأكيد زي ما هي", { fieldErrors: { phrase: [`اكتب: ${RESET_PHRASE}`] } });
  const me = await db.user.findUniqueOrThrow({ where: { id: actor.id }, select: { passwordHash: true } });
  if (typeof payload.password !== "string" || !(await verifyPassword(me.passwordHash, payload.password))) {
    throw new AppError("VALIDATION_ERROR", "كلمة السر غلط", { fieldErrors: { password: ["كلمة السر غلط"] } });
  }
  const keepFiles = new Set<string>(await brandingKeys(db));

  const result = await db.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${LOCK_ID}) AS ok`;
      if (!locked[0]?.ok) throw new AppError("CONFLICT", "في تصفير شغال دلوقتي — استنى لحد ما يخلص");
      await tx.$executeRawUnsafe(`SET LOCAL app.system_reset = 'on'`);
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '20s'`);
      const tables = (await tx.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`).map((r) => r.t).filter((t) => !KEEP.includes(t));
      // Kept tables the reset changes first, then every business table.
      const lockList = [...LOCK_FIRST, ...tables];
      try {
        await tx.$executeRawUnsafe(`LOCK TABLE ${lockList.map((t) => `"${t}"`).join(", ")} IN ACCESS EXCLUSIVE MODE`);
      } catch (error) {
        throw new AppError("CONFLICT", "في عمليات شغالة على النظام دلوقتي — جرّب التصفير تاني بعد دقيقة", { cause: error });
      }
      await tx.$executeRaw`INSERT INTO system_settings (key, value, updated_at) VALUES ('data_reset', jsonb_build_object('lockedAt', clock_timestamp()), now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`;
      const owners = (await tx.user.findMany({ where: { role: "OWNER_ADMIN" }, select: { id: true, avatarKey: true } }));
      for (const o of owners) if (o.avatarKey) keepFiles.add(o.avatarKey);
      const ownerIds = owners.map((o) => o.id);
      const files = [
        ...(await tx.$queryRaw<{ k: string }[]>`SELECT storage_key AS k FROM design_assets`),
        ...(await tx.$queryRaw<{ k: string }[]>`SELECT storage_key AS k FROM financial_attachments`),
        ...(await tx.$queryRaw<{ k: string }[]>`SELECT avatar_key AS k FROM users WHERE role <> 'OWNER_ADMIN' AND avatar_key IS NOT NULL`),
      ].map((r) => r.k);
      // Kept configuration rows created by a removed account now belong to the acting owner.
      for (const t of ["departments", "option_values", "expense_categories", "financial_accounts"]) {
        await tx.$executeRawUnsafe(`UPDATE "${t}" SET created_by_id = $1::uuid WHERE created_by_id IS NOT NULL AND NOT (created_by_id = ANY($2::uuid[]))`, actor.id, ownerIds);
      }
      for (const t of ["finance_settings", "work_kind_settings"]) {
        await tx.$executeRawUnsafe(`UPDATE "${t}" SET updated_by_id = $1::uuid WHERE updated_by_id IS NOT NULL AND NOT (updated_by_id = ANY($2::uuid[]))`, actor.id, ownerIds);
      }
      // No CASCADE: if a kept table still pointed at one of these, the whole reset aborts (nothing half-done).
      await tx.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t}"`).join(", ")}`);
      await tx.$executeRawUnsafe(`DELETE FROM sessions WHERE NOT (user_id = ANY($1::uuid[]))`, ownerIds);
      await tx.$executeRawUnsafe(`UPDATE users SET supplier_id = NULL WHERE supplier_id IS NOT NULL`);
      const removed = await tx.$executeRawUnsafe(`DELETE FROM users WHERE NOT (id = ANY($1::uuid[]))`, ownerIds);
      await tx.$executeRawUnsafe(`DELETE FROM suppliers`);
      await tx.$executeRawUnsafe(`DELETE FROM audit_logs WHERE NOT (action = ANY($1::text[]))`, SECURITY_AUDIT);
      await tx.$executeRawUnsafe(`UPDATE financial_accounts SET opening_balance = 0`);
      await tx.$executeRawUnsafe(`UPDATE counters SET value = 0 WHERE key = 'order_number'`);
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.SYSTEM_DATA_RESET, entityType: "System", entityId: "data", metadata: { tablesCleared: tables, usersRemoved: removed, at: new Date().toISOString() } });
      const count = async (t: string) => Number((await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`))[0]!.n);
      const remaining: Record<string, number> = {};
      for (const t of ["orders", "customers", "suppliers", "product_presets", "stock_balances", "stock_movements", "order_payments", "outgoing_payments", "treasury_movements", "workers", "attendance_records"]) remaining[t] = await count(t);
      remaining.openingBalances = Number((await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM financial_accounts WHERE opening_balance <> 0`)[0]!.n);
      return { tablesCleared: tables.length, usersRemoved: removed, files: files.filter((k) => !keepFiles.has(k)), remaining };
    },
    { timeout: 120_000, maxWait: 10_000 },
  );

  // After the commit: remove business files (never branding / profile pictures of owners).
  let filesRemoved = 0;
  for (const key of new Set(result.files)) {
    if (!/^[0-9a-f]{2}\/[0-9a-f]{64}\.(png|jpg|webp|gif|pdf)$/.test(key)) continue;
    try {
      await unlink(path.join(/*turbopackIgnore: true*/ uploadDir(), key));
      filesRemoved++;
    } catch {
      // already gone
    }
  }
  return { tablesCleared: result.tablesCleared, usersRemoved: result.usersRemoved, filesRemoved, remaining: result.remaining };
}
