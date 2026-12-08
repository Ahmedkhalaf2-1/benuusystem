import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { normalizeDigits } from "@/lib/numbers";
import { MAX_UPLOAD_BYTES, sniffFileType, storeFile } from "@/server/storage/file-storage";
import { isServiceType, SERVICE_CONFIG } from "@/lib/orders/services";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { itemInGrant, requireDepartment } from "./department-access";
import { canAccessOrder } from "./order-access";

/**
 * Production workflows («مراحل الإنتاج»).
 *
 *  - One TEMPLATE per service (settings). Each order item gets its OWN copy of
 *    the template's active stages when it is created; editing a template later
 *    never changes existing items (their history stays exactly as recorded).
 *  - Each stage: PENDING → IN_PROGRESS → COMPLETED, with who / when, notes,
 *    photos, and a status history. Reopening a completed stage needs
 *    "production:correct".
 *  - Stages marked «قبل الإنتاج» must be completed before production (or, for
 *    items without a production step, «جاهز») can be recorded on the item.
 *  - Department members update the stages of their own items (membership with
 *    «يسجّل إنتاج», and work type) — the same rule as production.
 *  - Older items (before Phase 2) have no stages and keep the older rules.
 */

export const STAGE_STATUS = ["PENDING", "IN_PROGRESS", "COMPLETED"] as const;
export type StageStatus = (typeof STAGE_STATUS)[number];
export const STAGE_STATUS_LABELS: Record<StageStatus, string> = { PENDING: "لسه", IN_PROGRESS: "شغالة", COMPLETED: "خلصت" };

/** Copies the active template stages to items that have none yet (new items). */
export async function createItemWorkflows(tx: DbTransaction, orderId: string) {
  const items = await tx.orderGroup.findMany({
    where: { orderId, serviceType: { not: null }, workflow: { none: {} } },
    select: { id: true, serviceType: true, specs: true, _count: { select: { dependents: true } } },
  });
  for (const item of items) {
    if (!item.specs || !isServiceType(item.serviceType)) continue;
    const template = await tx.workflowTemplate.findUnique({ where: { serviceType: item.serviceType }, include: { stages: { where: { isActive: true }, orderBy: { position: "asc" } } } });
    if (!template || !template.isActive) continue;
    const stages = template.stages.filter((s) => !s.onlyWithDependents || item._count.dependents > 0);
    if (stages.length === 0) continue;
    await tx.itemWorkflowStage.createMany({
      data: stages.map((s, i) => ({ orderGroupId: item.id, templateStageId: s.id, code: s.code, label: s.label, position: i + 1, beforeProduction: s.beforeProduction })),
    });
  }
}

/** Stages that block production on an item (before-production stages not completed). */
export async function pendingGates(db: DbClient, orderGroupId: string): Promise<string[]> {
  const rows = await db.itemWorkflowStage.findMany({ where: { orderGroupId, beforeProduction: true, status: { not: "COMPLETED" } }, orderBy: { position: "asc" }, select: { label: true } });
  return rows.map((r) => r.label);
}

/** Throws a clear error when preparatory stages are still open. */
export async function assertGatesDone(db: DbClient, orderGroupId: string) {
  const open = await pendingGates(db, orderGroupId);
  if (open.length > 0) {
    throw new AppError("VALIDATION_ERROR", `لسه مراحل التجهيز مخلصتش: ${open.join("، ")}`, { fieldErrors: { workflow: [`خلّص الأول: ${open.join("، ")}`] } });
  }
}

const stageActionSchema = z.object({
  stageId: z.uuid(),
  action: z.enum(["start", "complete", "reopen"]),
  expectedVersion: z.number().int().min(0),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
  attachmentIds: z.array(z.uuid()).max(10).optional(),
});

/**
 * Moves one stage. `scope`: from a department view (membership + work type).
 * Optimistic: a stale screen (version changed) is refused, not overwritten.
 */
export async function changeStage(db: PrismaClient, actor: Actor, payload: unknown, scope?: { departmentId: string }) {
  const parsed = stageActionSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "البيانات المرسلة غير صحيحة");
  const input = parsed.data;
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  if (input.action === "reopen") assertPermission(actor, "production:correct");

  return db.$transaction(async (tx) => {
    const stage = await tx.itemWorkflowStage.findUnique({ where: { id: input.stageId }, include: { orderGroup: { select: { id: true, orderId: true, departmentId: true, serviceType: true, order: { select: { status: true, archivedAt: true, hiddenFromDepartments: true } } } } } });
    if (!stage || stage.orderGroup.order.archivedAt) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    if (scope) {
      const grant = await requireDepartment(tx, actor, scope.departmentId, "record");
      if (!itemInGrant(stage.orderGroup, grant) || (stage.orderGroup.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    } else if (!(await canAccessOrder(tx, actor, stage.orderGroup.orderId))) {
      throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    }
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${stage.orderGroup.orderId}::uuid FOR UPDATE`;
    if (stage.orderGroup.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
    const fresh = await tx.itemWorkflowStage.findUniqueOrThrow({ where: { id: stage.id } });
    if (fresh.version !== input.expectedVersion) throw new AppError("CONFLICT", "المرحلة اتغيرت من حد تاني — افتح الصفحة من جديد");
    const from = fresh.status as StageStatus;
    const to: StageStatus = input.action === "start" ? "IN_PROGRESS" : input.action === "complete" ? "COMPLETED" : "IN_PROGRESS";
    if (input.action === "start" && from !== "PENDING") throw new AppError("CONFLICT", "المرحلة بدأت بالفعل");
    if (input.action === "complete" && from === "COMPLETED") throw new AppError("CONFLICT", "المرحلة خلصت بالفعل");
    if (input.action === "reopen" && from !== "COMPLETED") throw new AppError("CONFLICT", "المرحلة مش خالصة");
    if (input.attachmentIds?.length) {
      const found = await tx.designAsset.count({ where: { id: { in: input.attachmentIds } } });
      if (found !== input.attachmentIds.length) throw new AppError("VALIDATION_ERROR", "في صورة مش موجودة");
    }
    const now = new Date();
    await tx.itemWorkflowStage.update({
      where: { id: stage.id },
      data: {
        status: to,
        version: { increment: 1 },
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.attachmentIds ? { attachmentIds: [...new Set([...fresh.attachmentIds, ...input.attachmentIds])] } : {}),
        ...(to === "IN_PROGRESS" && !fresh.startedAt ? { startedAt: now, startedById: actor.id } : {}),
        ...(to === "COMPLETED" ? { completedAt: now, completedById: actor.id, ...(fresh.startedAt ? {} : { startedAt: now, startedById: actor.id }) } : {}),
        ...(input.action === "reopen" ? { completedAt: null, completedById: null } : {}),
      },
    });
    await tx.itemWorkflowEvent.create({ data: { stageId: stage.id, fromStatus: from, toStatus: to, notes: input.notes ?? null, byId: actor.id } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.WORKFLOW_STAGE_CHANGED, entityType: "ItemWorkflowStage", entityId: stage.id, metadata: { orderId: stage.orderGroup.orderId, orderGroupId: stage.orderGroup.id, stage: stage.code, from, to, ...(scope ? { departmentId: scope.departmentId, via: "department" } : {}) } });
    return { status: to };
  });
}

const advanceSchema = z.object({
  stageId: z.uuid(),
  expectedVersion: z.number().int().min(0),
  /** Also mark the chosen stage itself as finished (the last stage of the timeline). */
  complete: z.boolean().default(false),
  notes: z.string().trim().max(500).optional().transform((v) => v || undefined),
  /** The user saw the missing-material warning and chose to continue. */
  confirmMissingMaterial: z.boolean().default(false),
});

export type MissingMaterial = { productId: string; name: string; unit: string; size: string; missing: string };
export type AdvanceResult = { changed: number; needsConfirmation?: false } | { changed: 0; needsConfirmation: true; missing: MissingMaterial[] };

/**
 * «شريط المراحل»: jump an item's workflow to the stage it actually reached.
 *  - Forward: every earlier stage that isn't finished is completed (who / when
 *    recorded, one history event each) and the chosen stage becomes the current
 *    one («شغالة»), or finished when `complete`. Nothing is skipped silently:
 *    each stage gets its own event and audit entry.
 *  - Backward (choosing an earlier stage) reopens it and puts the later ones
 *    back to «لسه»; it needs «تصحيح الإنتاج» (production:correct).
 *  - Materials: when the item still needs material that is neither held for it
 *    nor free in the warehouse, nothing changes until the user confirms (or
 *    registers the purchase). Advancing never moves stock — consumption stays a
 *    separate, once-only record, so costs are never counted twice.
 * Optimistic: the chosen stage's version must match the screen.
 */
export async function advanceToStage(db: PrismaClient, actor: Actor, payload: unknown, scope?: { departmentId: string }): Promise<AdvanceResult> {
  const parsed = advanceSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", "البيانات المرسلة غير صحيحة");
  const input = parsed.data;
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");

  return db.$transaction(async (tx) => {
    const stage = await tx.itemWorkflowStage.findUnique({ where: { id: input.stageId }, include: { orderGroup: { select: { id: true, orderId: true, departmentId: true, serviceType: true, order: { select: { status: true, archivedAt: true, hiddenFromDepartments: true } } } } } });
    if (!stage || stage.orderGroup.order.archivedAt) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    if (scope) {
      const grant = await requireDepartment(tx, actor, scope.departmentId, "record");
      if (!itemInGrant(stage.orderGroup, grant) || (stage.orderGroup.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    } else if (!(await canAccessOrder(tx, actor, stage.orderGroup.orderId))) {
      throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
    }
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${stage.orderGroup.orderId}::uuid FOR UPDATE`;
    if (stage.orderGroup.order.status === "CANCELLED") throw new AppError("CONFLICT", "الأوردر ملغي");
    const all = await tx.itemWorkflowStage.findMany({ where: { orderGroupId: stage.orderGroupId }, orderBy: { position: "asc" } });
    const target = all.find((x) => x.id === stage.id)!;
    if (target.version !== input.expectedVersion) throw new AppError("CONFLICT", "المرحلة اتغيرت من حد تاني — افتح الصفحة من جديد");
    const current = all.find((x) => x.status !== "COMPLETED");
    const backward = target.status === "COMPLETED" || (current !== undefined && target.position < current.position);
    if (backward) assertPermission(actor, "production:correct");

    if (!backward && !input.confirmMissingMaterial) {
      const missing = await missingMaterials(tx, stage.orderGroupId);
      if (missing.length > 0) return { changed: 0, needsConfirmation: true, missing };
    }

    const now = new Date();
    let changed = 0;
    const move = async (row: (typeof all)[number], to: StageStatus) => {
      const from = row.status as StageStatus;
      if (from === to) return;
      await tx.itemWorkflowStage.update({
        where: { id: row.id },
        data: {
          status: to,
          version: { increment: 1 },
          ...(row.id === target.id && input.notes ? { notes: input.notes } : {}),
          ...(to !== "PENDING" && !row.startedAt ? { startedAt: now, startedById: actor.id } : {}),
          ...(to === "COMPLETED" ? { completedAt: now, completedById: actor.id } : { completedAt: null, completedById: null }),
        },
      });
      await tx.itemWorkflowEvent.create({ data: { stageId: row.id, fromStatus: from, toStatus: to, notes: row.id === target.id ? (input.notes ?? null) : "اتقفلت مع التقدّم لمرحلة بعدها", byId: actor.id } });
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.WORKFLOW_STAGE_CHANGED, entityType: "ItemWorkflowStage", entityId: row.id, metadata: { orderId: stage.orderGroup.orderId, orderGroupId: stage.orderGroupId, stage: row.code, from, to, via: "timeline", targetStage: target.code, departmentId: stage.orderGroup.departmentId, ...(input.confirmMissingMaterial ? { confirmedMissingMaterial: true } : {}) } });
      changed++;
    };
    for (const row of all) {
      if (row.position < target.position) await move(row, "COMPLETED");
      else if (row.id === target.id) await move(row, input.complete ? "COMPLETED" : "IN_PROGRESS");
      else if (backward) await move(row, "PENDING");
    }
    return { changed };
  });
}

/** Material an item still needs that is neither held for it nor free in stock. */
export async function missingMaterials(db: DbClient, orderGroupId: string): Promise<MissingMaterial[]> {
  const reqs = await db.materialRequirement.findMany({
    where: { orderGroupId, status: "OPEN" },
    include: { product: { select: { id: true, name: true, unit: true, balances: { select: { sizeLabel: true, onHand: true, reserved: true } } } }, movements: { select: { quantity: true, type: true } } },
  });
  const out: MissingMaterial[] = [];
  for (const r of reqs) {
    const k = (v: { toString(): string }) => Math.round(Number(v.toString()) * 1000);
    const consumed = -r.movements.filter((m) => ["CONSUMPTION", "POS_SALE", "REVERSAL", "RETURN"].includes(m.type)).reduce((sum, m) => sum + k(m.quantity), 0);
    const need = k(r.required) - consumed - k(r.reserved);
    if (need <= 0) continue;
    const b = r.product.balances.find((x) => x.sizeLabel === r.sizeLabel);
    const free = b ? k(b.onHand) - k(b.reserved) : 0;
    if (free >= need) continue;
    out.push({ productId: r.product.id, name: r.product.name, unit: r.product.unit, size: r.sizeLabel, missing: ((need - Math.max(0, free)) / 1000).toString() });
  }
  return out;
}

/**
 * «صورة للمرحلة»: one photo or PDF attached to a production stage by whoever
 * may move that stage (same access rule as changeStage). The file is stored
 * like any design (validated by magic bytes, ≤ 8 MB, private) and linked to
 * the order item, so everyone who can see the item can see the photo.
 */
export async function attachStagePhoto(db: PrismaClient, actor: Actor, stageId: string, file: { bytes: Uint8Array; name: string }, scope?: { departmentId: string }) {
  if (!z.uuid().safeParse(stageId).success) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
  if (scope) await requireDepartment(db, actor, scope.departmentId, "record");
  else assertPermission(actor, "production:record");
  if (file.bytes.byteLength === 0) throw new AppError("VALIDATION_ERROR", "الملف فاضي", { fieldErrors: { file: ["الملف فاضي"] } });
  if (file.bytes.byteLength > MAX_UPLOAD_BYTES) throw new AppError("VALIDATION_ERROR", "الملف أكبر من 8 ميجا", { fieldErrors: { file: ["الملف أكبر من 8 ميجا"] } });
  const type = sniffFileType(file.bytes);
  if (!type) throw new AppError("VALIDATION_ERROR", "نوع الملف مش مسموح — صور (PNG / JPG / WEBP / GIF) أو PDF بس", { fieldErrors: { file: ["نوع الملف مش مسموح"] } });
  const stage = await db.itemWorkflowStage.findUnique({ where: { id: stageId }, include: { orderGroup: { select: { id: true, orderId: true, departmentId: true, serviceType: true, order: { select: { customerId: true, archivedAt: true, hiddenFromDepartments: true } } } } } });
  if (!stage || stage.orderGroup.order.archivedAt) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
  if (scope) {
    const grant = await requireDepartment(db, actor, scope.departmentId, "record");
    if (!itemInGrant(stage.orderGroup, grant) || (stage.orderGroup.order.hiddenFromDepartments && !grant.includeHidden)) throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
  } else if (!(await canAccessOrder(db, actor, stage.orderGroup.orderId))) {
    throw new AppError("NOT_FOUND", "المرحلة مش موجودة");
  }
  if (stage.attachmentIds.length >= 10) throw new AppError("VALIDATION_ERROR", "أقصى حاجة 10 صور للمرحلة");
  const originalName = normalizeDigits(file.name || "file").replace(/[\u0000-\u001f/\\]/g, "").slice(0, 200) || "file";
  const stored = await storeFile(file.bytes, type);
  return db.$transaction(async (tx) => {
    const asset = await tx.designAsset.create({
      data: {
        title: `${stage.label} — ${originalName.replace(/\.[a-z0-9]{1,5}$/i, "")}`.slice(0, 120),
        kind: "ATTACHMENT",
        customerId: stage.orderGroup.order.customerId,
        storageKey: stored.key,
        sha256: stored.sha256,
        mimeType: type.mime,
        sizeBytes: file.bytes.byteLength,
        originalName,
        uploadedById: actor.id,
      },
      select: { id: true },
    });
    await tx.orderDesignLink.create({ data: { orderId: stage.orderGroup.orderId, orderGroupId: stage.orderGroup.id, designAssetId: asset.id, position: 1000 + stage.attachmentIds.length, createdById: actor.id } });
    await tx.itemWorkflowStage.update({ where: { id: stage.id }, data: { attachmentIds: { push: asset.id }, version: { increment: 1 } } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.DESIGN_UPLOADED, entityType: "DesignAsset", entityId: asset.id, metadata: { stageId: stage.id, stage: stage.code, orderId: stage.orderGroup.orderId, orderGroupId: stage.orderGroup.id, mimeType: type.mime, sizeBytes: file.bytes.byteLength, sha256: stored.sha256, ...(scope ? { departmentId: scope.departmentId, via: "department" } : {}) } });
    return { id: asset.id };
  });
}

export type ItemWorkflowView = {
  orderGroupId: string;
  stages: {
    id: string;
    code: string;
    label: string;
    position: number;
    beforeProduction: boolean;
    status: StageStatus;
    startedAt: Date | null;
    startedBy: string | null;
    completedAt: Date | null;
    completedBy: string | null;
    notes: string | null;
    attachmentIds: string[];
    version: number;
    history: { from: string; to: string; at: Date; by: string; notes: string | null }[];
  }[];
  /** Before-production stages still open (production is blocked while non-empty). */
  blocking: string[];
  /** The next stage to act on (first not completed), or null when all are done. */
  next: string | null;
};

/** Workflows of the given items (callers check access to the items first). */
export async function itemWorkflows(db: DbClient, orderGroupIds: string[]): Promise<Map<string, ItemWorkflowView>> {
  const rows = await db.itemWorkflowStage.findMany({
    where: { orderGroupId: { in: orderGroupIds } },
    orderBy: [{ orderGroupId: "asc" }, { position: "asc" }],
    include: { startedBy: { select: { name: true } }, completedBy: { select: { name: true } }, events: { orderBy: { createdAt: "asc" }, include: { by: { select: { name: true } } } } },
  });
  const out = new Map<string, ItemWorkflowView>();
  for (const r of rows) {
    const v = out.get(r.orderGroupId) ?? { orderGroupId: r.orderGroupId, stages: [], blocking: [], next: null };
    v.stages.push({
      id: r.id,
      code: r.code,
      label: r.label,
      position: r.position,
      beforeProduction: r.beforeProduction,
      status: r.status as StageStatus,
      startedAt: r.startedAt,
      startedBy: r.startedBy?.name ?? null,
      completedAt: r.completedAt,
      completedBy: r.completedBy?.name ?? null,
      notes: r.notes,
      attachmentIds: r.attachmentIds,
      version: r.version,
      history: r.events.map((e) => ({ from: e.fromStatus, to: e.toStatus, at: e.createdAt, by: e.by.name, notes: e.notes })),
    });
    if (r.beforeProduction && r.status !== "COMPLETED") v.blocking.push(r.label);
    if (!v.next && r.status !== "COMPLETED") v.next = r.label;
    out.set(r.orderGroupId, v);
  }
  return out;
}

// ───────────────────────────── Templates (settings) ─────────────────────────────

export async function listTemplates(db: DbClient, actor: Actor) {
  assertPermission(actor, "workflows:configure");
  const rows = await db.workflowTemplate.findMany({ include: { stages: { orderBy: { position: "asc" } } }, orderBy: { serviceType: "asc" } });
  return rows
    .filter((t) => isServiceType(t.serviceType))
    .map((t) => ({ ...t, serviceLabel: SERVICE_CONFIG[t.serviceType as keyof typeof SERVICE_CONFIG].label }));
}

const stageEditSchema = z.object({
  id: z.uuid().optional(),
  label: z.string({ error: "اكتب اسم المرحلة" }).trim().min(1, "اكتب اسم المرحلة").max(80),
  isActive: z.boolean(),
  beforeProduction: z.boolean(),
  onlyWithDependents: z.boolean().default(false),
});
const templateEditSchema = z.object({ templateId: z.uuid(), stages: z.array(stageEditSchema).min(1, "لازم مرحلة واحدة على الأقل").max(30) });

/**
 * Saves a template's stages in the given order (rename, (de)activate,
 * reorder, add). Stages are never deleted (deactivated instead), so items
 * created from them keep a valid reference. Existing items are NOT changed.
 */
export async function saveTemplate(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "workflows:configure");
  const parsed = templateEditSchema.safeParse(payload);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "البيانات غير صحيحة");
  const input = parsed.data;
  return db.$transaction(async (tx) => {
    const t = await tx.workflowTemplate.findUnique({ where: { id: input.templateId }, include: { stages: true } });
    if (!t) throw new AppError("NOT_FOUND", "القالب مش موجود");
    const ids = new Set(t.stages.map((s) => s.id));
    const kept = new Set(input.stages.filter((s) => s.id).map((s) => s.id!));
    if ([...kept].some((id) => !ids.has(id))) throw new AppError("VALIDATION_ERROR", "مرحلة مش تبع القالب ده");
    // Stages missing from the submission are deactivated (never deleted) and go last.
    const omitted = t.stages.filter((s) => !kept.has(s.id));
    for (const s of t.stages) await tx.workflowTemplateStage.update({ where: { id: s.id }, data: { position: s.position + 1000 } });
    let pos = 0;
    for (const s of input.stages) {
      pos += 1;
      if (s.id) await tx.workflowTemplateStage.update({ where: { id: s.id }, data: { label: s.label, isActive: s.isActive, beforeProduction: s.beforeProduction, onlyWithDependents: s.onlyWithDependents, position: pos } });
      else await tx.workflowTemplateStage.create({ data: { templateId: t.id, code: `S${Date.now().toString(36).toUpperCase()}${pos}`, label: s.label, isActive: s.isActive, beforeProduction: s.beforeProduction, onlyWithDependents: s.onlyWithDependents, position: pos } });
    }
    for (const s of omitted) {
      pos += 1;
      await tx.workflowTemplateStage.update({ where: { id: s.id }, data: { isActive: false, position: pos } });
    }
    await tx.workflowTemplate.update({ where: { id: t.id }, data: { updatedAt: new Date() } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.WORKFLOW_TEMPLATE_UPDATED, entityType: "WorkflowTemplate", entityId: t.id, metadata: { serviceType: t.serviceType, stages: input.stages.map((s) => ({ label: s.label, isActive: s.isActive, beforeProduction: s.beforeProduction })) } });
    return { changed: true };
  });
}

/** Whether the actor may see workflow details of the order's items (order page). */
export function canSeeWorkflows(actor: Actor) {
  return hasPermission(actor, "production:view");
}
