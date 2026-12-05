import type { Metadata } from "next";
import Link from "next/link";
import { Download } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr } from "@/lib/dates";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { formatOrderNumber } from "@/lib/orders/labels";
import { DTF_KIND_LABELS, DTF_KINDS, getDtfTracking } from "@/server/services/dtf-tracking-service";

export const metadata: Metadata = { title: "متابعة أوردرات DTF" };

const m = (v: string) => formatStock(decimalToMilli(v), "LINEAR_METER");

/**
 * «متابعة أوردرات DTF»: paper sold, DTF material consumed for garment printing,
 * and DTF material sold — from the existing orders, inventory and purchases.
 */
export default async function DtfPage(props: PageProps<"/dtf">) {
  const user = await requirePermission("dtf:track");
  const sp = await props.searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const filters = { customer: str("customer"), supplierId: str("supplierId"), order: str("order"), from: str("from"), to: str("to"), kind: str("kind"), pass: str("pass") };
  const [data, suppliers] = await Promise.all([getDtfTracking(prisma, user, filters), prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } })]);
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(filters).filter(([, v]) => v))).toString();
  const { prices, costs, payments } = data.access;
  return (
    <div className="space-y-4">
      <PageHeader
        title="متابعة أوردرات DTF"
        subtitle={`${data.rows.length} سطر`}
        action={
          <a href={`/api/reports/dtf${qs ? `?${qs}` : ""}`} className={buttonVariants({ variant: "outline" })}>
            <Download className="size-4" aria-hidden="true" />
            تصدير Excel (CSV)
          </a>
        }
      />
      <form action="/dtf" className="grid gap-2 rounded-2xl border border-line bg-surface p-3 sm:grid-cols-4">
        <input name="customer" defaultValue={filters.customer} placeholder="العميل" aria-label="العميل" className="h-10 rounded-xl border border-input bg-surface px-3" />
        <input name="order" defaultValue={filters.order} placeholder="رقم / كود الأوردر" aria-label="رقم الأوردر" className="h-10 rounded-xl border border-input bg-surface px-3" />
        <select name="supplierId" defaultValue={filters.supplierId} aria-label="المورد" className="h-10 rounded-xl border border-input bg-surface px-3">
          <option value="">كل الموردين</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select name="kind" defaultValue={filters.kind} aria-label="النوع" className="h-10 rounded-xl border border-input bg-surface px-3">
          <option value="">كل الأنواع</option>
          {DTF_KINDS.map((k) => (
            <option key={k} value={k}>
              {DTF_KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <input name="pass" defaultValue={filters.pass} placeholder="الباس (مثال: 6 Pass 80%)" aria-label="الباس" className="h-10 rounded-xl border border-input bg-surface px-3" />
        <label className="flex items-center gap-1 text-sm">
          من <input type="date" name="from" defaultValue={filters.from} className="h-10 flex-1 rounded-xl border border-input bg-surface px-2" />
        </label>
        <label className="flex items-center gap-1 text-sm">
          لحد <input type="date" name="to" defaultValue={filters.to} className="h-10 flex-1 rounded-xl border border-input bg-surface px-2" />
        </label>
        <button className="h-10 rounded-xl bg-panel px-4 text-sm font-semibold text-on-panel">عرض</button>
      </form>

      <dl className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4" data-testid="dtf-totals">
        {[
          ["أمتار ورق مباعة", m(data.totals.soldMeters)],
          ["خامة مستهلكة", m(data.totals.consumed)],
          ["خامة مشتراة", m(data.totals.purchased)],
          ...(prices && "sales" in data.totals ? [["مبيعات DTF (بنودها بس)", formatMoneyString(data.totals.sales!)]] : []),
          ...(costs && "materialCost" in data.totals ? [["تكلفة الخامة", formatMoneyString(data.totals.materialCost!)], ["مستحق للموردين", formatMoneyString(data.totals.supplierObligation!)]] : []),
        ].map(([k, v]) => (
          <div key={k} className="rounded-2xl border border-line bg-surface p-3">
            <dt className="text-xs text-graphite">{k}</dt>
            <dd className="tabular font-display font-semibold">{v}</dd>
          </div>
        ))}
      </dl>

      <ul className="space-y-2" data-testid="dtf-rows">
        {data.rows.map((r) => (
          <li key={r.key} className="rounded-2xl border border-line bg-surface p-3.5 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="font-semibold">
                  <Link href={`/orders/${r.orderId}`} className="text-violet hover:underline">
                    {formatOrderNumber(r.orderNumber)}
                    {r.orderCode ? ` · ${r.orderCode}` : ""}
                  </Link>{" "}
                  {r.customer} — {r.workName}
                </p>
                <p className="text-xs text-graphite">
                  {formatDateAr(r.date)} · {DTF_KIND_LABELS[r.kind]}
                  {r.pass && ` · ${r.pass}`}
                  {r.fileDimensions && ` · ملف ${r.fileDimensions}`}
                  {r.repetitions !== null && ` × ${r.repetitions}`}
                </p>
              </div>
              <p className="tabular font-display font-semibold">{m(r.linearMeters)}</p>
            </div>
            <p className="tabular mt-1 text-xs">
              مستهلك {m(r.consumed)} · مشترى {m(r.purchased)}
              {r.suppliers.length > 0 && ` · ${r.suppliers.join("، ")}`}
              {prices && r.pricePerMeter && ` · سعر المتر ${formatMoneyString(r.pricePerMeter)}`}
              {prices && r.salesAmount && ` · قيمة البند ${formatMoneyString(r.salesAmount)}`}
              {prices && r.kind === "GARMENT" && " · استهلاك داخلي (مفيش بيع ورق)"}
              {costs && r.materialCostPerMeter && ` · تكلفة المتر ${formatMoneyString(r.materialCostPerMeter)}`}
              {costs && r.supplierObligation && ` · مستحق للمورد ${formatMoneyString(r.supplierObligation)}`}
            </p>
            {payments && r.orderPaid && (
              <p className="text-xs text-graphite">
                على مستوى الأوردر كله{r.multiItemOrder ? " (فيه بنود تانية)" : ""}: مدفوع {formatMoneyString(r.orderPaid)} · باقي {formatMoneyString(r.orderOutstanding!)}
              </p>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xs text-graphite">ملحوظة: ملف الإكسل المرجعي مش متاح — الأعمدة والإجماليات هنا حسب المتطلبات المكتوبة، من غير معادلات إضافية.</p>
    </div>
  );
}
