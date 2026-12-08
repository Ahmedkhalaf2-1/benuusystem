import { assertLinkableAttachment } from "./financial-attachment-service";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import type { PaymentMethod } from "@/generated/prisma/enums";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient, DbTransaction } from "@/lib/db/prisma";
import { dateFromString, dateToString, todayDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { decimalToMilli } from "@/lib/inventory/config";
import { centsToDecimalString, formatMoney, MAX_CENTS, parseMoney, toCents, type Cents } from "@/lib/money";
import { PAYMENT_METHODS } from "@/lib/orders/labels";
import { isUniqueViolation } from "@/server/repositories/prisma-errors";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";
import { cost4FromDecimal, lineCostCents } from "./inventory-service";
import { insertOutgoingPayment } from "./outgoing-payment-service";
import { assertPeriodOpen } from "./period-lock";
import { accountForNewPayment } from "./treasury-service";

/**
 * Supplier accounts — ONE payable per supplier from two kinds of obligation:
 *
 *  • "cost"      a booked order cost with that supplier (direct service, outsourced work…).
 *                Drafts are NOT owed (they become owed when booked / when the costs close).
 *  • "purchase"  an inventory purchase: owed = NET received goods × purchase price
 *                (receipts − returns to the supplier − receipt reversals). A purchase
 *                request with nothing received owes nothing.
 *
 * paid(obligation) = valid payments to it (cash, or settled from a supplier credit)
 *                    − credit moved OUT of it (applied elsewhere, or refunded by the supplier).
 * balance(supplier) = Σ obligations − Σ paid. Negative = the supplier owes us (credit).
 *
 * Paying a supplier never creates a cost: the cost was recognised when it was
 * booked (or consumed from inventory). Nothing is deleted; corrections are voids
 * with a reason, and every write is idempotent and serialized per supplier.
 */

export type ObligationKind = "cost" | "purchase";

export type Obligation = {
  kind: ObligationKind;
  id: string;
  supplierId: string;
  date: string;
  label: string;
  orderId: string | null;
  orderNumber: number | null;
  itemLabel: string | null;
  quantity: string | null;
  unit: string | null;
  unitCost: string | null;
  amount: Cents;
  /** Net paid (payments − credit moved out). */
  paid: Cents;
  remaining: Cents;
  /** Paid above its value: available supplier credit on this obligation. */
  credit: Cents;
  /** Stable source identities: the receipt / return / reversal movement ids (purchases) or the cost id. */
  sources: string[];
};

function canSee(actor: Actor) {
  if (!hasPermission(actor, "suppliers:view-balances")) assertPermission(actor, "inventory:view-costs");
}

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

/** All obligations of some suppliers (or all), with what was paid against each. */
export async function loadObligations(db: DbClient, supplierIds?: string[]): Promise<Obligation[]> {
  const supplierFilter = supplierIds ? { in: supplierIds } : { not: null };
  const [costs, purchases] = await Promise.all([
    db.orderCost.findMany({
      where: { voidedAt: null, isDraft: false, supplierId: supplierFilter as never },
      select: {
        id: true, supplierId: true, costDate: true, amount: true, description: true, category: true, materialName: true, usageQuantity: true, usageUnit: true, usageUnitCost: true, quantity: true, unitCost: true,
        orderId: true, order: { select: { number: true } }, orderGroup: { select: { position: true, name: true } },
        payments: { where: { voidedAt: null }, select: { amount: true } },
        creditSources: { where: { voidedAt: null }, select: { amount: true } },
      },
    }),
    db.procurement.findMany({
      where: { supplierId: supplierFilter as never },
      select: {
        id: true, supplierId: true, createdAt: true, unitCost: true, orderId: true, order: { select: { number: true } }, product: { select: { name: true, unit: true } },
        receipts: { where: { type: { in: ["PURCHASE_RECEIPT", "RETURN", "REVERSAL"] } }, orderBy: { movementDate: "asc" }, select: { id: true, quantity: true, movementDate: true } },
        payments: { where: { voidedAt: null }, select: { amount: true } },
        creditSources: { where: { voidedAt: null }, select: { amount: true } },
      },
    }),
  ]);
  const sum = (rows: { amount: { toString(): string } }[]) => rows.reduce((s, r) => s + toCents(r.amount), 0n);
  const finish = (o: Omit<Obligation, "remaining" | "credit">): Obligation => ({
    ...o,
    remaining: o.amount > o.paid ? o.amount - o.paid : 0n,
    credit: o.paid > o.amount ? o.paid - o.amount : 0n,
  });
  const out: Obligation[] = [];
  for (const c of costs) {
    out.push(finish({
      kind: "cost", id: c.id, supplierId: c.supplierId!, date: dateToString(c.costDate),
      label: c.description ?? c.materialName ?? c.category, orderId: c.orderId, orderNumber: c.order.number,
      itemLabel: c.orderGroup ? (c.orderGroup.name ?? `البند ${c.orderGroup.position}`) : null,
      quantity: c.usageQuantity?.toString() ?? (c.quantity === null ? null : String(c.quantity)), unit: c.usageUnit ?? (c.quantity === null ? null : "PIECE"),
      unitCost: c.usageUnitCost?.toString() ?? c.unitCost?.toString() ?? null,
      amount: toCents(c.amount), paid: sum(c.payments) - sum(c.creditSources), sources: [c.id],
    }));
  }
  for (const p of purchases) {
    if (p.receipts.length === 0) continue; // a purchase request: not an obligation yet
    const qty = p.receipts.reduce((s, r) => s + decimalToMilli(r.quantity), 0n);
    const amount = lineCostCents(qty, cost4FromDecimal(p.unitCost)!);
    out.push(finish({
      kind: "purchase", id: p.id, supplierId: p.supplierId!, date: dateToString(p.receipts[0]!.movementDate),
      label: `مشتريات مخزن: ${p.product.name}`, orderId: p.orderId, orderNumber: p.order?.number ?? null, itemLabel: null,
      quantity: (Number(qty) / 1000).toString(), unit: p.product.unit, unitCost: p.unitCost.toString(),
      amount, paid: sum(p.payments) - sum(p.creditSources), sources: p.receipts.map((r) => r.id),
    }));
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export type SupplierTotals = { obligations: Cents; paid: Cents; balance: Cents; credit: Cents };

export function totalsOf(obligations: Obligation[]): SupplierTotals {
  const obligationsSum = obligations.reduce((s, o) => s + o.amount, 0n);
  const paid = obligations.reduce((s, o) => s + o.paid, 0n);
  return { obligations: obligationsSum, paid, balance: obligationsSum - paid, credit: obligations.reduce((s, o) => s + o.credit, 0n) };
}

/** Per-supplier totals (used by every balance screen and report). */
export async function supplierTotals(db: DbClient, supplierIds?: string[]): Promise<Map<string, SupplierTotals>> {
  const obligations = await loadObligations(db, supplierIds);
  const by = new Map<string, Obligation[]>();
  for (const o of obligations) by.set(o.supplierId, [...(by.get(o.supplierId) ?? []), o]);
  return new Map([...by.entries()].map(([id, list]) => [id, totalsOf(list)]));
}

// ───────────────────────────── Statement ─────────────────────────────

export type SupplierStatement = {
  supplier: { id: string; name: string; phone: string | null; notes: string | null };
  obligations: (Omit<Obligation, "amount" | "paid" | "remaining" | "credit"> & { amount: string; paid: string; remaining: string; credit: string })[];
  payments: { id: string; date: string; amount: string; method: PaymentMethod; accountName: string | null; reference: string | null; attachmentId: string | null; notes: string | null; voided: boolean; voidReason: string | null; allocations: { label: string; amount: string }[]; legacy: boolean }[];
  credits: { id: string; kind: string; date: string; amount: string; source: string; target: string | null; accountName: string | null; reason: string | null; voided: boolean }[];
  totals: { obligations: string; paid: string; balance: string; credit: string; cashPaid: string };
};

export async function getSupplierStatement(db: DbClient, actor: Actor, supplierId: string, range?: { from?: string; to?: string }): Promise<SupplierStatement | null> {
  canSee(actor);
  const supplier = await db.supplier.findUnique({ where: { id: supplierId }, select: { id: true, name: true, phone: true, notes: true } });
  if (!supplier) return null;
  const all = await loadObligations(db, [supplierId]);
  const inRange = (d: string) => (!range?.from || d >= range.from) && (!range?.to || d <= range.to);
  const obligationIds = all.map((o) => o.id);
  const labelOf = new Map(all.map((o) => [o.id, `${o.label}${o.orderNumber ? ` — #${String(o.orderNumber).padStart(4, "0")}` : ""}`]));
  const [headers, direct, credits] = await Promise.all([
    db.supplierPayment.findMany({
      where: { supplierId },
      orderBy: { paidAt: "asc" },
      include: { account: { select: { name: true } }, allocations: { select: { amount: true, orderCostId: true, procurementId: true } } },
    }),
    // Payments recorded before Phase 3 (or from the order page) straight against one obligation.
    db.outgoingPayment.findMany({
      where: { supplierPaymentId: null, method: { not: "SUPPLIER_CREDIT" }, OR: [{ orderCostId: { in: obligationIds } }, { procurementId: { in: obligationIds } }] },
      orderBy: { paidAt: "asc" },
      include: { account: { select: { name: true } } },
    }),
    db.supplierCreditEntry.findMany({ where: { supplierId }, orderBy: { entryDate: "asc" }, include: { account: { select: { name: true } }, outgoingPayment: { select: { orderCostId: true, procurementId: true } } } }),
  ]);
  const t = totalsOf(all);
  const cashPaid = [...headers.filter((h) => !h.voidedAt).map((h) => toCents(h.amount)), ...direct.filter((d) => !d.voidedAt).map((d) => toCents(d.amount))].reduce((s, x) => s + x, 0n);
  return {
    supplier,
    obligations: all.filter((o) => inRange(o.date)).map((o) => ({ ...o, amount: centsToDecimalString(o.amount), paid: centsToDecimalString(o.paid), remaining: centsToDecimalString(o.remaining), credit: centsToDecimalString(o.credit) })),
    payments: [
      ...headers.map((h) => ({
        id: h.id, date: dateToString(h.paidAt), amount: centsToDecimalString(toCents(h.amount)), method: h.method, accountName: h.account?.name ?? null, reference: h.reference, attachmentId: h.attachmentId, notes: h.notes,
        voided: h.voidedAt !== null, voidReason: h.voidReason, legacy: false,
        allocations: h.allocations.map((a) => ({ label: labelOf.get(a.orderCostId ?? a.procurementId ?? "") ?? "—", amount: centsToDecimalString(toCents(a.amount)) })),
      })),
      ...direct.map((d) => ({
        id: d.id, date: dateToString(d.paidAt), amount: centsToDecimalString(toCents(d.amount)), method: d.method, accountName: d.account?.name ?? null, reference: d.reference, attachmentId: d.attachmentId, notes: d.notes,
        voided: d.voidedAt !== null, voidReason: d.voidReason, legacy: true,
        allocations: [{ label: labelOf.get(d.orderCostId ?? d.procurementId ?? "") ?? "—", amount: centsToDecimalString(toCents(d.amount)) }],
      })),
    ].filter((p) => inRange(p.date)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    credits: credits.filter((c) => inRange(dateToString(c.entryDate))).map((c) => ({
      id: c.id, kind: c.kind, date: dateToString(c.entryDate), amount: centsToDecimalString(toCents(c.amount)),
      source: labelOf.get(c.sourceCostId ?? c.sourceProcurementId ?? "") ?? "—",
      target: c.outgoingPayment ? (labelOf.get(c.outgoingPayment.orderCostId ?? c.outgoingPayment.procurementId ?? "") ?? "—") : null,
      accountName: c.account?.name ?? null, reason: c.reason, voided: c.voidedAt !== null,
    })),
    totals: { obligations: centsToDecimalString(t.obligations), paid: centsToDecimalString(t.paid), balance: centsToDecimalString(t.balance), credit: centsToDecimalString(t.credit), cashPaid: centsToDecimalString(cashPaid) },
  };
}

// ───────────────────────────── Writes ─────────────────────────────

/** Serializes every supplier-account write for one supplier. */
async function lockSupplier(tx: DbTransaction, supplierId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM suppliers WHERE id = ${supplierId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw new AppError("NOT_FOUND", "المورد مش موجود");
}

const money = (field: string) =>
  z.union([z.string(), z.number()]).transform((v, ctx) => {
    const c = parseMoney(String(v).trim());
    if (c === null || c <= 0n || c > MAX_CENTS) {
      ctx.addIssue({ code: "custom", message: "اكتب مبلغ صحيح أكبر من صفر", path: [] });
      return z.NEVER;
    }
    void field;
    return c;
  });
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "اختار التاريخ").refine((v) => v <= todayDateString(), "التاريخ مينفعش يكون في المستقبل");
const target = z.object({ kind: z.enum(["cost", "purchase"]), id: z.uuid() });
const optional = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined);

const payBody = z.object({
  supplierId: z.uuid(),
  idempotencyKey: z.uuid(),
  amount: money("amount"),
  paidAt: dateSchema,
  method: z.enum(PAYMENT_METHODS as [string, ...string[]], { error: "اختار طريقة الدفع" }).transform((m) => m as PaymentMethod),
  accountId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
  reference: optional(80),
  attachmentId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
  notes: optional(500),
  /** Omitted = «دفع دفعة»: allocated oldest-first to the open obligations (never above what is owed). */
  allocations: z.array(z.object({ target, amount: money("amount") })).min(1, "وزّع الدفعة على فاتورة واحدة على الأقل").max(100).optional(),
});

function parse<T extends z.ZodTypeAny>(schema: T, payload: unknown): z.output<T> {
  const r = schema.safeParse(payload);
  if (!r.success) {
    const fe: Record<string, string[]> = {};
    for (const i of r.error.issues) (fe[i.path.join(".") || "_form"] ??= []).push(i.message);
    throw new AppError("VALIDATION_ERROR", "راجع البيانات", { fieldErrors: fe });
  }
  return r.data;
}

/** Locks the obligation rows, then returns the supplier's current obligations. */
async function lockedObligations(tx: DbTransaction, supplierId: string, targets: { kind: ObligationKind; id: string }[]) {
  for (const t of targets) {
    if (t.kind === "cost") await tx.$queryRaw`SELECT id FROM order_costs WHERE id = ${t.id}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM procurements WHERE id = ${t.id}::uuid FOR UPDATE`;
  }
  return new Map((await loadObligations(tx, [supplierId])).map((o) => [`${o.kind}:${o.id}`, o]));
}

/**
 * «ادفع للمورد»: one payment allocated to one or several of the supplier's
 * open obligations. Every allocation ≤ what is still owed on it, and the
 * allocations add up to the amount exactly (no silent advance). Treasury goes
 * down once per allocation row; no cost is created.
 */
export async function paySupplier(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ paymentId: string; created: boolean }> {
  assertPermission(actor, "payables:pay");
  const parsed = parse(payBody, payload);
  if (parsed.allocations) {
    const allocated = parsed.allocations.reduce((s, a) => s + a.amount, 0n);
    if (allocated !== parsed.amount) bad("allocations", `مجموع التوزيع (${formatMoney(allocated)}) لازم يساوي المبلغ (${formatMoney(parsed.amount)})`);
    const keys = parsed.allocations.map((a) => `${a.target.kind}:${a.target.id}`);
    if (new Set(keys).size !== keys.length) bad("allocations", "نفس الفاتورة متكررة في التوزيع");
  }
  const input = { ...parsed, allocations: parsed.allocations ?? [] };

  const replay = async () => {
    const prior = await db.supplierPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, supplierId: true } });
    if (prior && prior.supplierId !== input.supplierId) throw new AppError("CONFLICT", "الطلب ده اتسجل قبل كده لمورد تاني");
    return prior ? { paymentId: prior.id, created: false } : null;
  };
  const prior = await replay();
  if (prior) return prior;
  try {
    return await db.$transaction(async (tx) => {
      await lockSupplier(tx, input.supplierId);
      // A twin request that waited for the lock returns the first one's result.
      const twin = await tx.supplierPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, supplierId: true } });
      if (twin) {
        if (twin.supplierId !== input.supplierId) throw new AppError("CONFLICT", "الطلب ده اتسجل قبل كده لمورد تاني");
        return { paymentId: twin.id, created: false };
      }
      await assertPeriodOpen(tx, input.paidAt, "دفعة المورد");
      await assertLinkableAttachment(tx, actor, input.attachmentId);
      if (input.allocations.length === 0) {
        // Oldest first, under the supplier lock; an amount above what is owed would be an advance — refused.
        const open = (await loadObligations(tx, [input.supplierId])).filter((o) => o.remaining > 0n).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
        const owed = open.reduce((sum, o) => sum + o.remaining, 0n);
        if (input.amount > owed) bad("amount", owed > 0n ? `المبلغ أكبر من المستحق للمورد (${formatMoney(owed)}) — الدفعات المقدمة محتاجة موافقة المالك` : "مفيش مستحقات على المورد دلوقتي");
        let left = input.amount;
        for (const o of open) {
          if (left <= 0n) break;
          const take = o.remaining < left ? o.remaining : left;
          input.allocations.push({ target: { kind: o.kind, id: o.id }, amount: take });
          left -= take;
        }
      }
      const obligations = await lockedObligations(tx, input.supplierId, input.allocations.map((a) => a.target));
      input.allocations.forEach((a, i) => {
        const o = obligations.get(`${a.target.kind}:${a.target.id}`);
        if (!o) bad(`allocations.${i}.amount`, "الفاتورة دي مش على المورد ده (أو لسه مسودة / متستلمتش)");
        if (a.amount > o.remaining) bad(`allocations.${i}.amount`, o.remaining > 0n ? `أكبر من الباقي على «${o.label}» (${formatMoney(o.remaining)})` : `«${o.label}» متدفعة بالكامل`);
      });
      const accountId = await accountForNewPayment(tx, input.accountId, input.paidAt);
      const header = await tx.supplierPayment.create({
        data: {
          supplierId: input.supplierId, amount: centsToDecimalString(input.amount), paidAt: dateFromString(input.paidAt), method: input.method, accountId,
          reference: input.reference, attachmentId: input.attachmentId, notes: input.notes, idempotencyKey: input.idempotencyKey, recordedById: actor.id,
        },
        select: { id: true },
      });
      for (const a of input.allocations) {
        await insertOutgoingPayment(tx, actor, {
          kind: a.target.kind, targetId: a.target.id, amount: a.amount, paidAt: input.paidAt, method: input.method, accountId: accountId ?? undefined,
          idempotencyKey: randomUUID(), supplierPaymentId: header.id, reference: input.reference, attachmentId: input.attachmentId, notes: input.notes,
        });
      }
      await recordAudit(tx, {
        userId: actor.id, action: AUDIT_ACTIONS.SUPPLIER_PAYMENT_RECORDED, entityType: "SupplierPayment", entityId: header.id,
        metadata: { supplierId: input.supplierId, amount: centsToDecimalString(input.amount), paidAt: input.paidAt, method: input.method, accountId, reference: input.reference ?? null, allocations: input.allocations.map((a) => ({ ...a.target, amount: centsToDecimalString(a.amount) })) },
      });
      return { paymentId: header.id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await replay();
      if (winner) return winner;
    }
    throw error;
  }
}

/**
 * Reverses a supplier payment entered in error: the header and all its
 * allocations are voided together (kept, with the reason). Refused when the
 * payment's excess was already used as credit elsewhere (undo that first).
 */
export async function voidSupplierPayment(db: PrismaClient, actor: Actor, payload: unknown) {
  assertPermission(actor, "finance:void");
  const input = parse(z.object({ id: z.uuid(), reason: z.string().trim().min(3, "اكتب السبب").max(300) }), payload);
  return db.$transaction(async (tx) => {
    const head = await tx.supplierPayment.findUnique({ where: { id: input.id }, include: { allocations: { select: { id: true, orderCostId: true, procurementId: true, amount: true } } } });
    if (!head) throw new AppError("NOT_FOUND", "الدفعة مش موجودة");
    await lockSupplier(tx, head.supplierId);
    await assertPeriodOpen(tx, head.paidAt, "إلغاء دفعة المورد");
    const { count } = await tx.supplierPayment.updateMany({ where: { id: input.id, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: input.reason } });
    if (count === 0) throw new AppError("CONFLICT", "الدفعة دي ملغية بالفعل");
    await tx.outgoingPayment.updateMany({ where: { supplierPaymentId: input.id, voidedAt: null }, data: { voidedAt: new Date(), voidedById: actor.id, voidReason: input.reason } });
    // No obligation may end up with credit moved out that was never paid.
    const after = await loadObligations(tx, [head.supplierId]);
    const broken = after.find((o) => o.paid < 0n);
    if (broken) throw new AppError("CONFLICT", `جزء من الدفعة دي اتستخدم كرصيد على «${broken.label}» — ألغِ استخدام الرصيد الأول`);
    await recordAudit(tx, {
      userId: actor.id, action: AUDIT_ACTIONS.SUPPLIER_PAYMENT_VOIDED, entityType: "SupplierPayment", entityId: input.id,
      metadata: { supplierId: head.supplierId, amount: centsToDecimalString(toCents(head.amount)), paidAt: dateToString(head.paidAt), reason: input.reason, allocations: head.allocations.map((a) => ({ id: a.id, amount: centsToDecimalString(toCents(a.amount)) })) },
    });
    return { supplierId: head.supplierId };
  });
}

const creditBody = z.object({
  supplierId: z.uuid(),
  idempotencyKey: z.uuid(),
  kind: z.enum(["APPLY", "REFUND"]),
  source: target,
  target: target.optional(),
  amount: money("amount"),
  date: dateSchema,
  method: z.enum(PAYMENT_METHODS as [string, ...string[]]).optional().transform((m) => m as PaymentMethod | undefined),
  accountId: z.uuid().optional().or(z.literal("").transform(() => undefined)),
  reference: optional(80),
  reason: z.string().trim().min(3, "اكتب السبب").max(500),
});

/**
 * Uses a supplier credit (an obligation paid above its value, e.g. goods
 * returned after payment):
 *  APPLY  → settles another open obligation of the same supplier (no cash);
 *  REFUND → the supplier pays the excess back (cash IN to a treasury account).
 */
export async function applySupplierCredit(db: PrismaClient, actor: Actor, payload: unknown): Promise<{ id: string; created: boolean }> {
  assertPermission(actor, "payables:pay");
  const input = parse(creditBody, payload);
  if (input.kind === "APPLY" && !input.target) bad("target", "اختار الفاتورة اللي هيتخصم منها الرصيد");
  const prior = await db.supplierCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  try {
    return await db.$transaction(async (tx) => {
      await lockSupplier(tx, input.supplierId);
      const twin = await tx.supplierCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (twin) return { id: twin.id, created: false };
      await assertPeriodOpen(tx, input.date, "حركة رصيد المورد");
      const obligations = await lockedObligations(tx, input.supplierId, [input.source, ...(input.target ? [input.target] : [])]);
      const src = obligations.get(`${input.source.kind}:${input.source.id}`);
      if (!src) bad("source", "مفيش رصيد على الفاتورة دي");
      if (input.amount > src.credit) bad("amount", src.credit > 0n ? `الرصيد المتاح على «${src.label}» ${formatMoney(src.credit)} بس` : `مفيش رصيد على «${src.label}»`);
      let outgoingPaymentId: string | null = null;
      if (input.kind === "APPLY") {
        const dst = obligations.get(`${input.target!.kind}:${input.target!.id}`);
        if (!dst) bad("target", "الفاتورة دي مش على المورد ده");
        if (input.amount > dst.remaining) bad("amount", `أكبر من الباقي على «${dst.label}» (${formatMoney(dst.remaining)})`);
        outgoingPaymentId = (await insertOutgoingPayment(tx, actor, { kind: input.target!.kind, targetId: input.target!.id, amount: input.amount, paidAt: input.date, method: "SUPPLIER_CREDIT", idempotencyKey: randomUUID(), notes: input.reason })).id;
      }
      const accountId = input.kind === "REFUND" ? await accountForNewPayment(tx, input.accountId, input.date) : null;
      const entry = await tx.supplierCreditEntry.create({
        data: {
          supplierId: input.supplierId, kind: input.kind, amount: centsToDecimalString(input.amount), entryDate: dateFromString(input.date),
          sourceCostId: input.source.kind === "cost" ? input.source.id : null, sourceProcurementId: input.source.kind === "purchase" ? input.source.id : null,
          outgoingPaymentId, accountId, method: input.kind === "REFUND" ? (input.method ?? "CASH") : null, reference: input.reference, reason: input.reason,
          idempotencyKey: input.idempotencyKey, recordedById: actor.id,
        },
        select: { id: true },
      });
      await recordAudit(tx, {
        userId: actor.id, action: AUDIT_ACTIONS.SUPPLIER_CREDIT_RECORDED, entityType: "SupplierCreditEntry", entityId: entry.id,
        metadata: { supplierId: input.supplierId, kind: input.kind, amount: centsToDecimalString(input.amount), source: input.source, target: input.target ?? null, accountId, date: input.date, reason: input.reason },
      });
      return { id: entry.id, created: true };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await db.supplierCreditEntry.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (winner) return { id: winner.id, created: false };
    }
    throw error;
  }
}

/** Supplier list helper: open obligations to pick from in the payment form. */
export async function openObligations(db: DbClient, actor: Actor, supplierId: string) {
  assertPermission(actor, "payables:pay");
  const all = await loadObligations(db, [supplierId]);
  return all.map((o) => ({ ...o, amount: centsToDecimalString(o.amount), paid: centsToDecimalString(o.paid), remaining: centsToDecimalString(o.remaining), credit: centsToDecimalString(o.credit) }));
}
