import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateToString } from "@/lib/dates";
import { AppError } from "@/lib/errors";

/**
 * Accounting period lock (Phase 3 «قفل الشهر النهائي»).
 *
 * A month whose close status is CLOSED is final: no record dated in it can be
 * created, voided or changed, and no order recognised in it (delivered in it)
 * can have its revenue or costs changed, until an authorized user reopens the
 * month (audited, with a reason). Late entries therefore never silently
 * rewrite a closed month — they are refused with the reason, and the user
 * either dates them in an open month (when that is the truth) or reopens.
 *
 * Writers take a SHARED advisory lock per month; closing takes the EXCLUSIVE
 * one, so a write can never slip in while the month is being closed.
 */

function monthKey(date: string | Date): string {
  return (typeof date === "string" ? date : dateToString(date)).slice(0, 7);
}

async function lockShared(tx: DbTransaction, month: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${`period:${month}`}))`;
}

/** Exclusive lock used by the close / reopen workflow. */
export async function lockPeriodExclusive(tx: DbTransaction, month: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`period:${month}`}))`;
}

export async function isPeriodClosed(db: DbClient, date: string | Date): Promise<boolean> {
  const row = await db.monthlyClose.findUnique({ where: { month: monthKey(date) }, select: { status: true } });
  return row?.status === "CLOSED";
}

/** Refuses a financial write dated in a closed month. */
export async function assertPeriodOpen(tx: DbTransaction, date: string | Date | null | undefined, what = "الحركة دي") {
  if (!date) return;
  const month = monthKey(date);
  await lockShared(tx, month);
  if (await isPeriodClosed(tx, date)) {
    throw new AppError("CONFLICT", `شهر ${month} مقفول محاسبيًا — ${what} بتاريخ فيه مش هتتسجل. لو لازم، اطلب فتح الشهر (بسبب) من «الحسابات الشهرية».`);
  }
}

/**
 * The month an order is recognised in (management policy: its last valid
 * physical delivery, when the order is COMPLETED). Null = not recognised yet.
 */
export async function orderRecognitionDate(db: DbClient, orderId: string): Promise<string | null> {
  const o = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, deliveries: { where: { voidedAt: null }, orderBy: { deliveredAt: "desc" }, take: 1, select: { deliveredAt: true } } },
  });
  if (!o || o.status !== "COMPLETED" || !o.deliveries[0]) return null;
  return dateToString(o.deliveries[0].deliveredAt);
}

/** Refuses changing the revenue / costs of an order recognised in a closed month. */
export async function assertOrderPeriodOpen(tx: DbTransaction, orderId: string) {
  const date = await orderRecognitionDate(tx, orderId);
  if (date) await assertPeriodOpen(tx, date, "تعديل فلوس أوردر اتحسب في الشهر ده");
}
