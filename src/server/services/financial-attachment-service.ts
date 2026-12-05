import type { PrismaClient } from "@/generated/prisma/client";
import { hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { MAX_UPLOAD_BYTES, readStoredFile, sniffFileType, storeFile } from "@/server/storage/file-storage";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";

/**
 * Financial attachments (payment proofs, supplier documents, expense receipts):
 * the SAME private storage as the design archive (content-addressed, outside
 * public/, in UPLOAD_DIR, included in backups and the restore drill). A file
 * is served only to someone allowed to see the money record it is attached to.
 */
export const ATTACHMENT_KINDS = ["PAYMENT_PROOF", "SUPPLIER_DOCUMENT", "EXPENSE_RECEIPT", "OTHER"] as const;

const UPLOADERS = ["payments:record", "payables:pay", "expenses:record", "costs:record", "payments:refund"] as const;

export async function uploadFinancialAttachment(db: PrismaClient, actor: Actor, file: { bytes: Uint8Array; name: string }, kind: string | undefined) {
  if (!UPLOADERS.some((p) => hasPermission(actor, p))) throw new AppError("FORBIDDEN");
  if (file.bytes.byteLength === 0) throw new AppError("VALIDATION_ERROR", "الملف فاضي", { fieldErrors: { file: ["الملف فاضي"] } });
  if (file.bytes.byteLength > MAX_UPLOAD_BYTES) throw new AppError("VALIDATION_ERROR", "الملف أكبر من 8 ميجا", { fieldErrors: { file: ["الملف أكبر من 8 ميجا"] } });
  const type = sniffFileType(file.bytes);
  if (!type) throw new AppError("VALIDATION_ERROR", "نوع الملف مش مسموح — صورة (PNG / JPG / WEBP) أو PDF", { fieldErrors: { file: ["صورة أو PDF بس"] } });
  const k = (ATTACHMENT_KINDS as readonly string[]).includes(kind ?? "") ? kind! : "OTHER";
  const stored = await storeFile(file.bytes, type);
  const row = await db.$transaction(async (tx) => {
    const created = await tx.financialAttachment.create({
      data: { kind: k, storageKey: stored.key, sha256: stored.sha256, mimeType: type.mime, sizeBytes: file.bytes.byteLength, originalName: file.name.slice(0, 200) || `file.${type.ext}`, uploadedById: actor.id },
      select: { id: true },
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.FINANCIAL_ATTACHMENT_UPLOADED, entityType: "FinancialAttachment", entityId: created.id, metadata: { kind: k, sha256: stored.sha256, size: file.bytes.byteLength } });
    return created;
  });
  return { id: row.id };
}

/** May this account see the attachment? Only through a money record it may see (or the uploader, before it is linked). */
export async function canSeeAttachment(db: DbClient, actor: Actor, id: string): Promise<boolean> {
  if (isOwner(actor)) return true;
  const a = await db.financialAttachment.findUnique({
    where: { id },
    select: {
      uploadedById: true,
      _count: { select: { orderPayments: true, customerReceipts: true, customerCredits: true, outgoingPayments: true, supplierPayments: true, supplierCredits: true, expenses: true, orderCosts: true } },
    },
  });
  if (!a) return false;
  const c = a._count;
  const linked = Object.values(c).some((n) => n > 0);
  if (!linked) return a.uploadedById === actor.id;
  if ((c.orderPayments || c.customerReceipts || c.customerCredits) && hasPermission(actor, "payments:view")) return true;
  if ((c.outgoingPayments || c.supplierPayments || c.supplierCredits) && (hasPermission(actor, "suppliers:view-balances") || hasPermission(actor, "payables:pay"))) return true;
  if (c.expenses && hasPermission(actor, "expenses:view")) return true;
  if (c.orderCosts && hasPermission(actor, "costs:view")) return true;
  return false;
}

export async function readFinancialAttachment(db: DbClient, actor: Actor, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !(await canSeeAttachment(db, actor, id))) throw new AppError("NOT_FOUND", "الملف مش موجود");
  const a = await db.financialAttachment.findUniqueOrThrow({ where: { id }, select: { storageKey: true, mimeType: true, originalName: true } });
  return { bytes: await readStoredFile(a.storageKey), mimeType: a.mimeType, name: a.originalName };
}

/** A record may only link an attachment its author uploaded (or the owner): linking can't widen access. */
export async function assertLinkableAttachment(db: DbClient, actor: Actor, id: string | null | undefined) {
  if (!id) return;
  const a = await db.financialAttachment.findUnique({ where: { id }, select: { uploadedById: true } });
  if (!a || (a.uploadedById !== actor.id && !isOwner(actor))) throw new AppError("VALIDATION_ERROR", "المرفق مش موجود — ارفعه تاني", { fieldErrors: { attachmentId: ["المرفق مش موجود"] } });
}
