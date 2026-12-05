import type { Prisma } from "@/generated/prisma/client";
import type { DbTransaction } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { OPTION_CATEGORY_CONFIG } from "@/lib/options/categories";
import { isItemSpecs, legacyServiceType, SERVICE_CONFIG, type ItemSpecs, type ServiceType, type SpecOption, type SpecValue } from "@/lib/orders/services";
import type { CreateOrderInput } from "@/lib/validations/order";
import type { Actor } from "./actor";

/**
 * Multi-department invoice items: everything the browser can't be trusted
 * with is checked here against the database, inside the order transaction:
 *
 *  - every chosen option exists, belongs to the field's category, is active
 *    (or was already on this item — history is never forced to change), and
 *    respects its parent (e.g. a vinyl colour limited to one vinyl type);
 *  - placements are PLACEMENT options; products are active product records;
 *    designs exist and aren't archived (unless already linked); paper
 *    suppliers exist;
 *  - the item's department is the active department of the service's
 *    operational kind (an existing item may keep its department).
 *
 * The stored specs are SNAPSHOTS (id + code + labels), so renaming or
 * deactivating an option later never rewrites a saved order or invoice.
 */

type Group = CreateOrderInput["groups"][number];

/** What an existing item already had (edits may keep inactive / archived choices). */
export type PreviousItem = { optionIds: Set<string>; designIds: Set<string>; productId: string | null; departmentId: string | null };

export type ResolvedItem = {
  specs: ItemSpecs;
  placements: { optionId: string; label: string; labelEn: string | null; quantity: number | null; notes: string | null }[];
};

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [field]: [message] } });
}

/** Option ids referenced by stored specs (for edits). */
export function specOptionIds(specs: unknown): string[] {
  if (!isItemSpecs(specs)) return [];
  return Object.values(specs.fields).flatMap((v) => (v.type === "option" ? [v.value.id] : v.type === "options" ? v.values.map((o) => o.id) : []));
}

/**
 * Resolves every service item of an order (in place: sets `departmentId`).
 * Returns the resolved specs / placements by group index.
 */
export async function resolveServiceItems(
  tx: DbTransaction,
  groups: Group[],
  previous: Map<string, PreviousItem> = new Map(),
): Promise<Map<number, ResolvedItem>> {
  const out = new Map<number, ResolvedItem>();
  const service = groups.map((g) => (g.serviceType ? SERVICE_CONFIG[g.serviceType as ServiceType] : null));
  if (!service.some(Boolean)) return out;

  const optionIds = new Set<string>();
  const productIds = new Set<string>();
  groups.forEach((g, i) => {
    if (!service[i]) return;
    for (const raw of Object.values(g.spec)) for (const v of Array.isArray(raw) ? raw : [raw]) if (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v)) optionIds.add(v);
    for (const p of g.placements) optionIds.add(p.optionId);
    if (g.productPresetId) productIds.add(g.productPresetId);
    if (g.paperMaterial) productIds.add(g.paperMaterial.productId);
  });
  const [options, products, departments] = await Promise.all([
    tx.optionValue.findMany({ where: { id: { in: [...optionIds] } }, select: { id: true, category: true, code: true, labelAr: true, labelEn: true, parentId: true, isActive: true } }),
    tx.productPreset.findMany({ where: { id: { in: [...productIds] } }, select: { id: true, name: true, isActive: true, unit: true, sizes: true, materialKind: true, availability: true } }),
    tx.department.findMany({ where: { kind: { not: null } }, select: { id: true, kind: true, isActive: true } }),
  ]);
  const byId = new Map(options.map((o) => [o.id, o]));
  const productById = new Map(products.map((p) => [p.id, p]));

  groups.forEach((g, index) => {
    const cfg = service[index];
    if (!cfg) return;
    const prev = g.id ? previous.get(g.id) : undefined;
    const usable = (id: string, category: string, field: string, label: string) => {
      const o = byId.get(id);
      if (!o || o.category !== category) bad(`groups.${index}.${field}`, `${label}: الاختيار مش موجود`);
      if (!o.isActive && !prev?.optionIds.has(id)) bad(`groups.${index}.${field}`, `«${o.labelAr}» متوقف — اختار حاجة تانية`);
      return o;
    };
    const snap = (o: { id: string; code: string; labelAr: string; labelEn: string | null }): SpecOption => ({ id: o.id, code: o.code, label: o.labelAr, labelEn: o.labelEn });

    const fields: Record<string, SpecValue> = {};
    const chosenByCategory = new Map<string, Set<string>>();
    for (const field of cfg.fields) {
      const raw = g.spec[field.key];
      if (raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0)) continue;
      const path = `spec.${field.key}`;
      if (field.type === "option" || field.type === "options") {
        const ids = (Array.isArray(raw) ? raw : [raw]).map(String);
        const chosen = ids.map((id) => usable(id, field.category, path, field.label));
        chosenByCategory.set(field.category, new Set(chosen.map((o) => o.id)));
        fields[field.key] = field.type === "option" ? { type: "option", value: snap(chosen[0]!) } : { type: "options", values: chosen.map(snap) };
      } else if (field.type === "number") {
        fields[field.key] = { type: "number", value: Number(raw) };
      } else {
        const text = String(raw).trim();
        if (text) fields[field.key] = { type: "text", value: text };
      }
    }
    // Parent rule: an option limited to a parent needs that parent chosen on the same item.
    for (const field of cfg.fields) {
      if (field.type !== "option" && field.type !== "options") continue;
      const parentCategory = OPTION_CATEGORY_CONFIG[field.category].parentCategory;
      for (const id of chosenByCategory.get(field.category) ?? []) {
        const o = byId.get(id)!;
        if (!o.parentId) continue;
        if (!parentCategory || !chosenByCategory.get(parentCategory)?.has(o.parentId)) {
          const parent = byId.get(o.parentId);
          bad(`groups.${index}.spec.${field.key}`, `«${o.labelAr}» بيتاخد مع ${parent ? `«${parent.labelAr}»` : "نوع تاني"} بس`);
        }
      }
    }

    const specs: ItemSpecs = { v: 1, service: cfg.key, fields };
    if (cfg.productRef) {
      const p = g.productPresetId ? productById.get(g.productPresetId) : undefined;
      if (!p || (!p.isActive && prev?.productId !== p.id)) bad(`groups.${index}.productPresetId`, "المنتج ده مش موجود أو متوقف");
      // The item is sold in the product's own stock unit and sizes.
      if (g.saleUnit !== p.unit) bad(`groups.${index}.saleUnit`, `«${p.name}» بيتباع بالـ${p.unit === "PIECE" ? "قطعة" : p.unit} — غيّر الوحدة`);
      if (p.sizes.length > 0) {
        if (g.sizes.length === 0) bad(`groups.${index}.sizes`, `«${p.name}» بمقاسات — وزّع الكمية على المقاسات`);
        const off = g.sizes.filter((x) => !p.sizes.includes(x.label)).map((x) => x.label);
        if (off.length > 0) bad(`groups.${index}.sizes`, `مقاسات مش موجودة في «${p.name}»: ${off.join("، ")}`);
      } else if (g.sizes.length > 0) bad(`groups.${index}.sizes`, `«${p.name}» من غير مقاسات`);
      specs.product = { id: p.id, name: p.name };
    }
    if (cfg.material) {
      const m = g.paperMaterial ? productById.get(g.paperMaterial.productId) : undefined;
      if (!m || m.materialKind !== cfg.material || (!m.isActive && prev?.productId !== m.id)) bad(`groups.${index}.paperMaterial.productId`, `اختار خامة ${cfg.label} من المخزن`);
      specs.material = { id: m.id, name: m.name };
    }

    const placements = g.placements.map((p, i) => {
      const o = usable(p.optionId, "PLACEMENT", `placements.${i}.optionId`, "مكان الشغل");
      return { optionId: o.id, label: o.labelAr, labelEn: o.labelEn, quantity: p.quantity, notes: p.notes };
    });

    // Department: the active department of the service's operational kind.
    const dep = departments.find((d) => d.kind === cfg.department);
    // An existing item keeps its department while the service stays in the same operational department.
    const prevDep = prev?.departmentId ? departments.find((d) => d.id === prev.departmentId) : undefined;
    const keepPrev = Boolean(prev?.departmentId) && (!prevDep || prevDep.kind === cfg.department);
    if (g.departmentId) {
      const keep = keepPrev && prev?.departmentId === g.departmentId;
      if (!keep && (!dep || dep.id !== g.departmentId || !dep.isActive)) bad(`groups.${index}.departmentId`, "القسم مش مناسب لنوع الخدمة");
    } else if (keepPrev) {
      g.departmentId = prev!.departmentId;
    } else {
      if (!dep || !dep.isActive) bad(`groups.${index}.serviceType`, "القسم بتاع الخدمة دي متوقف — كلّم المدير");
      g.departmentId = dep.id;
    }
    out.set(index, { specs, placements });
  });
  return out;
}

/** Design archive files of an order / its items: must exist and not be archived (unless already linked). */
export async function checkDesignAssets(tx: DbTransaction, groups: Group[], attachmentIds: string[], alreadyLinked: Set<string> = new Set()) {
  const ids = new Set([...attachmentIds, ...groups.flatMap((g) => g.designAssetIds)]);
  if (ids.size === 0) return;
  const rows = await tx.designAsset.findMany({ where: { id: { in: [...ids] } }, select: { id: true, archivedAt: true } });
  const found = new Map(rows.map((r) => [r.id, r]));
  const check = (id: string, field: string) => {
    const r = found.get(id);
    if (!r || (r.archivedAt && !alreadyLinked.has(id))) bad(field, "التصميم ده مش موجود أو اتأرشف");
  };
  attachmentIds.forEach((id) => check(id, "attachmentIds"));
  groups.forEach((g, i) => g.designAssetIds.forEach((id) => check(id, `groups.${i}.designAssetIds`)));
}


/** The stored columns of an item's service: service type + specs (legacy items: derived work type, specs untouched). */
export function serviceColumns(group: Group, resolved: ResolvedItem | undefined): { serviceType: string | null; specs?: Prisma.InputJsonValue } {
  if (resolved) return { serviceType: resolved.specs.service, specs: resolved.specs as unknown as Prisma.InputJsonValue };
  return { serviceType: legacyServiceType({ workKind: group.workKind, variant: group.variant, operations: group.operations }) };
}

/** Replaces an item's placements, keeping the ids (and label snapshots) of placements that stay. */
export async function applyPlacements(tx: DbTransaction, groupId: string, placements: ResolvedItem["placements"]) {
  const current = await tx.orderItemPlacement.findMany({ where: { orderGroupId: groupId }, select: { id: true, optionId: true } });
  const wanted = new Set(placements.map((p) => p.optionId));
  const removed = current.filter((c) => !wanted.has(c.optionId));
  if (removed.length > 0) await tx.orderItemPlacement.deleteMany({ where: { id: { in: removed.map((r) => r.id) } } });
  const byOption = new Map(current.map((c) => [c.optionId, c]));
  for (const [i, p] of placements.entries()) {
    const existing = byOption.get(p.optionId);
    if (existing) await tx.orderItemPlacement.update({ where: { id: existing.id }, data: { position: i + 1, quantity: p.quantity, notes: p.notes } });
    else await tx.orderItemPlacement.create({ data: { orderGroupId: groupId, optionId: p.optionId, label: p.label, labelEn: p.labelEn, position: i + 1, quantity: p.quantity, notes: p.notes } });
  }
}

/** Replaces the design links of an order (groupId null) or of one item, keeping links that stay. */
export async function applyDesignLinks(tx: DbTransaction, actor: Actor, orderId: string, groupId: string | null, assetIds: string[]) {
  const current = await tx.orderDesignLink.findMany({ where: { orderId, orderGroupId: groupId }, select: { id: true, designAssetId: true } });
  const wanted = new Set(assetIds);
  const removed = current.filter((c) => !wanted.has(c.designAssetId));
  if (removed.length > 0) await tx.orderDesignLink.deleteMany({ where: { id: { in: removed.map((r) => r.id) } } });
  const have = new Map(current.map((c) => [c.designAssetId, c]));
  for (const [i, id] of assetIds.entries()) {
    const existing = have.get(id);
    if (existing) await tx.orderDesignLink.update({ where: { id: existing.id }, data: { position: i + 1 } });
    else await tx.orderDesignLink.create({ data: { orderId, orderGroupId: groupId, designAssetId: id, position: i + 1, createdById: actor.id } });
  }
}

/** Designs uploaded before the customer existed / without a customer now belong to the order's customer. */
export async function claimDesignsForCustomer(tx: DbTransaction, customerId: string, assetIds: string[]) {
  if (assetIds.length === 0) return;
  await tx.designAsset.updateMany({ where: { id: { in: assetIds }, customerId: null }, data: { customerId } });
}

/** A comparable key of an item's service data (spec ids/values, placements, designs, product). */
export function serviceKey(input: { serviceType: string | null; specs?: unknown; placements: { optionId: string; quantity: number | null; notes?: string | null }[]; designAssetIds: string[] }): string {
  const fields = isItemSpecs(input.specs)
    ? Object.entries(input.specs.fields)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v.type === "option" ? v.value.id : v.type === "options" ? v.values.map((o) => o.id).join("+") : String(v.value)}`)
    : [];
  const product = isItemSpecs(input.specs) ? `${input.specs.product?.id ?? ""}/${input.specs.material?.id ?? ""}` : "";
  return [input.serviceType ?? "", fields.join(","), product, input.placements.map((p) => `${p.optionId}:${p.quantity ?? ""}:${p.notes ?? ""}`).join(","), input.designAssetIds.join(",")].join("|");
}
