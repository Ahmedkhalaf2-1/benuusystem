import { assertPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString } from "@/lib/dates";
import { itemLabel } from "@/lib/orders/labels";
import type { Actor } from "./actor";
import { orderScope } from "./order-access";

/**
 * «سجل الإنتاج / التسليم» of a month — read from the existing records
 * (production_ready = finished garments, deliveries = handed to the customer),
 * only for orders the viewer may see. No new data model.
 */
export type HistoryRow = { id: string; date: string; orderId: string; number: number; title: string; customer: string; item: string; size: string | null; quantity: number; by: string; voided: boolean; createdAt: Date };

export async function listHistory(db: DbClient, actor: Actor, kind: "production" | "delivery", range: { from: string; to: string }): Promise<{ rows: HistoryRow[]; total: number }> {
  assertPermission(actor, kind === "production" ? "production:view" : "deliveries:view");
  const order = { AND: [{ archivedAt: null }, orderScope(actor)] };
  const include = { order: { select: { id: true, number: true, title: true, customer: { select: { name: true } } } }, orderGroup: { select: { position: true, name: true } }, orderGroupSize: { select: { label: true } }, recordedBy: { select: { name: true } } } as const;
  const rows =
    kind === "production"
      ? (await db.productionReady.findMany({ where: { readyDate: { gte: dateFromString(range.from), lte: dateFromString(range.to) }, order }, orderBy: [{ readyDate: "desc" }, { createdAt: "desc" }], take: 500, include })).map((r) => ({ r, date: r.readyDate }))
      : (await db.delivery.findMany({ where: { deliveredAt: { gte: dateFromString(range.from), lte: dateFromString(range.to) }, order }, orderBy: [{ deliveredAt: "desc" }, { createdAt: "desc" }], take: 500, include })).map((r) => ({ r, date: r.deliveredAt }));
  const out = rows.map(({ r, date }) => ({
    id: r.id,
    date: dateToString(date),
    orderId: r.order.id,
    number: r.order.number,
    title: r.order.title,
    customer: r.order.customer.name,
    item: itemLabel(r.orderGroup.position, r.orderGroup.name),
    size: r.orderGroupSize?.label ?? null,
    quantity: r.quantity,
    by: r.recordedBy.name,
    voided: r.voidedAt !== null,
    createdAt: r.createdAt,
  }));
  return { rows: out, total: out.filter((r) => !r.voided).reduce((s, r) => s + r.quantity, 0) };
}
