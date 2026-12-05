import { createHash } from "node:crypto";
import { hasPermission } from "@/lib/auth/permissions";
import type { DbTransaction } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { parseQuantity } from "@/lib/finance/usage";
import { isItemSpecs } from "@/lib/orders/services";
import type { CreateOrderInput } from "@/lib/validations/order";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { insertProcurement, requirementNumbers, syncRequirements, type DesiredRequirement } from "./inventory-service";
import { insertSupplier } from "./supplier-service";

/**
 * Orders ↔ inventory. Called inside the order's create / edit transaction,
 * after its items are written:
 *
 *  - every POS item (product sold as is) and paper item (material it is
 *    printed on) gets a MATERIAL REQUIREMENT; stock that is free is reserved
 *    for it at once. Requirements never move stock.
 *  - STOCK products must be fully available (the order is refused otherwise).
 *  - a paper item whose material isn't covered by stock gets a PURCHASE
 *    REQUEST for the shortfall from the supplier and price given with the item
 *    (a new supplier can be added inline by accounts allowed to manage
 *    suppliers). Without them, the order is refused: the shortfall is never
 *    hidden. Nothing becomes a supplier obligation until it is received.
 *  - cancelling the order cancels its requirements and releases reservations;
 *    stock already consumed stays consumed (physical reality).
 */

type Group = CreateOrderInput["groups"][number];

/** Deterministic UUID from text (the same order submission → the same purchase request key). */
function uuidFrom(text: string): string {
  const h = createHash("sha256").update(text).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** What each item of the order needs from inventory, from the STORED items (authoritative). */
async function desiredFor(tx: DbTransaction, orderId: string): Promise<DesiredRequirement[]> {
  const groups = await tx.orderGroup.findMany({
    where: { orderId },
    select: { id: true, name: true, position: true, quantity: true, specs: true, measuredQuantity: true, billableLengthMm: true, sizes: { select: { label: true, quantity: true } } },
  });
  const productIds = groups.flatMap((g) => (isItemSpecs(g.specs) ? [g.specs.product?.id, g.specs.material?.id].filter((x): x is string => Boolean(x)) : []));
  const products = new Map((await tx.productPreset.findMany({ where: { id: { in: productIds } }, select: { id: true, availability: true } })).map((p) => [p.id, p]));
  const out: DesiredRequirement[] = [];
  for (const g of groups) {
    if (!isItemSpecs(g.specs)) continue;
    const label = g.name ?? `البند ${g.position}`;
    if (g.specs.product) {
      const stockOnly = products.get(g.specs.product.id)?.availability === "STOCK";
      if (g.sizes.length > 0) {
        for (const s of g.sizes) out.push({ orderGroupId: g.id, productId: g.specs.product.id, sizeLabel: s.label, purpose: "PRODUCT", required: BigInt(s.quantity) * 1000n, stockOnly, label });
      } else {
        const measured = g.measuredQuantity ? parseQuantity(g.measuredQuantity.toString()) : null;
        out.push({ orderGroupId: g.id, productId: g.specs.product.id, sizeLabel: "", purpose: "PRODUCT", required: measured ?? BigInt(g.quantity) * 1000n, stockOnly, label });
      }
    }
    if (g.specs.material && g.billableLengthMm) {
      // Billed linear meters: mm are exact thousandths of a meter.
      out.push({ orderGroupId: g.id, productId: g.specs.material.id, sizeLabel: "", purpose: "MATERIAL", required: BigInt(g.billableLengthMm), stockOnly: false, label });
    }
  }
  return out;
}

/**
 * Syncs requirements / reservations with the order and buys paper shortfalls.
 * `groups` + `groupIds` (same order) carry the supplier / price typed with
 * each paper item; `submissionKey` makes the purchase requests idempotent.
 */
export async function applyOrderInventory(
  tx: DbTransaction,
  actor: Actor,
  orderId: string,
  opts: { groups: Group[]; groupIds: string[]; cancelled: boolean; submissionKey: string; orderNumber: number },
) {
  const result = await syncRequirements(tx, orderId, await desiredFor(tx, orderId), opts.cancelled);
  if (opts.cancelled) return;
  for (const [index, g] of opts.groups.entries()) {
    if (!g.paperMaterial) continue;
    const groupId = opts.groupIds[index]!;
    const entry = [...result.entries()].find(([k]) => k.startsWith(`${groupId}|${g.paperMaterial!.productId}|`));
    if (!entry) continue;
    const { requirementId, missing } = entry[1];
    if (missing <= 0n) continue;
    // Already being bought (an earlier purchase covers it)? Then only the rest.
    const toBuy = (await requirementNumbers(tx, [requirementId])).get(requirementId)!.toProcure;
    if (toBuy <= 0n) continue;
    const pm = g.paperMaterial;
    if (!pm.supplier || pm.unitCost === null) {
      throw new AppError("VALIDATION_ERROR", "خامة الورق مش كفاية في المخزن — اختار المورد واكتب سعر المتر عشان يتعمل طلب شراء", {
        fieldErrors: { [`groups.${index}.paperMaterial.supplier`]: [`ناقص ${Number(toBuy) / 1000} متر — اختار المورد وسعر المتر`] },
      });
    }
    if (!hasPermission(actor, "procurement:manage")) {
      throw new AppError("FORBIDDEN", "خامة الورق محتاجة طلب شراء — محتاج صلاحية «طلبات الشراء». كلّم المدير.");
    }
    let supplierId: string;
    if (pm.supplier.mode === "new") {
      // Inline «+ مورد جديد»: the existing supplier service (needs suppliers:manage).
      supplierId = (await insertSupplier(tx, actor, { name: pm.supplier.name, phone: pm.supplier.phone || undefined, notes: undefined })).id;
    } else {
      if (!(await tx.supplier.findUnique({ where: { id: pm.supplier.id }, select: { id: true } }))) {
        throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`groups.${index}.paperMaterial.supplier`]: ["المورد ده مش موجود"] } });
      }
      supplierId = pm.supplier.id;
    }
    const proc = await insertProcurement(tx, actor, {
      productId: pm.productId,
      size: "",
      supplierId,
      requirementId,
      quantity: toBuy,
      unitCost4: pm.unitCost * 100n,
      idempotencyKey: uuidFrom(`${opts.submissionKey}:paper:${groupId}`),
      notes: `أوردر ${opts.orderNumber}`,
    });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ORDER_UPDATED, entityType: "Order", entityId: orderId, metadata: { paperPurchase: proc.id, groupId, quantity: (Number(toBuy) / 1000).toString() } });
  }
}

/**
 * Explicit manufacturing → decoration links («على قطع بند»), set from the
 * form by item position. A link whose decoration item already has production
 * or handovers can't be moved or removed.
 */
export async function applyDependencies(tx: DbTransaction, actor: Actor, orderId: string, groups: Group[], groupIds: string[]) {
  const current = await tx.itemDependency.findMany({ where: { orderId }, select: { id: true, sourceGroupId: true, dependentGroupId: true, _count: { select: { handovers: true } } } });
  const wanted = new Map<string, string>();
  groups.forEach((g, i) => {
    if (!g.appliesTo) return;
    // Saved target: its id must be an item of THIS order; unsaved target: its clientKey in this submission.
    const j = groups.findIndex((x, k) => k !== i && ((x.id && x.id === g.appliesTo) || (x.clientKey && x.clientKey === g.appliesTo)));
    if (j === -1) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`groups.${i}.appliesTo`]: ["بند التصنيع المربوط مش موجود في الأوردر"] } });
    if (!groupIds.includes(groupIds[j]!)) throw new AppError("VALIDATION_ERROR", undefined, { fieldErrors: { [`groups.${i}.appliesTo`]: ["بند التصنيع مش تبع الأوردر"] } });
    wanted.set(groupIds[i]!, groupIds[j]!);
  });
  for (const d of current) {
    const target = wanted.get(d.dependentGroupId);
    if (target === d.sourceGroupId) continue;
    const used = d._count.handovers > 0 || (await tx.productionStageProgress.count({ where: { orderGroupId: d.dependentGroupId } })) > 0;
    if (used) throw new AppError("CONFLICT", "بند عليه استلام قطع أو إنتاج من بند التصنيع — مينفعش تغيّر ربطه.");
    await tx.itemDependency.delete({ where: { id: d.id } });
  }
  for (const [dependent, source] of wanted) {
    if (current.some((d) => d.dependentGroupId === dependent && d.sourceGroupId === source)) continue;
    const row = await tx.itemDependency.create({ data: { orderId, sourceGroupId: source, dependentGroupId: dependent, createdById: actor.id }, select: { id: true } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.ITEM_DEPENDENCY_SET, entityType: "ItemDependency", entityId: row.id, metadata: { orderId, sourceGroupId: source, dependentGroupId: dependent } });
  }
}
