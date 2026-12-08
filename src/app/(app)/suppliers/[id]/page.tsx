import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil, Phone } from "lucide-react";
import { voidOutgoingPaymentAction } from "@/app/(app)/finance/actions";
import { SettlementBadge } from "@/components/finance/settlement-badge";
import { VoidRecordForm } from "@/components/finance/void-record-form";
import { Flash } from "@/components/flash";
import { PageHeader } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr, formatDateTimeAr } from "@/lib/dates";
import { COST_CATEGORY_LABELS } from "@/lib/finance/labels";
import { formatMoneyString, toCents } from "@/lib/money";
import { formatOrderNumber, PAYMENT_METHOD_LABELS } from "@/lib/orders/labels";
import { cn } from "@/lib/utils";
import { getSupplierDetails } from "@/server/services/supplier-service";
import { supplierStats } from "@/server/services/insights-service";
import { listAccountOptions } from "@/server/services/treasury-service";
import { paySupplierAction } from "@/app/(app)/accounts/finance-actions";
import { AttachmentInput } from "@/components/finance/attachment-input";
import { MoneyMoveFields } from "@/components/finance/money-move-fields";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { getMaterialConsumption } from "@/server/services/material-report-service";
import { Input } from "@/components/ui/input";
import { isValidDateString, monthRange, todayDateString } from "@/lib/dates";
import { SALE_UNIT_LABELS } from "@/lib/orders/work-kinds";

export const metadata: Metadata = { title: "المورد" };

const FLASH: Record<string, string> = {
  created: "تم حفظ المورد ✓",
  updated: "تم حفظ التعديلات ✓",
  "paid-out": "تم تسجيل الدفعة ✓",
  "payment-voided": "تم إلغاء الدفعة",
};

export default async function SupplierPage(props: PageProps<"/suppliers/[id]">) {
  const user = await requirePermission("suppliers:view-balances");
  const { id } = await props.params;
  const sp = await props.searchParams;
  const { saved } = sp;
  const supplier = /^[0-9a-f-]{36}$/i.test(id) ? await getSupplierDetails(prisma, user, id) : null;
  if (!supplier) notFound();
  // Material consumption from this supplier in a period (cost entries with a used quantity).
  const month = monthRange(todayDateString());
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : month.from;
  const to = typeof sp.to === "string" && isValidDateString(sp.to) ? sp.to : month.to;
  const consumption = hasPermission(user, "costs:view") && from <= to ? await getMaterialConsumption(prisma, user, { from, to, supplierId: supplier.id }) : null;

  const canPay = hasPermission(user, "payables:pay");
  const [stats, accounts] = await Promise.all([
    supplierStats(prisma, [supplier.id]).then((m) => m.get(supplier.id) ?? null),
    canPay ? listAccountOptions(prisma, user) : Promise.resolve([]),
  ]);
  const canVoid = hasPermission(user, "finance:void");
  const unpaid = supplier.purchases.filter((p) => !p.voided && toCents(p.remaining) > 0n);

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Flash message={typeof saved === "string" ? FLASH[saved] : undefined} />
      <PageHeader
        title={supplier.name}
        backHref="/suppliers"
        backLabel="الموردين"
        subtitle={
          supplier.phone ? (
            <a href={`tel:${supplier.phone.replace(/[^\d+]/g, "")}`} dir="ltr" className="inline-flex items-center gap-1.5">
              <Phone className="size-4" aria-hidden="true" />
              {supplier.phone}
            </a>
          ) : undefined
        }
        action={
          hasPermission(user, "suppliers:manage") && (
            <Link href={`/suppliers/${supplier.id}/edit`} className={buttonVariants({ variant: "outline", className: "shrink-0" })}>
              <Pencil className="size-4" aria-hidden="true" />
              تعديل
            </Link>
          )
        }
      />

      {stats && (
        <section className="space-y-2 rounded-2xl border border-line bg-surface p-4" data-testid="supplier-progress">
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="font-semibold">نسبة السداد</span>
            <span className="tabular font-display text-lg font-semibold">{stats.settledPercent === null ? "—" : `${stats.settledPercent}%`}</span>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={stats.settledPercent ?? 0} aria-label="نسبة السداد">
            <span className="block h-full rounded-full bg-success-solid" style={{ width: `${stats.settledPercent ?? 0}%` }} />
          </div>
          <dl className="grid grid-cols-3 gap-2 text-center text-xs">
            <div><dt className="text-graphite">إجمالي المستحقات</dt><dd className="tabular font-semibold">{formatMoneyString(stats.obligations)}</dd></div>
            <div><dt className="text-graphite">اتدفع</dt><dd className="tabular font-semibold text-green-ink">{formatMoneyString(stats.paid)}</dd></div>
            <div><dt className="text-graphite">الباقي</dt><dd className="tabular font-semibold text-amber-ink">{formatMoneyString(stats.outstanding)}</dd></div>
          </dl>
          {stats.settledPercent === null && <p className="text-xs text-graphite">مفيش مستحقات على المورد ده لسه.</p>}
          {Object.keys(stats.supplied).length > 0 && (
            <p className="text-xs text-graphite">
              اتورد منه:{" "}
              {Object.entries(stats.supplied).map(([u, q]) => (
                <b key={u} className="tabular ms-1 text-ink">{formatStock(decimalToMilli(q), u)}</b>
              ))}
            </p>
          )}
        </section>
      )}
      {canPay && stats && toCents(stats.outstanding) > 0n && (
        <details className="rounded-2xl border-2 border-violet/40 bg-surface" data-testid="pay-supplier">
          <summary className="flex min-h-14 cursor-pointer list-none items-center justify-center gap-2 font-display text-lg font-semibold text-violet [&::-webkit-details-marker]:hidden">دفع دفعة</summary>
          <div className="px-4 pb-4">
            <ActionForm action={paySupplierAction} submitLabel="سجّل الدفعة" successText="اتسجلت الدفعة ✓">
              <input type="hidden" name="supplierId" value={supplier.id} />
              <Inline label="المبلغ" hint={`المستحق ${formatMoneyString(stats.outstanding)} — بيتوزع على الأقدم الأول`}>
                <input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
              <MoneyMoveFields accounts={accounts} />
              <AttachmentInput kind="PAYMENT_PROOF" />
              <Inline label="ملاحظات"><input name="notes" maxLength={500} className={inputClass} /></Inline>
            </ActionForm>
          </div>
        </details>
      )}

      <Link href={`/suppliers/${supplier.id}/account`} className="flex min-h-12 items-center justify-between rounded-2xl border border-line bg-surface px-4 font-semibold hover:bg-well" data-testid="supplier-account-link">
        حساب المورد (مشتريات المخزن + الخدمات) والدفع
        <span aria-hidden="true">←</span>
      </Link>
      <section className="rounded-2xl bg-surface border border-line p-4">
        <dl className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded-2xl bg-well p-3">
            <dt className="text-xs text-muted-foreground">اشترينا منه</dt>
            <dd className="mt-1 whitespace-nowrap text-sm font-bold sm:text-base">{formatMoneyString(supplier.totals.purchased)}</dd>
          </div>
          <div className="rounded-2xl bg-green-soft p-3">
            <dt className="text-xs text-green-ink">دفعناله</dt>
            <dd className="mt-1 whitespace-nowrap text-sm font-bold text-green-ink sm:text-base" data-testid="supplier-paid">
              {formatMoneyString(supplier.totals.paid)}
            </dd>
          </div>
          <div className="rounded-2xl bg-amber-soft p-3">
            <dt className="text-xs text-amber-ink">لسه ليه</dt>
            <dd className="mt-1 whitespace-nowrap text-sm font-bold text-amber-ink sm:text-base" data-testid="supplier-outstanding">
              {formatMoneyString(supplier.totals.outstanding)}
            </dd>
          </div>
        </dl>
      </section>

      {unpaid.length > 0 && canPay && (
        <section className="rounded-2xl bg-amber-soft/70 p-4">
          <h2 className="mb-1 font-display text-[1.05rem] font-semibold">تسجيل دفعة للمورد</h2>
          <p className="mb-3 text-sm text-muted-foreground">اختار الحاجة اللي بتدفع تمنها:</p>
          <ul className="space-y-2">
            {unpaid.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/costs/${p.id}/pay?from=supplier`}
                  className="flex items-center justify-between gap-3 rounded-2xl bg-surface p-3 border border-line transition-shadow hover:border-line-strong active:scale-[0.99]"
                >
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{p.description ?? COST_CATEGORY_LABELS[p.category]}</p>
                    <p className="text-xs text-muted-foreground">
                      <span dir="ltr">{formatOrderNumber(p.orderNumber)}</span> · {p.customerName} · {formatDateAr(p.costDate)}
                    </p>
                  </div>
                  <div className="shrink-0 text-end">
                    <p className="text-[0.7rem] text-muted-foreground">لسه</p>
                    <p className="whitespace-nowrap font-bold text-amber-ink">{formatMoneyString(p.remaining)}</p>
                  </div>
                  <span className={buttonVariants({ size: "sm", className: "h-9 shrink-0 px-3" })}>ادفع</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {consumption && (
        <section className="rounded-2xl border border-line bg-surface p-4" id="consumption" aria-labelledby="consumption-heading">
          <h2 id="consumption-heading" className="mb-2 font-display text-[1.05rem] font-semibold">الخامات المستخدمة من المورد ده</h2>
          <form method="get" className="mb-3 flex flex-wrap items-end gap-2 text-sm">
            <label>
              من
              <Input type="date" name="from" defaultValue={from} className="mt-1" />
            </label>
            <label>
              لحد
              <Input type="date" name="to" defaultValue={to} className="mt-1" />
            </label>
            <button type="submit" className="h-11 rounded-xl border border-line px-4 font-semibold">
              عرض
            </button>
          </form>
          {consumption.rows.length === 0 ? (
            <p className="rounded-xl bg-well p-3 text-sm text-graphite">مفيش استهلاك متسجل من المورد ده في الفترة دي.</p>
          ) : (
            <ul className="divide-y divide-hairline text-sm">
              {consumption.rows.map((r) => (
                <li key={r.key} className="py-2.5">
                  <p className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-semibold">
                      {r.materialName}
                      {r.materialVariant && <span className="font-normal text-graphite"> — {r.materialVariant}</span>}
                    </span>
                    <span className="tabular">
                      {r.quantity} {SALE_UNIT_LABELS[r.unit] ?? r.unit} · {formatMoneyString(r.total)}
                      {r.draftTotal !== "0.00" && <span className="ms-1 rounded-full bg-warning-soft px-1.5 text-xs text-warning-ink">منها {formatMoneyString(r.draftTotal)} مسودة</span>}
                    </span>
                  </p>
                  <p className="text-xs text-graphite">
                    {r.orders.map((o) => (
                      <Link key={o.id} href={`/costs/orders/${o.id}`} className="me-2 hover:text-violet">
                        {formatOrderNumber(o.number)} ({o.quantity})
                      </Link>
                    ))}
                  </p>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-graphite">إجمالي تكلفة الاستهلاك في الفترة: <b className="tabular">{formatMoneyString(consumption.totals.total)}</b>. المستحق والمدفوع والباقي فوق بيشمل التكاليف المتسجلة (المقفولة) بس — المسودات مش مستحقة لسه.</p>
        </section>
      )}

      <section className="rounded-2xl bg-surface border border-line p-4">
        <h2 className="mb-2 font-display text-[1.05rem] font-semibold">المشتريات ({supplier.purchases.length})</h2>
        {supplier.purchases.length === 0 ? (
          <p className="text-sm text-muted-foreground">لسه مفيش مشتريات من المورد ده. المشتريات بتتسجل من صفحة الأوردر («إضافة تكلفة»).</p>
        ) : (
          <ul className="divide-y divide-hairline">
            {supplier.purchases.map((p) => (
              <li key={p.id} className="py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className={cn("font-semibold", p.voided && "text-muted-foreground line-through")}>
                      {p.description ?? COST_CATEGORY_LABELS[p.category]}
                    </p>
                    <Link href={`/orders/${p.orderId}#costs`} className="text-sm text-primary hover:underline">
                      <span dir="ltr">{formatOrderNumber(p.orderNumber)}</span> · {p.customerName} — {p.orderTitle}
                    </Link>
                    <p className="text-xs text-muted-foreground">{formatDateAr(p.costDate)}</p>
                  </div>
                  <div className="shrink-0 text-end">
                    <p className={cn("whitespace-nowrap font-bold", p.voided && "text-muted-foreground line-through")}>{formatMoneyString(p.amount)}</p>
                    <SettlementBadge status={p.status} voided={p.voided} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl bg-surface border border-line p-4">
        <h2 className="mb-2 font-display text-[1.05rem] font-semibold">الدفعات ({supplier.payments.length})</h2>
        {supplier.payments.length === 0 ? (
          <p className="text-sm text-muted-foreground">لسه مفيش دفعات للمورد ده.</p>
        ) : (
          <ul className="divide-y divide-hairline">
            {supplier.payments.map((p) => (
              <li key={p.id} className="py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm">{p.costLabel}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateAr(p.paidAt)} · {PAYMENT_METHOD_LABELS[p.method]} · دفعها {p.recordedByName}
                    </p>
                    {p.notes && <p className="text-xs">{p.notes}</p>}
                  </div>
                  <p className={cn("shrink-0 whitespace-nowrap font-bold", p.voided ? "text-muted-foreground line-through" : "text-green-ink")}>
                    {formatMoneyString(p.amount)}
                  </p>
                </div>
                {p.voided ? (
                  <p className="mt-1 text-xs text-destructive">
                    ملغية — {p.voided.byName}: {p.voided.reason}
                  </p>
                ) : (
                  canVoid && (
                    <VoidRecordForm
                      action={voidOutgoingPaymentAction}
                      id={p.id}
                      returnTo={`/suppliers/${supplier.id}`}
                      label="إلغاء الدفعة دي"
                      confirmLabel="تأكيد إلغاء الدفعة"
                      note="الدفعة هتفضل ظاهرة بس مش هتتحسب، والمبلغ هيرجع على المورد."
                    />
                  )
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {supplier.notes && (
        <section className="rounded-2xl bg-surface border border-line p-4">
          <h2 className="mb-1 text-sm text-muted-foreground">ملاحظات</h2>
          <p className="whitespace-pre-wrap">{supplier.notes}</p>
        </section>
      )}
      <p className="text-center text-xs text-muted-foreground">
        اتسجل بواسطة {supplier.createdByName} · {formatDateTimeAr(supplier.createdAt)}
      </p>
    </div>
  );
}
