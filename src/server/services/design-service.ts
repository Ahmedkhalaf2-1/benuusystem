import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { normalizeDigits } from "@/lib/numbers";
import { MAX_UPLOAD_BYTES, readStoredFile, sniffFileType, storeFile } from "@/server/storage/file-storage";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { departmentGrants } from "./department-access";
import { orderScope } from "./order-access";

/**
 * «أرشيف التصميمات» — designs, product images and attachments.
 *
 * - Upload / browse / reuse: whoever creates or edits orders (or manages the
 *   archive). Files are validated by their magic bytes (PNG, JPEG, WEBP,
 *   GIF, PDF; never SVG/HTML), limited to 8 MB, stored privately.
 * - A file is served only to: the owner; archive users (create / edit
 *   orders, manage designs); anyone who can see an order that uses it; a
 *   department member who can see an item that uses it.
 * - Nothing is ever deleted or overwritten: archiving hides a design from the
 *   picker while every order that used it keeps showing it.
 */

export const DESIGN_KINDS = ["DESIGN", "PRODUCT_IMAGE", "REFERENCE", "ATTACHMENT"] as const;
export type DesignKind = (typeof DESIGN_KINDS)[number];
export const DESIGN_KIND_LABELS: Record<DesignKind, string> = { DESIGN: "تصميم", PRODUCT_IMAGE: "صورة منتج", REFERENCE: "مرجع", ATTACHMENT: "مرفق" };

export type DesignView = {
  id: string;
  title: string;
  kind: DesignKind;
  mimeType: string;
  sizeBytes: number;
  customer: { id: string; name: string } | null;
  createdAt: Date;
  archived: boolean;
  tags: string[];
  /** Orders that use the design (links). */
  uses: number;
  url: string;
};

function canUseArchive(actor: Actor): boolean {
  return isOwner(actor) || hasPermission(actor, "orders:create") || hasPermission(actor, "orders:edit") || hasPermission(actor, "designs:manage");
}

function assertArchive(actor: Actor) {
  if (!canUseArchive(actor)) throw new AppError("FORBIDDEN");
}

export function designFileUrl(id: string): string {
  return `/api/designs/${id}/file`;
}

const DESIGN_SELECT = {
  id: true,
  title: true,
  kind: true,
  mimeType: true,
  sizeBytes: true,
  createdAt: true,
  archivedAt: true,
  tags: true,
  customer: { select: { id: true, name: true } },
  _count: { select: { links: true } },
} as const;

function toView(r: Prisma.DesignAssetGetPayload<{ select: typeof DESIGN_SELECT }>): DesignView {
  return {
    id: r.id,
    title: r.title,
    kind: r.kind as DesignKind,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes,
    customer: r.customer,
    createdAt: r.createdAt,
    archived: r.archivedAt !== null,
    tags: r.tags,
    uses: r._count.links,
    url: designFileUrl(r.id),
  };
}

const uploadMetaSchema = z.object({
  title: z.string().trim().max(120, "الاسم طويل جدًا").optional(),
  kind: z.enum(DESIGN_KINDS).default("DESIGN"),
  customerId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
  notes: z.string().trim().max(500).optional(),
});

/**
 * Stores an uploaded file in the archive. The same file uploaded again for
 * the same customer returns the existing design (no duplicates).
 */
export async function uploadDesign(
  db: PrismaClient,
  actor: Actor,
  file: { bytes: Uint8Array; name: string },
  meta: unknown,
): Promise<{ design: DesignView; created: boolean }> {
  assertArchive(actor);
  if (file.bytes.byteLength === 0) throw new AppError("VALIDATION_ERROR", "الملف فاضي", { fieldErrors: { file: ["الملف فاضي"] } });
  if (file.bytes.byteLength > MAX_UPLOAD_BYTES) throw new AppError("VALIDATION_ERROR", "الملف أكبر من 8 ميجا", { fieldErrors: { file: ["الملف أكبر من 8 ميجا"] } });
  const type = sniffFileType(file.bytes);
  if (!type) throw new AppError("VALIDATION_ERROR", "نوع الملف مش مسموح — صور (PNG / JPG / WEBP / GIF) أو PDF بس", { fieldErrors: { file: ["نوع الملف مش مسموح"] } });
  const parsed = uploadMetaSchema.safeParse(meta ?? {});
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "البيانات المرسلة غير صحيحة");
  const m = parsed.data;
  const originalName = normalizeDigits(file.name || "file").replace(/[\u0000-\u001f/\\]/g, "").slice(0, 200) || "file";
  if (m.customerId && !(await db.customer.findUnique({ where: { id: m.customerId }, select: { id: true } }))) throw new AppError("VALIDATION_ERROR", "العميل مش موجود");

  const stored = await storeFile(file.bytes, type);
  const same = await db.designAsset.findFirst({ where: { sha256: stored.sha256, customerId: m.customerId ?? null, archivedAt: null }, select: DESIGN_SELECT });
  if (same) return { design: toView(same), created: false };

  return db.$transaction(async (tx) => {
    const row = await tx.designAsset.create({
      data: {
        title: m.title || originalName.replace(/\.[a-z0-9]{1,5}$/i, "").slice(0, 120) || "تصميم",
        kind: m.kind,
        customerId: m.customerId ?? null,
        storageKey: stored.key,
        sha256: stored.sha256,
        mimeType: type.mime,
        sizeBytes: file.bytes.byteLength,
        originalName,
        notes: m.notes || null,
        uploadedById: actor.id,
      },
      select: DESIGN_SELECT,
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.DESIGN_UPLOADED, entityType: "DesignAsset", entityId: row.id, metadata: { title: row.title, kind: m.kind, mimeType: type.mime, sizeBytes: file.bytes.byteLength, sha256: stored.sha256, customerId: m.customerId ?? null } });
    return { design: toView(row), created: true };
  });
}

export const DESIGNS_PAGE_SIZE = 24;

/** Archive search: title, file name, tags or customer; filter by customer / kind. */
export async function listDesigns(
  db: DbClient,
  actor: Actor,
  opts: { q?: string; customerId?: string; kind?: string; page?: number; archived?: boolean } = {},
): Promise<{ items: DesignView[]; total: number; page: number; pageCount: number }> {
  assertArchive(actor);
  const q = normalizeDigits(opts.q ?? "").trim().slice(0, 100);
  const where: Prisma.DesignAssetWhereInput = {
    archivedAt: opts.archived && (isOwner(actor) || hasPermission(actor, "designs:manage")) ? { not: null } : null,
    ...(opts.customerId && /^[0-9a-f-]{36}$/i.test(opts.customerId) ? { customerId: opts.customerId } : {}),
    ...((DESIGN_KINDS as readonly string[]).includes(opts.kind ?? "") ? { kind: opts.kind } : {}),
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" } },
            { originalName: { contains: q, mode: "insensitive" } },
            { tags: { has: q } },
            { customer: { name: { contains: q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const total = await db.designAsset.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / DESIGNS_PAGE_SIZE));
  const page = Math.min(Math.max(1, opts.page ?? 1), pageCount);
  const rows = await db.designAsset.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * DESIGNS_PAGE_SIZE, take: DESIGNS_PAGE_SIZE, select: DESIGN_SELECT });
  return { items: rows.map(toView), total, page, pageCount };
}

const updateSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1, "اكتب الاسم").max(120).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  archived: z.boolean().optional(),
});

/** Rename / tag / archive / restore. The file and every order using it stay unchanged. */
export async function updateDesign(db: PrismaClient, actor: Actor, payload: unknown) {
  if (!isOwner(actor) && !hasPermission(actor, "designs:manage")) throw new AppError("FORBIDDEN");
  const parsed = updateSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "البيانات غير صحيحة");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const before = await tx.designAsset.findUnique({ where: { id: input.id }, select: { title: true, tags: true, archivedAt: true } });
    if (!before) throw new AppError("NOT_FOUND", "التصميم مش موجود");
    const data: Prisma.DesignAssetUpdateInput = {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (input.title !== undefined && input.title !== before.title) {
      data.title = input.title;
      changes.title = { from: before.title, to: input.title };
    }
    if (input.tags !== undefined) {
      const tags = [...new Set(input.tags)];
      if (tags.join("|") !== before.tags.join("|")) {
        data.tags = tags;
        changes.tags = { from: before.tags, to: tags };
      }
    }
    if (input.archived !== undefined && input.archived !== (before.archivedAt !== null)) {
      data.archivedAt = input.archived ? new Date() : null;
      data.archivedBy = input.archived ? { connect: { id: actor.id } } : { disconnect: true };
      changes.archived = { from: before.archivedAt !== null, to: input.archived };
    }
    if (Object.keys(changes).length === 0) return { changed: false };
    await tx.designAsset.update({ where: { id: input.id }, data });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.DESIGN_UPDATED, entityType: "DesignAsset", entityId: input.id, metadata: { changes } as Prisma.InputJsonValue });
    return { changed: true };
  });
}

/**
 * Whether the actor may open this file. Hidden and unknown files look the
 * same (false → NOT_FOUND).
 */
export async function canAccessDesign(db: DbClient, actor: Actor, designId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(designId)) return false;
  if (canUseArchive(actor)) return (await db.designAsset.count({ where: { id: designId } })) > 0;
  if (hasPermission(actor, "orders:view")) {
    const viaOrder = await db.orderDesignLink.count({ where: { designAssetId: designId, order: orderScope(actor) } });
    if (viaOrder > 0) return true;
  }
  // Department members: a design of an item they can see (department + work type).
  const grants = await departmentGrants(db, actor);
  for (const g of grants) {
    const n = await db.orderDesignLink.count({
      where: {
        designAssetId: designId,
        OR: [
          { orderGroup: { departmentId: g.departmentId, ...(g.workTypes.length > 0 ? { serviceType: { in: g.workTypes } } : {}), order: { archivedAt: null, ...(g.includeHidden ? {} : { hiddenFromDepartments: false }) } } },
          // Order-level attachments of an order the department works on.
          ...(g.workTypes.length === 0 ? [{ orderGroupId: null, order: { archivedAt: null, ...(g.includeHidden ? {} : { hiddenFromDepartments: false }), groups: { some: { departmentId: g.departmentId } } } }] : []),
        ],
      },
    });
    if (n > 0) return true;
  }
  return false;
}

/** The file of a design, for the authorized file route. */
export async function readDesignFile(db: DbClient, actor: Actor, designId: string): Promise<{ bytes: Buffer; mimeType: string; name: string }> {
  if (!(await canAccessDesign(db, actor, designId))) throw new AppError("NOT_FOUND", "الملف مش موجود");
  const row = await db.designAsset.findUniqueOrThrow({ where: { id: designId }, select: { storageKey: true, mimeType: true, originalName: true } });
  return { bytes: await readStoredFile(row.storageKey), mimeType: row.mimeType, name: row.originalName };
}

/** Designs by id (to show the ones picked in a form). Archive users only. */
export async function getDesignsByIds(db: DbClient, actor: Actor, ids: string[]): Promise<DesignView[]> {
  assertArchive(actor);
  const valid = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 100);
  if (valid.length === 0) return [];
  const rows = await db.designAsset.findMany({ where: { id: { in: valid } }, select: DESIGN_SELECT });
  const byId = new Map(rows.map((r) => [r.id, toView(r)]));
  return valid.map((id) => byId.get(id)).filter((d): d is DesignView => Boolean(d));
}

/** Where a design was used (archive history), limited to orders the actor may see. */
export async function designHistory(db: DbClient, actor: Actor, designId: string) {
  assertArchive(actor);
  if (!hasPermission(actor, "orders:view")) return [];
  const links = await db.orderDesignLink.findMany({
    where: { designAssetId: designId, order: orderScope(actor) },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { createdAt: true, order: { select: { id: true, number: true, title: true, customer: { select: { name: true } } } }, orderGroup: { select: { position: true, name: true } } },
  });
  return links.map((l) => ({ at: l.createdAt, orderId: l.order.id, number: l.order.number, title: l.order.title, customerName: l.order.customer.name, item: l.orderGroup ? (l.orderGroup.name ?? `البند ${l.orderGroup.position}`) : null }));
}
