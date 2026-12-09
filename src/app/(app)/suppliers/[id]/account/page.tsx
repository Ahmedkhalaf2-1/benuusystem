import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { paySupplierAction, supplierCreditAction, voidSupplierPaymentAction } from "@/app/(app)/accounts/finance-actions";
import { AttachmentInput } from "@/components/finance/attachment-input";
import { MoneyMoveFields } from "@/components/finance/money-move-fields";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr, isValidDateString } from "@/lib/dates";
import { formatMoneyString, toCents } from "@/lib/money";
import { formatOrderNumber, PAYMENT_METHOD_LABELS } from "@/lib/orders/labels";
import { getSupplierStatement } from "@/server/services/supplier-account-service";
import { listAccountOptions } from "@/server/services/treasury-service";
import { redirect } from "next/navigation";
import { MoneyText } from "@/components/ds/money-text";

export const metadata: Metadata = { title: "حساب المورد" };

/**
 * «حساب المورد»: inventory purchases (received goods) and booked order costs in
 * ONE payable; payments allocated to them; returns / credits / refunds.
 */
export default async function SupplierAccountPage(props: PageProps<"/suppliers/[id]/account">) {
  const user = await requireUser();
  if (!hasPermission(user, "suppliers:view-balances") && !hasPermission(user, "inventory:view-costs")) redirect("/no-access");
  const { id } = await props.params;
  const sp = await props.searchParams;
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : undefined;
  const to = typeof sp.to === "string" && isValidDateString(sp.to) ? sp.to : undefined;
  const s = /^[0-9a-f-]{36}$/i.test(id) ? await getSupplierStatement(prisma, user, id, { from, to }) : null;
  if (!s) notFound();
  const canPay = hasPermission(user, "payables:pay");
  const canVoid = hasPermission(user, "finance:void");
  const accounts = canPay ? await listAccountOptions(prisma, user) : [];
  const open = s.obligations.filter((o) => toCents(o.remaining) > 0n);
  const withCredit = s.obligations.filter((o) => toCents(o.credit) > 0n);
  const label = (o: (typeof s.obligations)[number]) => `${o.label}${o.orderNumber ? ` — ${formatOrderNumber(o.orderNumber)}` : ""}`;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title={`حساب المورد — ${s.supplier.name}`} backHref={`/suppliers/${s.supplier.id}`} backLabel="المورد" subtitle={s.supplier.phone ?? undefined} />
      <section className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="supplier-totals">
        {[
          ["المستحق عليه (مشتريات + خدمات)", s.totals.obligations],
          ["اتدفع", s.totals.paid],
          [toCents(s.totals.balance) >= 0n ? "الباقي له" : "رصيد لينا عنده", toCents(s.totals.balance) >= 0n ? s.totals.balance : s.totals.balance.replace("-", "")],
          ["رصيد دائن متاح", s.totals.credit],
        ].map(([l, v]) => (
          <div key={l} className="rounded-2xl border border-line bg-surface p-3 text-center">
            <p className="text-xs text-graphite">{l}</p>
            <p className="tabular mt-1 font-display text-lg font-semibold"><MoneyText>{formatMoneyString(v!)}</MoneyText></p>
          </div>
        ))}
      </section>

      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-line bg-surface p-3" method="get">
        <Inline label="من"><input type="date" name="from" defaultValue={from} className={inputClass} /></Inline>
        <Inline label="إلى"><input type="date" name="to" defaultValue={to} className={inputClass} /></Inline>
        <button className="h-11 rounded-xl border border-line px-4 font-semibold">عرض</button>
        {hasPermission(user, "finance:export") && (
          <a href={`/api/exports/supplier-statement?id=${s.supplier.id}${from ? `&from=${from}` : ""}${to ? `&to=${to}` : ""}`} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">CSV</a>
        )}
      </form>

      <section className="rounded-2xl border border-line bg-surface p-4" data-testid="supplier-obligations">
        <h2 className="mb-2 font-display font-semibold">المستحقات</h2>
        <ul className="divide-y divide-hairline text-sm">
          {s.obligations.map((o) => (
            <li key={`${o.kind}:${o.id}`} className="py-2">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="font-semibold">
                  {o.kind === "purchase" ? "مشتريات مخزن" : "تكلفة أوردر"} · {label(o)}
                </span>
                <span className="text-xs text-graphite">{formatDateAr(o.date)}</span>
              </div>
              <p className="tabular text-graphite">
                {o.quantity ? `${o.quantity} × ${o.unitCost ?? "—"} = ` : ""}
                {formatMoneyString(o.amount)} · اتدفع {formatMoneyString(o.paid)} · الباقي <b className="text-ink">{formatMoneyString(o.remaining)}</b>
                {toCents(o.credit) > 0n && <b className="text-success-ink"> · رصيد لينا {formatMoneyString(o.credit)}</b>}
                {o.orderId && (
                  <Link href={`/orders/${o.orderId}`} className="ms-2 underline">الأوردر</Link>
                )}
              </p>
            </li>
          ))}
          {s.obligations.length === 0 && <li className="py-2 text-graphite">مفيش مستحقات. (طلب الشراء مش بيبقى مستحق غير لما البضاعة تتستلم.)</li>}
        </ul>
      </section>

      {canPay && open.length > 0 && (
        <details className="rounded-2xl border border-line bg-surface" open>
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">ادفع للمورد</summary>
          <div className="px-4 pb-4">
            <ActionForm action={paySupplierAction} submitLabel="سجّل الدفعة" successText="اتسجلت الدفعة ✓">
              <input type="hidden" name="supplierId" value={s.supplier.id} />
              <Inline label="المبلغ المدفوع" hint="لازم يساوي مجموع التوزيع تحت">
                <input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
              <MoneyMoveFields accounts={accounts} />
              <fieldset className="space-y-2" data-testid="pay-allocations">
                <legend className="text-sm font-semibold">على أنهي مستحقات</legend>
                {open.map((o) => (
                  <label key={`${o.kind}:${o.id}`} className="flex items-center justify-between gap-2 rounded-xl bg-well p-2 text-sm">
                    <span>
                      {label(o)}
                      <span className="block text-xs text-graphite">الباقي {formatMoneyString(o.remaining)}</span>
                    </span>
                    <input name={`alloc_${o.kind}:${o.id}`} inputMode="decimal" dir="ltr" placeholder="0" aria-label={`المبلغ على ${o.label}`} className={`${inputClass} w-32 text-left`} />
                  </label>
                ))}
              </fieldset>
              <AttachmentInput kind="PAYMENT_PROOF" />
              <Inline label="ملاحظات"><input name="notes" maxLength={500} className={inputClass} /></Inline>
            </ActionForm>
          </div>
        </details>
      )}

      {canPay && withCredit.length > 0 && (
        <details className="rounded-2xl border border-line bg-surface">
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">استخدام رصيدنا عند المورد</summary>
          <div className="px-4 pb-4">
            <ActionForm action={supplierCreditAction} submitLabel="سجّل">
              <input type="hidden" name="supplierId" value={s.supplier.id} />
              <Inline label="العملية">
                <select name="kind" className={inputClass}>
                  <option value="APPLY">خصمه من مستحق تاني</option>
                  <option value="REFUND">المورد رجّع الفلوس</option>
                </select>
              </Inline>
              <Inline label="الرصيد من">
                <select name="source" className={inputClass} required>
                  {withCredit.map((o) => (
                    <option key={o.id} value={`${o.kind}:${o.id}`}>{label(o)} — {formatMoneyString(o.credit)}</option>
                  ))}
                </select>
              </Inline>
              <Inline label="على (للخصم بس)">
                <select name="target" className={inputClass}>
                  <option value="">—</option>
                  {open.map((o) => (
                    <option key={o.id} value={`${o.kind}:${o.id}`}>{label(o)} — باقي {formatMoneyString(o.remaining)}</option>
                  ))}
                </select>
              </Inline>
              <Inline label="المبلغ"><input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} /></Inline>
              <MoneyMoveFields accounts={accounts} dateName="date" />
              <Inline label="السبب"><input name="reason" required minLength={3} maxLength={500} className={inputClass} /></Inline>
            </ActionForm>
          </div>
        </details>
      )}

      <section className="rounded-2xl border border-line bg-surface p-4" data-testid="supplier-payments">
        <h2 className="mb-2 font-display font-semibold">المدفوعات</h2>
        <ul className="divide-y divide-hairline text-sm">
          {s.payments.map((p) => (
            <li key={p.id} className={`py-2 ${p.voided ? "text-graphite line-through" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {formatDateAr(p.date)} · {PAYMENT_METHOD_LABELS[p.method]}{p.accountName ? ` · ${p.accountName}` : ""}{p.reference ? ` · ${p.reference}` : ""}
                  {p.attachmentId && <a href={`/api/finance/attachments/${p.attachmentId}`} className="ms-1 underline">إيصال</a>}
                </span>
                <span className="tabular font-semibold">{formatMoneyString(p.amount)}</span>
              </div>
              <p className="text-xs text-graphite">{p.allocations.map((a) => `${a.label}: ${formatMoneyString(a.amount)}`).join(" · ")}</p>
              {canVoid && !p.voided && !p.legacy && (
                <ActionForm action={voidSupplierPaymentAction} submitLabel="إلغاء (اتسجلت غلط)" variant="outline" confirm="إلغاء الدفعة دي وكل توزيعها؟">
                  <input type="hidden" name="id" value={p.id} />
                  <input type="hidden" name="supplierId" value={s.supplier.id} />
                  <input name="reason" required minLength={3} placeholder="السبب" aria-label="سبب الإلغاء" className={inputClass} />
                </ActionForm>
              )}
            </li>
          ))}
          {s.payments.length === 0 && <li className="py-2 text-graphite">مفيش مدفوعات.</li>}
        </ul>
        {s.credits.length > 0 && (
          <ul className="mt-3 divide-y divide-hairline text-sm">
            {s.credits.map((c) => (
              <li key={c.id} className={`py-1.5 ${c.voided ? "text-graphite line-through" : ""}`}>
                {c.kind === "APPLY" ? `رصيد اتخصم: من ${c.source} على ${c.target}` : `المورد رجّع فلوس من ${c.source}${c.accountName ? ` (${c.accountName})` : ""}`} — {formatMoneyString(c.amount)} · {formatDateAr(c.date)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
