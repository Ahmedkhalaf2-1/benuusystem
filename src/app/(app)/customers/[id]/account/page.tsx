import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { collectPaymentAction, customerCreditAction, voidCustomerCreditAction, voidReceiptAction } from "@/app/(app)/accounts/finance-actions";
import { AttachmentInput } from "@/components/finance/attachment-input";
import { MoneyMoveFields } from "@/components/finance/money-move-fields";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr, isValidDateString } from "@/lib/dates";
import { formatMoneyString, toCents } from "@/lib/money";
import { formatOrderNumber, ORDER_STATUS_LABELS, PAYMENT_METHOD_LABELS } from "@/lib/orders/labels";
import { getCustomerStatement, openInvoices } from "@/server/services/customer-account-service";
import { listAccountOptions } from "@/server/services/treasury-service";
import { MoneyText } from "@/components/ds/money-text";

export const metadata: Metadata = { title: "حساب العميل" };

const CREDIT_KIND: Record<string, string> = { ADVANCE: "دفعة مقدمة (رصيد دائن)", FROM_ORDER: "زيادة اتحولت رصيد دائن", APPLY: "رصيد اتخصم على فاتورة", REFUND: "فلوس رجعت للعميل" };

/**
 * «كشف حساب العميل»: every invoice (with its revisions), payments, receipts,
 * credits and refunds — balances derived from the records, never cached.
 */
export default async function CustomerAccountPage(props: PageProps<"/customers/[id]/account">) {
  const user = await requirePermission("customers:view-balances");
  const { id } = await props.params;
  const sp = await props.searchParams;
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : undefined;
  const to = typeof sp.to === "string" && isValidDateString(sp.to) ? sp.to : undefined;
  const s = /^[0-9a-f-]{36}$/i.test(id) ? await getCustomerStatement(prisma, user, id, { from, to }) : null;
  if (!s) notFound();
  const canCollect = hasPermission(user, "payments:record");
  const canRefund = hasPermission(user, "payments:refund");
  const canVoid = hasPermission(user, "payments:void");
  const open = canCollect ? await openInvoices(prisma, user, id) : null;
  const accounts = canCollect ? await listAccountOptions(prisma, user) : [];
  const excessOrders = s.orders.filter((o) => toCents(o.excess) > 0n);
  const credit = toCents(s.totals.credit);
  const exportHref = `/api/exports/customer-statement?id=${s.customer.id}${from ? `&from=${from}` : ""}${to ? `&to=${to}` : ""}`;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title={`كشف حساب — ${s.customer.name}`} backHref={`/customers/${s.customer.id}`} backLabel="العميل" subtitle={s.customer.phone ?? undefined} />

      <section className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="customer-totals">
        {[
          ["إجمالي الفواتير", s.totals.sales],
          ["المحصّل", s.totals.collected],
          ["المتبقي على العميل", s.totals.outstanding],
          ["رصيد دائن للعميل", s.totals.credit],
        ].map(([label, value]) => (
          <div key={label} className="rounded-2xl border border-line bg-surface p-3 text-center">
            <p className="text-xs text-graphite">{label}</p>
            <p className="tabular mt-1 font-display text-lg font-semibold"><MoneyText>{formatMoneyString(value!)}</MoneyText></p>
          </div>
        ))}
      </section>
      {toCents(s.totals.excess) > 0n && <p className="rounded-xl bg-warning-soft p-3 text-sm">فيه {formatMoneyString(s.totals.excess)} مدفوعة زيادة عن الفواتير — محتاجة قرار: ترجع للعميل أو تتسجل رصيد دائن (تحت).</p>}

      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-line bg-surface p-3" method="get">
        <Inline label="من">
          <input type="date" name="from" defaultValue={from} className={inputClass} />
        </Inline>
        <Inline label="إلى">
          <input type="date" name="to" defaultValue={to} className={inputClass} />
        </Inline>
        <button className="h-11 rounded-xl border border-line px-4 font-semibold">عرض</button>
        {hasPermission(user, "finance:export") && (
          <a href={exportHref} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">CSV</a>
        )}
        {hasPermission(user, "documents:customer-financial") && (
          <a href={`/api/documents/customers/${s.customer.id}/statement`} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">PDF</a>
        )}
      </form>

      <section className="rounded-2xl border border-line bg-surface p-4" data-testid="customer-invoices">
        <h2 className="mb-2 font-display font-semibold">الفواتير</h2>
        <ul className="divide-y divide-hairline text-sm">
          {s.orders.map((o) => (
            <li key={o.orderId} className="py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Link href={`/orders/${o.orderId}`} className="font-semibold underline-offset-4 hover:underline">
                  {formatOrderNumber(o.number)} — {o.title}
                </Link>
                <span className="text-xs text-graphite">{formatDateAr(o.receivedDate)} · {ORDER_STATUS_LABELS[o.status]}</span>
              </div>
              <p className="tabular text-graphite">
                الفاتورة {formatMoneyString(o.invoice)}
                {o.originalTotal !== o.invoice && <> (الأصلية {formatMoneyString(o.originalTotal)})</>} · المحصّل {formatMoneyString(o.collected)} · المتبقي <b className="text-ink">{formatMoneyString(o.outstanding)}</b>
                {toCents(o.excess) > 0n && <b className="text-red"> · زيادة {formatMoneyString(o.excess)}</b>}
              </p>
              {o.revisions.length > 0 && (
                <p className="text-xs text-graphite">تعديلات: {o.revisions.map((r) => `${formatDateAr(r.at)} ${formatMoneyString(r.totalBefore)} ← ${formatMoneyString(r.totalAfter)}${r.reason ? ` (${r.reason})` : ""}`).join(" · ")}</p>
              )}
            </li>
          ))}
          {s.orders.length === 0 && <li className="py-2 text-graphite">مفيش فواتير في الفترة دي.</li>}
        </ul>
      </section>

      {canCollect && open && (
        <details className="rounded-2xl border border-line bg-surface" open={open.invoices.length > 0}>
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">تحصيل دفعة من العميل</summary>
          <div className="px-4 pb-4">
            <ActionForm action={collectPaymentAction} submitLabel="سجّل التحصيل" successText="اتسجل التحصيل ✓">
              <input type="hidden" name="customerId" value={s.customer.id} />
              <Inline label="المبلغ المستلم">
                <input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
              <MoneyMoveFields accounts={accounts} />
              <fieldset className="space-y-2" data-testid="collect-allocations">
                <legend className="text-sm font-semibold">وزّع المبلغ على الفواتير</legend>
                {open.invoices.map((inv) => (
                  <label key={inv.orderId} className="flex items-center justify-between gap-2 rounded-xl bg-well p-2 text-sm">
                    <span>
                      {formatOrderNumber(inv.number)} — {inv.title}
                      <span className="block text-xs text-graphite">الفاتورة {formatMoneyString(inv.invoice)} · المدفوع {formatMoneyString(inv.collected)} · المتبقي {formatMoneyString(inv.outstanding)}</span>
                    </span>
                    <input name={`alloc_${inv.orderId}`} inputMode="decimal" dir="ltr" placeholder="0" aria-label={`المبلغ على ${formatOrderNumber(inv.number)}`} className={`${inputClass} w-32 text-left`} />
                  </label>
                ))}
                {open.invoices.length === 0 && <p className="text-sm text-graphite">مفيش فواتير عليها فلوس.</p>}
              </fieldset>
              {canRefund && (
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="keepRemainderAsCredit" className="mt-1 size-4" />
                  <span>الجزء اللي مش متوزع على فواتير يتسجل رصيد دائن للعميل (دفعة مقدمة)</span>
                </label>
              )}
              <AttachmentInput kind="PAYMENT_PROOF" />
              <Inline label="ملاحظات">
                <input name="notes" maxLength={500} className={inputClass} />
              </Inline>
            </ActionForm>
          </div>
        </details>
      )}

      {(canRefund || (canCollect && credit > 0n)) && (excessOrders.length > 0 || credit > 0n) && (
        <details className="rounded-2xl border border-line bg-surface">
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">رصيد دائن / استرداد</summary>
          <div className="space-y-4 px-4 pb-4">
            <ActionForm action={customerCreditAction} submitLabel="سجّل">
              <input type="hidden" name="customerId" value={s.customer.id} />
              <Inline label="العملية">
                <select name="action" className={inputClass} required>
                  {credit > 0n && canCollect && <option value="APPLY">خصم من الرصيد الدائن على فاتورة</option>}
                  {canRefund && excessOrders.length > 0 && <option value="TO_CREDIT">زيادة على أوردر ← رصيد دائن</option>}
                  {canRefund && <option value="REFUND">رجّع فلوس للعميل</option>}
                </select>
              </Inline>
              <Inline label="الأوردر" hint="للخصم: الفاتورة اللي هتتدفع. للاسترداد: سيبه فاضي لو من الرصيد الدائن">
                <select name="orderId" className={inputClass}>
                  <option value="">—</option>
                  {s.orders.filter((o) => toCents(o.outstanding) > 0n || toCents(o.excess) > 0n).map((o) => (
                    <option key={o.orderId} value={o.orderId}>
                      {formatOrderNumber(o.number)} — {toCents(o.excess) > 0n ? `زيادة ${formatMoneyString(o.excess)}` : `متبقي ${formatMoneyString(o.outstanding)}`}
                    </option>
                  ))}
                </select>
              </Inline>
              <Inline label="المبلغ">
                <input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
              <MoneyMoveFields accounts={accounts} dateName="date" />
              <AttachmentInput kind="PAYMENT_PROOF" />
              <Inline label="السبب">
                <input name="reason" required minLength={3} maxLength={500} className={inputClass} />
              </Inline>
            </ActionForm>
          </div>
        </details>
      )}

      <section className="rounded-2xl border border-line bg-surface p-4" data-testid="customer-payments">
        <h2 className="mb-2 font-display font-semibold">الدفعات</h2>
        <ul className="divide-y divide-hairline text-sm">
          {s.payments.map((p) => (
            <li key={p.id} className={`flex flex-wrap justify-between gap-2 py-1.5 ${p.voided ? "text-graphite line-through" : ""}`}>
              <span>
                {formatDateAr(p.date)} · {formatOrderNumber(p.orderNumber)} · {PAYMENT_METHOD_LABELS[p.method]}
                {p.accountName ? ` · ${p.accountName}` : ""}
                {p.reference ? ` · ${p.reference}` : ""}
                {p.isAdvance ? " · مقدم" : ""}
                {p.attachmentId && (
                  <a href={`/api/finance/attachments/${p.attachmentId}`} className="ms-1 underline">إيصال</a>
                )}
              </span>
              <span className="tabular font-semibold">{formatMoneyString(p.amount)}</span>
            </li>
          ))}
          {s.payments.length === 0 && <li className="py-2 text-graphite">مفيش دفعات.</li>}
        </ul>
      </section>

      {(s.receipts.length > 0 || s.credits.length > 0) && (
        <section className="space-y-3 rounded-2xl border border-line bg-surface p-4" data-testid="customer-credits">
          <h2 className="font-display font-semibold">التحصيلات والرصيد الدائن</h2>
          <ul className="divide-y divide-hairline text-sm">
            {s.receipts.map((r) => (
              <li key={r.id} className={`flex flex-wrap items-center justify-between gap-2 py-1.5 ${r.voided ? "text-graphite line-through" : ""}`}>
                <span>تحصيل {formatDateAr(r.date)} · {PAYMENT_METHOD_LABELS[r.method]}{r.accountName ? ` · ${r.accountName}` : ""} — {formatMoneyString(r.amount)}</span>
                {canVoid && !r.voided && (
                  <ActionForm action={voidReceiptAction} submitLabel="إلغاء (اتسجل غلط)" variant="outline" confirm="إلغاء التحصيل ده وكل توزيعه؟">
                    <input type="hidden" name="id" value={r.id} />
                    <input type="hidden" name="customerId" value={s.customer.id} />
                    <input name="reason" required minLength={3} placeholder="السبب" aria-label="سبب الإلغاء" className={inputClass} />
                  </ActionForm>
                )}
              </li>
            ))}
            {s.credits.map((c) => (
              <li key={c.id} className={`flex flex-wrap items-center justify-between gap-2 py-1.5 ${c.voided ? "text-graphite line-through" : ""}`}>
                <span>
                  {CREDIT_KIND[c.kind] ?? c.kind} · {formatDateAr(c.date)}
                  {c.orderNumber ? ` · ${formatOrderNumber(c.orderNumber)}` : ""}
                  {c.accountName ? ` · ${c.accountName}` : ""} — {formatMoneyString(c.amount)}
                  {c.reason ? <span className="block text-xs text-graphite">{c.reason}</span> : null}
                </span>
                {canVoid && !c.voided && c.kind !== "ADVANCE" && (
                  <ActionForm action={voidCustomerCreditAction} submitLabel="إلغاء" variant="outline" confirm="إلغاء الحركة دي؟">
                    <input type="hidden" name="id" value={c.id} />
                    <input type="hidden" name="customerId" value={s.customer.id} />
                    <input name="reason" required minLength={3} placeholder="السبب" aria-label="سبب الإلغاء" className={inputClass} />
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {s.designs.length > 0 && (
        <section className="rounded-2xl border border-line bg-surface p-4">
          <h2 className="mb-2 font-display font-semibold">تصميمات العميل</h2>
          <ul className="flex flex-wrap gap-2 text-sm">
            {s.designs.map((d) => (
              <li key={d.id}>
                <a href={`/api/designs/${d.id}/file`} className="rounded-lg bg-well px-2 py-1 underline-offset-4 hover:underline">{d.title}</a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {s.customer.notes && <p className="rounded-2xl bg-well p-3 text-sm">{s.customer.notes}</p>}
    </div>
  );
}
