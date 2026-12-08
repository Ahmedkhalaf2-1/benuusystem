import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil, Phone, Plus } from "lucide-react";
import { CustomerDocumentsSection } from "@/components/documents/document-actions";
import { Flash } from "@/components/flash";
import { OrderCard } from "@/components/orders/order-card";
import { BackLink } from "@/components/page-header";
import { UserAvatar } from "@/components/layout/user-avatar";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { customerStats } from "@/server/services/insights-service";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatDateTimeAr } from "@/lib/dates";
import { formatMoneyString } from "@/lib/money";
import { getCustomerDetails } from "@/server/services/customer-service";

export const metadata: Metadata = { title: "العميل" };

const FLASH: Record<string, string> = { created: "تم حفظ العميل ✓", updated: "تم حفظ التعديلات ✓" };

export default async function CustomerPage(props: PageProps<"/customers/[id]">) {
  const user = await requirePermission("customers:view");
  const { id } = await props.params;
  const { saved } = await props.searchParams;
  const customer = /^[0-9a-f-]{36}$/i.test(id) ? await getCustomerDetails(prisma, user, id) : null;
  if (!customer) notFound();
  const stats = (await customerStats(prisma, user, [customer.id])).get(customer.id) ?? null;

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Flash message={typeof saved === "string" ? FLASH[saved] : undefined} />
      <BackLink href="/customers" label="العملاء" />
      {hasPermission(user, "customers:view-balances") && (
        <Link href={`/customers/${customer.id}/account`} className="flex min-h-12 items-center justify-between rounded-2xl border border-line bg-surface px-4 font-semibold hover:bg-well" data-testid="customer-account-link">
          كشف الحساب والتحصيل
          <span aria-hidden="true">←</span>
        </Link>
      )}
      <section className="stage relative overflow-hidden rounded-2xl p-5 text-on-panel">
        <div className="relative">
          <div className="flex items-center gap-3.5">
            <UserAvatar name={customer.name} className="size-14 text-lg" />
            <div className="min-w-0 flex-1">
              <h1 className="truncate font-display text-[1.6rem] leading-tight font-semibold tracking-[-0.02em]">{customer.name}</h1>
              {customer.phone && (
                <a
                  href={`tel:${customer.phone.replace(/[^\d+]/g, "")}`}
                  dir="ltr"
                  className="mt-1 inline-flex h-8 items-center gap-1.5 rounded-full bg-panel-2 px-3 text-sm font-semibold ring-1 ring-panel-line hover:bg-panel-line"
                >
                  <Phone className="size-3.5" aria-hidden="true" />
                  {customer.phone}
                </a>
              )}
            </div>
          </div>
          {customer.totals && (
          <>
          <dl className="mt-5 grid grid-cols-3 gap-2">
            {[
              { label: "إجمالي الأوردرات", value: customer.totals.agreed, tone: "" },
              { label: "المدفوع", value: customer.totals.paid, tone: "text-panel-success" },
              { label: "المتبقي عليه", value: customer.totals.outstanding, tone: "" },
            ].map((m) => (
              <div key={m.label} className="min-w-0 rounded-2xl bg-panel-2 px-3 py-2.5 ring-1 ring-panel-line">
                <dt className="text-[0.7rem] text-on-panel-muted">{m.label}</dt>
                <dd className={`tabular mt-0.5 font-display text-[0.95rem] leading-tight font-semibold ${m.tone}`}>{formatMoneyString(m.value)}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-[0.7rem] text-on-panel-muted">الأوردرات الملغية مش داخلة في الحساب.</p>
          </>
          )}
          <div className="mt-4 flex gap-2">
            {hasPermission(user, "orders:create") && (
              <Link
                href={`/orders/new?customer=${customer.id}`}
                className="flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-surface font-display font-semibold text-brand transition-transform active:scale-[0.97]"
              >
                <Plus className="size-5" aria-hidden="true" />
                أوردر جديد
              </Link>
            )}
            {hasPermission(user, "customers:manage") && (
              <Link
                href={`/customers/${customer.id}/edit`}
                className="flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-panel-2 font-display font-semibold ring-1 ring-panel-line transition-transform hover:bg-panel-line active:scale-[0.97]"
              >
                <Pencil className="size-5" aria-hidden="true" />
                تعديل البيانات
              </Link>
            )}
          </div>
        </div>
      </section>

      {stats && hasPermission(user, "orders:view") && (
        <section className="grid gap-3 sm:grid-cols-2" data-testid="customer-summary">
          {stats.lifetimeValue !== null && (
            <div className="rounded-2xl border border-line bg-surface p-4">
              <h2 className="mb-2 text-sm font-semibold">الملخص المالي (كل الفترات)</h2>
              <dl className="space-y-1 text-sm">
                <div className="flex justify-between"><dt className="text-graphite">إجمالي قيمة الأوردرات</dt><dd className="tabular font-semibold">{formatMoneyString(stats.lifetimeValue)}</dd></div>
                <div className="flex justify-between"><dt className="text-graphite">اتحصّل</dt><dd className="tabular font-semibold text-green-ink">{formatMoneyString(stats.paid!)}</dd></div>
                <div className="flex justify-between"><dt className="text-graphite">الباقي عليه</dt><dd className="tabular font-semibold text-amber-ink">{formatMoneyString(stats.outstanding!)}</dd></div>
              </dl>
              {hasPermission(user, "customers:view-balances") && <Link href={`/customers/${customer.id}/account`} className="mt-2 inline-block text-xs font-semibold text-violet">سجل الدفعات والأرصدة الدائنة والمرتجعات ←</Link>}
            </div>
          )}
          <div className="rounded-2xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-sm font-semibold">ملخص الإنتاج (كل الفترات)</h2>
            <dl className="space-y-1 text-sm">
              <div className="flex justify-between"><dt className="text-graphite">عدد الأوردرات</dt><dd className="tabular font-semibold">{stats.orders}</dd></div>
              <div className="flex justify-between"><dt className="text-graphite">قطع اتنتجت</dt><dd className="tabular font-semibold">{stats.produced.PIECE ? formatStock(decimalToMilli(stats.produced.PIECE), "PIECE") : "—"}</dd></div>
              <div className="flex justify-between"><dt className="text-graphite">متر اتطبع</dt><dd className="tabular font-semibold">{stats.produced.LINEAR_METER ? formatStock(decimalToMilli(stats.produced.LINEAR_METER), "LINEAR_METER") : "—"}</dd></div>
              {Object.entries(stats.produced).filter(([u]) => u !== "PIECE" && u !== "LINEAR_METER").map(([u, q]) => (
                <div key={u} className="flex justify-between"><dt className="text-graphite">كمية أخرى</dt><dd className="tabular font-semibold">{formatStock(decimalToMilli(q), u)}</dd></div>
              ))}
            </dl>
          </div>
        </section>
      )}

      {hasPermission(user, "documents:customer-financial") && <CustomerDocumentsSection customerId={customer.id} />}

      {customer.notes && (
        <section className="rounded-2xl bg-surface border border-line p-4">
          <h2 className="mb-1 text-xs font-semibold text-amber-ink">ملاحظات</h2>
          <p className="whitespace-pre-wrap leading-relaxed">{customer.notes}</p>
        </section>
      )}

      {hasPermission(user, "orders:view") && (
      <section>
        <h2 className="mb-3 font-display text-[1.15rem] font-semibold">أوردرات العميل ({customer.orders.length})</h2>
        {customer.orders.length === 0 ? (
          <p className="rounded-2xl border-2 border-dashed border-line-strong bg-surface p-6 text-center text-sm text-muted-foreground">
            لسه مفيش أوردرات للعميل ده.
          </p>
        ) : (
          <ul className="grid grid-cols-1 gap-3">
            {customer.orders.map((order) => (
              <li key={order.id}>
                <OrderCard order={order} hideCustomer />
              </li>
            ))}
          </ul>
        )}
      </section>
      )}

      <p className="text-center text-xs text-muted-foreground">
        اتسجل بواسطة {customer.createdByName} · {formatDateTimeAr(customer.createdAt)}
      </p>
    </div>
  );
}
