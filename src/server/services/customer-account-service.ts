import { assertLinkableAttachment } from "./financial-attachment-service";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { OrderStatus, PaymentMethod } from "@/generated/prisma/enums";
import { assertPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { centsToDecimalString, formatMoney, MAX_CENTS, parseMoney, toCents, type Cents } from "@/lib/money";
import { PAYMENT_METHODS } from "@/lib/orders/labels";
import { lockOrder, paidByOrderIds } from "@/server/repositories/order-repository";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { canAccessOrder, orderScope } from "./order-access";
import { assertPeriodOpen } from "./period-lock";
import { accountForNewPayment } from "./treasury-service";

/**
 * Customer accounts (Phase 3). Everything is derived from records, never cached:
 *
 *   invoice(order)    = orders.total_price (0 when cancelled); revisions keep the history
 *   collected(order)  = valid order payments (cash, or settled from credit)
 *                       − excess explicitly refunded / moved to credit (credit entries)
 *   outstanding       = max(0, invoice − collected)
 *   excess            = max(0, collected − invoice)  → needs an explicit decision
 *   credit(customer)  = ADVANCE + FROM_ORDER − APPLY − REFUND (without order)
 *
 * Correcting a wrongly recorded payment (void) ≠ giving money back (REFUND) ≠
 * reducing the invoice (revision) ≠ keeping money as credit (FROM_ORDER /
 * ADVANCE). Each is its own audited event; nothing is deleted.
 */

export type OrderAccount = { orderId: string; number: number; title: string; status: OrderStatus; receivedDate: string; invoice: Cents; collected: Cents; outstanding: Cents; excess: Cents };

/** Locks the customer row: serializes credit-balance changes of one customer. */
async function lockCustomer(tx: DbTransaction, customerId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM customers WHERE id = ${customerId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw new AppError("NOT_FOUND", "العميل مش موجود");
}

export async function customerCredit(db: DbClient, customerId: string): Promise<Cents> {
  return creditBalance(db, { customerId });
}

/** Customer credit held for ALL customers (what we owe customers in credit — not cash, not revenue). */
export async function totalCustomerCredit(db: DbClient): Promise<Cents> {
  return creditBalance(db, {});
}

async function creditBalance(db: DbClient, where: { customerId?: string }): Promise<Cents> {
  const rows = await db.customerCreditEntry.groupBy({ by: ["kind"], where: { ...where, voidedAt: null, OR: [{ kind: { in: ["ADVANCE", "FROM_ORDER", "APPLY"] } }, { kind: "REFUND", orderId: null }] }, _sum: { amount: true } });
  const k = (kind: string) => toCents(rows.find((r) => r.kind === kind)?._sum.amount);
  return k("ADVANCE") + k("FROM_ORDER") - k("APPLY") - k("REFUND");
}

export async function orderAccounts(db: DbClient, where: { customerId?: string; orderIds?: string[] }): Promise<OrderAccount[]> {
  const orders = await db.order.findMany({
    where: { archivedAt: null, ...(where.customerId ? { customerId: where.customerId } : {}), ...(where.orderIds ? { id: { in: where.orderIds } } : {}) },
    orderBy: [{ receivedDate: "asc" }, { number: "asc" }],
    select: { id: true, number: true, title: true, status: true, receivedDate: true, totalPrice: true },
  });
  const paid = await paidByOrderIds(db, orders.map((o) => o.id));
  return orders.map((o) => {
    const invoice = o.status === "CANCELLED" ? 0n : toCents(o.totalPrice);
    const collected = paid.get(o.id) ?? 0n;
    return {
      orderId: o.id, number: o.number, title: o.title, status: o.status, receivedDate: dateToString(o.receivedDate), invoice, collected,
      outstanding: invoice > collected ? invoice - collected : 0n, excess: collected > invoice ? collected - invoice : 0n,
    };
  });
}

// ───────────────────────────── Statement ─────────────────────────────

export type CustomerStatement = {
  customer: { id: string; name: string; phone: string | null; notes: string | null };
  range: { from: string | null; to: string | null };
  orders: { orderId: string; number: number; title: string; status: OrderStatus; receivedDate: string; originalTotal: string; invoice: string; collected: string; outstanding: string; excess: string; revisions: { version: number; at: string; totalBefore: string; totalAfter: string; reason: string | null }[] }[];
  payments: { id: string; date: string; orderNumber: number; orderId: string; amount: string; method: PaymentMethod; accountName: string | null; reference: string | null; receiptId: string | null; attachmentId: string | null; isAdvance: boolean; voided: boolean; voidReason: string | null }[];
  receipts: { id: string; date: string; amount: string; method: PaymentMethod; accountName: string | null; reference: string | null; voided: boolean }[];
  credits: { id: string; kind: string; date: string; amount: string; orderNumber: number | null; accountName: string | null; reason: string | null; voided: boolean }[];
  designs: { id: string; title: string }[];
  totals: { sales: string; collected: string; outstanding: string; excess: string; credit: string; refunded: string };
};

export async function getCustomerStatement(db: DbClient, actor: Actor, customerId: string, range: { from?: string; to?: string } = {}): Promise<CustomerStatement | null> {
  assertPermission(actor, "customers:view-balances");
  const customer = await db.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, phone: true, notes: true, designAssets: { where: { archivedAt: null }, select: { id: true, title: true }, take: 50 } } });
  if (!customer) return null;
  const visible = await db.order.findMany({ where: { AND: [orderScope(actor), { customerId }] }, select: { id: true } });
  const ids = visible.map((o) => o.id);
  const accounts = await orderAccounts(db, { customerId, orderIds: ids });
  const inRange = (d: string) => (!range.from || d >= range.from) && (!range.to || d <= range.to);
  const [revisions, payments, receipts, credits, credit] = await Promise.all([
    db.orderRevision.findMany({ where: { orderId: { in: ids } }, orderBy: { version: "asc" }, select: { orderId: true, version: true, createdAt: true, totalBefore: true, totalAfter: true, reason: true } }),
    db.orderPayment.findMany({ where: { orderId: { in: ids } }, orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }], include: { account: { select: { name: true } }, order: { select: { number: true } } } }),
    db.customerReceipt.findMany({ where: { customerId }, orderBy: { paidAt: "asc" }, include: { account: { select: { name: true } } } }),
    db.customerCreditEntry.findMany({ where: { customerId }, orderBy: { entryDate: "asc" }, include: { account: { select: { name: true } }, order: { select: { number: true } } } }),
    customerCredit(db, customerId),
  ]);
  const revBy = new Map<string, typeof revisions>();
  for (const r of revisions) revBy.set(r.orderId, [...(revBy.get(r.orderId) ?? []), r]);
  const sum = (f: (a: OrderAccount) => Cents) => accounts.reduce((s, a) => s + f(a), 0n);
  const refunded = credits.filter((c) => !c.voidedAt && c.kind === "REFUND").reduce((s, c) => s + toCents(c.amount), 0n);
  return {
    customer: { id: customer.id, name: customer.name, phone: customer.phone, notes: customer.notes },
    range: { from: range.from ?? null, to: range.to ?? null },
    orders: accounts.filter((a) => inRange(a.receivedDate)).map((a) => {
      const revs = revBy.get(a.orderId) ?? [];
      return {
        ...a,
        originalTotal: centsToDecimalString(revs[0] ? toCents(revs[0].totalBefore) : a.invoice),
        invoice: centsToDecimalString(a.invoice), collected: centsToDecimalString(a.collected), outstanding: centsToDecimalString(a.outstanding), excess: centsToDecimalString(a.excess),
        revisions: revs.map((r) => ({ version: r.version, at: dateToString(r.createdAt), totalBefore: centsToDecimalString(toCents(r.totalBefore)), totalAfter: centsToDecimalString(toCents(r.totalAfter)), reason: r.reason })),
      };
    }),
    payments: payments.filter((p) => inRange(dateToString(p.paidAt))).map((p) => ({
      id: p.id, date: dateToString(p.paidAt), orderNumber: p.order.number, orderId: p.orderId, amount: centsToDecimalString(toCents(p.amount)), method: p.method,
      accountName: p.account?.name ?? null, reference: p.reference, receiptId: p.receiptId, attachmentId: p.attachmentId, isAdvance: p.isAdvance, voided: p.voidedAt !== null, voidReason: p.voidReason,
    })),
    receipts: receipts.filter((r) => inRange(dateToString(r.paidAt))).map((r) => ({ id: r.id, date: dateToString(r.paidAt), amount: centsToDecimalString(toCents(r.amount)), method: r.method, accountName: r.account?.name ?? null, reference: r.reference, voided: r.voidedAt !== null })),
    credits: credits.filter((c) => inRange(dateToString(c.entryDate))).map((c) => ({ id: c.id, kind: c.kind, date: dateToString(c.entryDate), amount: centsToDecimalString(toCents(c.amount)), orderNumber: c.order?.number ?? null, accountName: c.account?.name ?? null, reason: c.reason, voided: c.voidedAt !== null })),
    designs: customer.designAssets,
    totals: {
      sales: centsToDecimalString(sum((a) => a.invoice)), collected: centsToDecimalString(sum((a) => a.collected)), outstanding: centsToDecimalString(sum((a) => a.outstanding)),
      excess: centsToDecimalString(sum((a) => a.excess)), credit: centsToDecimalString(credit), refunded: centsToDecimalString(refunded),
    },
  };
}

// ───────────────────────────── Writes ─────────────────────────────

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}
function parse<T extends z.ZodTypeAny>(schema: T, payload: unknown): z.output<T> {
  const r = schema.safeParse(payload);
  if (!r.success) {
    const fe: Record<string, string[]> = {};
    for (const i of r.error.issues) (fe[i.path.join(".") || "_form"] ??= []).push(i.message);
    throw new AppError("VALIDATION_ERROR", "راجع البيانات", { fieldErrors: fe });
  }
  return r.data;
}
const amount = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const c = parseMoney(String(v).trim());
  if (c === null || c <= 0n || c > MAX_CENTS) {
    ctx.addIssue({ code: "custom", message: "اكتب مبلغ صحيح أكبر من صفر" });
    return z.NEVER;
  }
  return c;
});
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "اختار التاريخ").refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل");
const method = z.enum(PAYMENT_METHODS as [string, ...string[]], { error: "اختار طريقة الدفع" }).transform((m) => m as PaymentMethod);
const optionalUuid = z.uuid().optional().or(z.literal("").transform(() => undefined));
const optional = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined);

const collectBody = z.object({
  customerId: z.uuid(),
  idempotencyKey: z.uuid(),
  amount,
  paidAt: dateSchema,
  method,
  accountId: optionalUuid,
  reference: optional(80),
  attachmentId: optionalUuid,
  notes: optional(500),
  allocations: z.array(z.object({ orderId: z.uuid(), amount })).max(100).default([]),
  /** The part not allocated to any invoice is kept as customer credit — only when explicitly chosen. */
  keepRemainderAsCredit: z.boolean().default(false),
});

/**
 * «تحصيل من عميل»: one amount received, allocated explicitly to one or several
 * of the customer's open invoices; the rest (only if chosen) becomes customer
 * credit. Orders are locked (in a fixed order), so concurrent collections can
 * never over-allocate an invoice. Idempotent per request key. One treasury
 * entry per allocation row + one for the credit part: counted exactly once.
 */
export async function collectCustomerPayment(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ receiptId: string; created: boolean }> {
  assertPermission(actor, "payments:record");
  const input = parse(collectBody, payload);
  const allocated = input.allocations.reduce((s, a) => s + a.amount, 0n);
  if (allocated > input.amount) bad("allocations", `مجموع التوزيع (${formatMoney(allocated)}) أكبر من المبلغ (${formatMoney(input.amount)})`);
  const remainder = input.amount - allocated;
  if (remainder > 0n && !input.keepRemainderAsCredit) bad("allocations", `فاضل ${formatMoney(remainder)} مش متوزع — وزّعه على فواتير، أو اختار «يتسجل رصيد دائن للعميل»`);
  if (remainder > 0n) assertPermission(actor, "payments:refund");
  const ids = input.allocations.map((a) => a.orderId);
  if (new Set(ids).size !== ids.length) bad("allocations", "نفس الفاتورة متكررة");

  const replay = async () => {
    const prior = await db.customerReceipt.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, customerId: true } });
    if (prior && prior.customerId !== input.customerId) throw new AppError("CONFLICT", "الطلب ده اتسجل قبل كده لعميل تاني");
    return prior ? { receiptId: prior.id, created: false } : null;
  };
  const prior = await replay();
  if (prior) return prior;
  try {
    return await db.$transaction(async (tx) => {
      await lockCustomer(tx, input.customerId);
      // A twin request that waited for the lock returns the first one's result.
      const twin = await tx.customerReceipt.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, customerId: true } });
      if (twin) {
        if (twin.customerId !== input.customerId) throw new AppError("CONFLICT", "الطلب ده اتسجل قبل كده لعميل تاني");
        return { receiptId: twin.id, created: false };
      }
      await assertPeriodOpen(tx, input.paidAt, "التحصيل");
      await assertLinkableAttachment(tx, actor, input.attachmentId);
      for (const id of [...ids].sort()) {
        if (!(await lockOrder(tx, id)) || !(await canAccessOrder(tx, actor, id))) bad("allocations", "فاتورة مش موجودة");
      }
      const accounts = new Map((await orderAccounts(tx, { customerId: input.customerId, orderIds: ids })).map((a) => [a.orderId, a]));
      input.allocations.forEach((a, i) => {
        const acc = accounts.get(a.orderId);
        if (!acc) bad(`allocations.${i}.orderId`, "الفاتورة دي مش لنفس العميل");
        if (acc.status === "CANCELLED") bad(`allocations.${i}.orderId`, `أوردر #${acc.number} ملغي`);
        if (a.amount > acc.outstanding) bad(`allocations.${i}.amount`, acc.outstanding > 0n ? `أكبر من المتبقي على أوردر #${acc.number} (${formatMoney(acc.outstanding)})` : `أوردر #${acc.number} متدفع بالكامل`);
      });
      const accountId = await accountForNewPayment(tx, input.accountId, input.paidAt);
      const receipt = await tx.customerReceipt.create({
        data: {
          customerId: input.customerId, amount: centsToDecimalString(input.amount), paidAt: dateFromString(input.paidAt), method: input.method, accountId,
          reference: input.reference, attachmentId: input.attachmentId, notes: input.notes, idempotencyKey: input.idempotencyKey, recordedById: actor.id,
        },
        select: { id: true },
      });
      for (const a of input.allocations) {
        await tx.orderPayment.create({
          data: {
            orderId: a.orderId, amount: centsToDecimalString(a.amount), paidAt: dateFromString(input.paidAt), method: input.method, accountId, receiptId: receipt.id,
            reference: input.reference, attachmentId: input.attachmentId, notes: input.notes, idempotencyKey: crypto.randomUUID(), recordedById: actor.id,
          },
        });
      }
      if (remainder > 0n) {
        await tx.customerCreditEntry.create({
          data: {
            customerId: input.customerId, kind: "ADVANCE", amount: centsToDecimalString(remainder), entryDate: dateFromString(input.paidAt), receiptId: receipt.id, accountId,
            method: input.method, reference: input.reference, reason: input.notes ?? "جزء من تحصيل مش متوزع على فاتورة", idempotencyKey: crypto.randomUUID(), recordedById: actor.id,
          },
        });
      }
      await recordAudit(tx, {
        userId: actor.id, action: AUDIT_ACTIONS.CUSTOMER_RECEIPT_RECORDED, entityType: "CustomerReceipt", entityId: receipt.id,
        metadata: { customerId: input.customerId, amount: centsToDecimalString(input.amount), paidAt: input.paidAt, method: input.method, accountId, reference: input.reference ?? null, allocations: input.allocations.map((a) => ({ orderId: a.orderId, amount: centsToDecimalString(a.amount) })), credit: centsToDecimalString(remainder) },
      });
      return { receiptId: receipt.id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await replay();
      if (winner) return winner;
    }
    throw error;
  }
}

/** Reverses a receipt entered in error: the receipt, its invoice allocations and its credit part, together. */
export async function voidCustomerReceipt(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "payments:void");
  const input = parse(z.object({ id: z.uuid(), reason: z.string().trim().min(3, "اكتب السبب").max(300) }), payload);
  return db.$transaction(async (tx) => {
    const r = await tx.customerReceipt.findUnique({ where: { id: input.id }, include: { allocations: { select: { orderId: true } } } });
    if (!r) throw new AppError("NOT_FOUND", "التحصيل مش موجود");
    await lockCustomer(tx, r.customerId);
    await assertPeriodOpen(tx, r.paidAt, "إلغاء التحصيل");
    for (const id of [...new Set(r.allocations.map((a) => a.orderId))].sort()) await lockOrder(tx, id);
    const { count } = await tx.customerReceipt.updateMany({ where: { id: input.id, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: input.reason } });
    if (count === 0) throw new AppError("CONFLICT", "التحصيل ده ملغي بالفعل");
    const stamp = { voidedAt: new Date(), voidedById: actor.id, voidReason: input.reason };
    await tx.orderPayment.updateMany({ where: { receiptId: input.id, voidedAt: null }, data: stamp });
    await tx.customerCreditEntry.updateMany({ where: { receiptId: input.id, voidedAt: null }, data: stamp });
    if ((await customerCredit(tx, r.customerId)) < 0n) throw new AppError("CONFLICT", "الرصيد الدائن من التحصيل ده اتستخدم — ألغِ استخدامه الأول");
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.CUSTOMER_RECEIPT_VOIDED, entityType: "CustomerReceipt", entityId: input.id, metadata: { customerId: r.customerId, amount: centsToDecimalString(toCents(r.amount)), reason: input.reason } });
    return { customerId: r.customerId };
  });
}

const creditBody = z.object({
  customerId: z.uuid(),
  idempotencyKey: z.uuid(),
  /** APPLY: credit pays an invoice. REFUND: money back (from an order's excess when orderId, else from credit). TO_CREDIT: an order's excess kept as credit. */
  action: z.enum(["APPLY", "REFUND", "TO_CREDIT"]),
  orderId: optionalUuid,
  amount,
  date: dateSchema,
  method: method.optional(),
  accountId: optionalUuid,
  reference: optional(80),
  attachmentId: optionalUuid,
  reason: z.string().trim().min(3, "اكتب السبب").max(500),
});

/** Inserts one credit entry under the caller's locks (customer + order). Shared with the invoice reduction. */
export async function insertCreditEntry(
  tx: DbTransaction,
  actor: Actor,
  e: { customerId: string; action: "APPLY" | "REFUND" | "TO_CREDIT"; orderId?: string; amount: Cents; date: string; method?: PaymentMethod; accountId?: string; reference?: string; attachmentId?: string; reason: string; idempotencyKey: string },
) {
  await assertPeriodOpen(tx, e.date, "حركة رصيد العميل");
  let orderPaymentId: string | null = null;
  let accountId: string | null = null;
  if (e.orderId) {
    const [acc] = await orderAccounts(tx, { customerId: e.customerId, orderIds: [e.orderId] });
    if (!acc) bad("orderId", "الأوردر ده مش لنفس العميل");
    if (e.action === "APPLY") {
      if (acc.status === "CANCELLED") bad("orderId", "الأوردر ملغي");
      if (e.amount > acc.outstanding) bad("amount", acc.outstanding > 0n ? `أكبر من المتبقي (${formatMoney(acc.outstanding)})` : "الأوردر متدفع بالكامل");
    } else if (e.amount > acc.excess) bad("amount", acc.excess > 0n ? `الزيادة المدفوعة على الأوردر ${formatMoney(acc.excess)} بس` : "مفيش فلوس زيادة على الأوردر ده");
  } else if (e.action !== "REFUND") bad("orderId", "اختار الأوردر");
  if (e.action === "APPLY" || (e.action === "REFUND" && !e.orderId)) {
    const credit = await customerCredit(tx, e.customerId);
    if (e.amount > credit) bad("amount", credit > 0n ? `الرصيد الدائن ${formatMoney(credit)} بس` : "مفيش رصيد دائن للعميل");
  }
  if (e.action === "APPLY") {
    orderPaymentId = (await tx.orderPayment.create({
      data: { orderId: e.orderId!, amount: centsToDecimalString(e.amount), paidAt: dateFromString(e.date), method: "CUSTOMER_CREDIT", accountId: null, notes: e.reason, idempotencyKey: crypto.randomUUID(), recordedById: actor.id },
      select: { id: true },
    })).id;
  }
  if (e.action === "REFUND") accountId = await accountForNewPayment(tx, e.accountId, e.date);
  const entry = await tx.customerCreditEntry.create({
    data: {
      customerId: e.customerId, kind: e.action === "TO_CREDIT" ? "FROM_ORDER" : e.action, amount: centsToDecimalString(e.amount), entryDate: dateFromString(e.date),
      orderId: e.orderId ?? null, orderPaymentId, accountId, method: e.action === "REFUND" ? (e.method ?? "CASH") : null, reference: e.reference, attachmentId: e.attachmentId,
      reason: e.reason, idempotencyKey: e.idempotencyKey, recordedById: actor.id,
    },
    select: { id: true },
  });
  await recordAudit(tx, {
    userId: actor.id, action: AUDIT_ACTIONS.CUSTOMER_CREDIT_RECORDED, entityType: "CustomerCreditEntry", entityId: entry.id,
    metadata: { customerId: e.customerId, action: e.action, orderId: e.orderId ?? null, amount: centsToDecimalString(e.amount), date: e.date, accountId, reason: e.reason },
  });
  return entry.id;
}

/**
 * Customer credit & refunds (authorized): apply credit to an invoice, refund
 * money (from an order's excess or from credit), or keep an order's excess
 * as credit. Each is its own event; payments are never edited.
 */
export async function recordCustomerCredit(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ id: string; created: boolean }> {
  const input = parse(creditBody, payload);
  assertPermission(actor, input.action === "APPLY" ? "payments:record" : "payments:refund");
  const prior = await db.customerCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  try {
    return await db.$transaction(async (tx) => {
      await lockCustomer(tx, input.customerId);
      const twin = await tx.customerCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (twin) return { id: twin.id, created: false };
      if (input.orderId && (!(await lockOrder(tx, input.orderId)) || !(await canAccessOrder(tx, actor, input.orderId)))) bad("orderId", "الأوردر مش موجود");
      await assertLinkableAttachment(tx, actor, input.attachmentId);
      const id = await insertCreditEntry(tx, actor, { ...input, idempotencyKey: input.idempotencyKey });
      return { id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await db.customerCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (winner) return { id: winner.id, created: false };
    }
    throw error;
  }
}

/** Voids a credit entry entered in error (and the credit settlement it created). Refused if the credit is already used. */
export async function voidCustomerCredit(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "payments:void");
  const input = parse(z.object({ id: z.uuid(), reason: z.string().trim().min(3, "اكتب السبب").max(300) }), payload);
  return db.$transaction(async (tx) => {
    const e = await tx.customerCreditEntry.findUnique({ where: { id: input.id } });
    if (!e) throw new AppError("NOT_FOUND", "الحركة مش موجودة");
    if (e.receiptId) throw new AppError("CONFLICT", "الرصيد ده جزء من تحصيل — ألغِ التحصيل نفسه");
    await lockCustomer(tx, e.customerId);
    if (e.orderId) await lockOrder(tx, e.orderId);
    await assertPeriodOpen(tx, e.entryDate, "إلغاء حركة الرصيد");
    const stamp = { voidedAt: new Date(), voidedById: actor.id, voidReason: input.reason };
    const { count } = await tx.customerCreditEntry.updateMany({ where: { id: input.id, voidedAt: null }, data: stamp });
    if (count === 0) throw new AppError("CONFLICT", "الحركة دي ملغية بالفعل");
    if (e.orderPaymentId) await tx.orderPayment.updateMany({ where: { id: e.orderPaymentId, voidedAt: null }, data: stamp });
    if ((await customerCredit(tx, e.customerId)) < 0n) throw new AppError("CONFLICT", "الرصيد ده اتستخدم بعد كده — ألغِ استخدامه الأول");
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.CUSTOMER_CREDIT_VOIDED, entityType: "CustomerCreditEntry", entityId: input.id, metadata: { customerId: e.customerId, kind: e.kind, amount: centsToDecimalString(toCents(e.amount)), reason: input.reason } });
    return { customerId: e.customerId };
  });
}

/** Open invoices of a customer, for the collection form. */
export async function openInvoices(db: DbClient, actor: Actor, customerId: string) {
  assertPermission(actor, "payments:record");
  const visible = await db.order.findMany({ where: { AND: [orderScope(actor), { customerId }] }, select: { id: true } });
  const accounts = await orderAccounts(db, { customerId, orderIds: visible.map((o) => o.id) });
  return {
    invoices: accounts.filter((a) => a.outstanding > 0n).map((a) => ({ ...a, invoice: centsToDecimalString(a.invoice), collected: centsToDecimalString(a.collected), outstanding: centsToDecimalString(a.outstanding), excess: centsToDecimalString(a.excess) })),
    credit: centsToDecimalString(await customerCredit(db, customerId)),
  };
}
