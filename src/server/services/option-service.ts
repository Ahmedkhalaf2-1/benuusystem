import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { assertPermission, hasPermission, isOwner } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { OPTION_CATEGORIES, OPTION_CATEGORY_CONFIG, isOptionCategory, normalizeOptionLabel, type OptionCategory, type OptionView } from "@/lib/options/categories";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";

/**
 * Configurable choices of the dynamic item forms («الاختيارات»).
 *
 * - Reading the ACTIVE options needs one of the order permissions (the forms)
 *   or "options:manage" (settings, which also lists inactive ones).
 * - «+» from the order form: "options:add" (and the category must allow it).
 * - Renaming / (de)activating / reordering: "options:manage".
 * - Duplicates (same category + parent + normalized label) are refused, also
 *   under concurrency (unique index): the existing option is returned to «+».
 * - Options are never deleted. Orders store label snapshots, so a rename or a
 *   deactivation never changes an existing order.
 */

const SOURCE = "web:options";

const OPTION_SELECT = { id: true, category: true, code: true, labelAr: true, labelEn: true, parentId: true, isActive: true, sortOrder: true } as const;

function toView(row: { id: string; category: string; code: string; labelAr: string; labelEn: string | null; parentId: string | null; isActive: boolean; sortOrder: number }): OptionView {
  return { ...row, category: row.category as OptionCategory };
}

function canReadOptions(actor: Actor): boolean {
  return isOwner(actor) || hasPermission(actor, "orders:create") || hasPermission(actor, "orders:edit") || hasPermission(actor, "options:manage") || hasPermission(actor, "orders:view");
}

/** Options for the forms: active only (settings: `includeInactive` with options:manage). */
export async function listOptions(db: DbClient, actor: Actor, opts: { includeInactive?: boolean; categories?: OptionCategory[] } = {}): Promise<OptionView[]> {
  if (!canReadOptions(actor)) throw new AppError("FORBIDDEN");
  if (opts.includeInactive) assertPermission(actor, "options:manage");
  const rows = await db.optionValue.findMany({
    where: { ...(opts.includeInactive ? {} : { isActive: true }), ...(opts.categories ? { category: { in: opts.categories } } : {}) },
    orderBy: [{ category: "asc" }, { sortOrder: "asc" }, { labelAr: "asc" }],
    select: OPTION_SELECT,
  });
  return rows.filter((r) => isOptionCategory(r.category)).map(toView);
}

const labelSchema = z.string({ error: "اكتب الاسم" }).trim().min(1, "اكتب الاسم").max(80, "الاسم طويل جدًا");
const labelEnSchema = z
  .string()
  .trim()
  .max(80, "الاسم طويل جدًا")
  .optional()
  .nullable()
  .transform((v) => (v ? v : null));

const createSchema = z.object({
  category: z.enum(OPTION_CATEGORIES, { error: "النوع مش معروف" }),
  labelAr: labelSchema,
  labelEn: labelEnSchema,
  parentId: z.uuid().optional().nullable().transform((v) => v ?? null),
});

function fieldError(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

/** The parent must be an ACTIVE option of the category's declared parent category. */
async function checkParent(db: DbClient, category: OptionCategory, parentId: string | null) {
  if (!parentId) return;
  const parentCategory = OPTION_CATEGORY_CONFIG[category].parentCategory;
  if (!parentCategory) fieldError("parentId", "الاختيار ده مالوش أب");
  const parent = await db.optionValue.findUnique({ where: { id: parentId }, select: { category: true, isActive: true } });
  if (!parent || parent.category !== parentCategory || !parent.isActive) fieldError("parentId", "الاختيار الأب مش صحيح");
}

async function findDuplicate(db: DbClient, category: string, parentId: string | null, normalized: string, exceptId?: string) {
  return db.optionValue.findFirst({
    where: { category, parentId, normalizedLabel: normalized, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: OPTION_SELECT,
  });
}

export type CreateOptionResult = { option: OptionView; created: boolean };

/**
 * Adds an option. `source: "inline"` is the «+» of the order form ("options:add";
 * a duplicate returns the existing ACTIVE option instead of an error, so the
 * employee just gets it selected). `source: "settings"` needs "options:manage"
 * and reports duplicates as errors.
 */
export async function createOption(db: PrismaClient, actor: Actor, payload: unknown, source: "inline" | "settings" = "inline"): Promise<CreateOptionResult> {
  assertPermission(actor, source === "settings" ? "options:manage" : "options:add");
  const parsed = createSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    fieldError(String(issue.path[0] ?? "labelAr"), issue.message);
  }
  const input = parsed.data;
  if (source === "inline" && !OPTION_CATEGORY_CONFIG[input.category].inlineAdd) throw new AppError("FORBIDDEN", "الاختيارات دي بتتضاف من الإعدادات بس");
  const normalized = normalizeOptionLabel(input.labelAr);
  if (!normalized) fieldError("labelAr", "اكتب الاسم");

  const existing = async (): Promise<CreateOptionResult | null> => {
    const dup = await findDuplicate(db, input.category, input.parentId, normalized);
    if (!dup) return null;
    if (source === "inline" && dup.isActive) return { option: toView(dup), created: false };
    fieldError("labelAr", dup.isActive ? `«${dup.labelAr}» موجود بالفعل` : `«${dup.labelAr}» موجود بس متوقف — رجّعه من الإعدادات`);
  };
  const before = await existing();
  if (before) return before;

  try {
    return await db.$transaction(async (tx) => {
      await checkParent(tx, input.category, input.parentId);
      const last = await tx.optionValue.aggregate({ where: { category: input.category }, _max: { sortOrder: true } });
      const row = await tx.optionValue.create({
        data: {
          category: input.category,
          code: `C_${randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`,
          labelAr: input.labelAr,
          labelEn: input.labelEn,
          normalizedLabel: normalized,
          parentId: input.parentId,
          sortOrder: (last._max.sortOrder ?? 0) + 1,
          createdById: actor.id,
        },
        select: OPTION_SELECT,
      });
      await recordAudit(tx, {
        userId: actor.id,
        action: AUDIT_ACTIONS.OPTION_CREATED,
        entityType: "OptionValue",
        entityId: row.id,
        metadata: { category: input.category, labelAr: input.labelAr, labelEn: input.labelEn, parentId: input.parentId, source: source === "inline" ? "web:order-form" : SOURCE },
      });
      return { option: toView(row), created: true };
    });
  } catch (error) {
    // Two people added the same option at the same moment: one row wins.
    if (isUniqueViolation(error)) {
      const winner = await existing();
      if (winner) return winner;
    }
    throw error;
  }
}

const updateSchema = z.object({
  id: z.uuid(),
  labelAr: labelSchema.optional(),
  labelEn: labelEnSchema,
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

/** Rename / (de)activate / reorder. Saved orders keep their label snapshots. */
export async function updateOption(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ changed: boolean }> {
  assertPermission(actor, "options:manage");
  const parsed = updateSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    fieldError(String(issue.path[0] ?? "labelAr"), issue.message);
  }
  const input = parsed.data;
  try {
    return await db.$transaction(async (tx) => {
      const before = await tx.optionValue.findUnique({ where: { id: input.id }, select: { ...OPTION_SELECT, normalizedLabel: true } });
      if (!before) throw new AppError("NOT_FOUND", "الاختيار مش موجود");
      const data: { labelAr?: string; labelEn?: string | null; normalizedLabel?: string; isActive?: boolean; sortOrder?: number } = {};
      if (input.labelAr !== undefined && input.labelAr !== before.labelAr) {
        const normalized = normalizeOptionLabel(input.labelAr);
        const dup = await findDuplicate(tx, before.category, before.parentId, normalized, before.id);
        if (dup) fieldError("labelAr", `«${dup.labelAr}» موجود بالفعل`);
        // Stock is kept per size label: renaming a size that products are stored by would orphan their balances.
        if (before.category === "SIZE" && (await tx.productPreset.count({ where: { sizes: { has: before.labelAr } } })) > 0) {
          fieldError("labelAr", "المقاس ده مستخدم في منتجات المخزن — ضيف مقاس جديد وأوقف القديم بدل تغيير اسمه");
        }
        data.labelAr = input.labelAr;
        data.normalizedLabel = normalized;
      }
      if (payload && typeof payload === "object" && "labelEn" in payload && input.labelEn !== before.labelEn) data.labelEn = input.labelEn;
      if (input.isActive !== undefined && input.isActive !== before.isActive) data.isActive = input.isActive;
      if (input.sortOrder !== undefined && input.sortOrder !== before.sortOrder) data.sortOrder = input.sortOrder;
      if (Object.keys(data).length === 0) return { changed: false };
      await tx.optionValue.update({ where: { id: input.id }, data });
      const changes = Object.fromEntries(
        Object.entries(data)
          .filter(([k]) => k !== "normalizedLabel")
          .map(([k, v]) => [k, { from: before[k as keyof typeof before], to: v }]),
      );
      await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.OPTION_UPDATED, entityType: "OptionValue", entityId: input.id, metadata: { category: before.category, changes, source: SOURCE } });
      return { changed: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) fieldError("labelAr", "الاسم ده موجود بالفعل");
    throw error;
  }
}

/** How many saved items use each option (settings: shows that renaming won't touch them). */
export async function optionUsage(db: DbClient, actor: Actor): Promise<Map<string, number>> {
  assertPermission(actor, "options:manage");
  const rows = await db.$queryRaw<{ id: string; n: number }[]>`
    SELECT v.id, count(*)::int AS n FROM order_groups g
      CROSS JOIN LATERAL jsonb_each(COALESCE(g.specs -> 'fields', '{}'::jsonb)) f(key, val)
      CROSS JOIN LATERAL (
        SELECT f.val -> 'value' ->> 'id' AS id WHERE f.val ->> 'type' = 'option'
        UNION ALL
        SELECT x ->> 'id' FROM jsonb_array_elements(CASE WHEN f.val ->> 'type' = 'options' THEN f.val -> 'values' ELSE '[]'::jsonb END) x
      ) v
      WHERE g.specs IS NOT NULL AND v.id IS NOT NULL
      GROUP BY v.id
    UNION ALL
    SELECT option_id::text, count(*)::int FROM order_item_placements GROUP BY option_id`;
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.id, (out.get(r.id) ?? 0) + r.n);
  return out;
}
