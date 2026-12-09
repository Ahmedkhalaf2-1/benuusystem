import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { MonthPicker } from "@/components/period/month-picker";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { formatDateAr } from "@/lib/dates";
import { prisma } from "@/lib/db/prisma";
import { formatMoneyString, toCents } from "@/lib/money";
import { formatOrderNumber } from "@/lib/orders/labels";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { cn } from "@/lib/utils";
import { getAccountingView } from "@/server/services/accounting-view-service";
import { MoneyText } from "@/components/ds/money-text";

export const metadata: Metadata = { title: "الحسابات — أوردرات تكاليفها مقفولة" };

/**
 * «الحسابات»: orders whose costs were closed in the month (management view,
 * by cost-closing date). Gross profit, operating expenses and net profit are
 * shown apart; cash, receivables, supplier dues and treasury are balances.
 */
export default async function ClosedOrdersAccountingPage(props: PageProps<"/accounts/closed">) {
  const user = await requireUser();
  if (!hasPermission(user, "finance:reports")) redirect("/no-access");
  const sp = await props.searchParams;
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const [view, months] = await Promise.all([
    getAccountingView(prisma, user, month),
    prisma.$queryRaw<{ m: string }[]>`SELECT DISTINCT to_char(cost_reviewed_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') AS m FROM orders WHERE cost_status = 'CLOSED' AND cost_reviewed_at IS NOT NULL ORDER BY 1 DESC LIMIT 24`,
  ]);
  const s = view.summary;
  const card = (label: string, value: string, hint: string, tone = "") => (
    <div className="rounded-2xl border border-line bg-surface p-3">
      <dt className="text-xs text-graphite">{label}</dt>
      <dd className={cn("tabular font-display text-lg font-semibold", tone)}><MoneyText>{formatMoneyString(value)}</MoneyText></dd>
      <p className="text-[0.7rem] leading-snug text-graphite">{hint}</p>
    </div>
  );
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <PageHeader title="الحسابات" subtitle="أوردرات اتقفلت تكاليفها في الشهر — عرض إداري حسب تاريخ قفل التكاليف" backHref="/accounts" backLabel="الحسابات" />
      <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} recorded={months.map((m) => m.m)} />
      <section className="rounded-2xl bg-panel p-5 text-on-panel" data-testid="gross-summary">
        <p className="text-sm text-on-panel-muted">مجمل الربح — {month.label}</p>
        <p className={cn("tabular font-display text-[2.2rem] leading-tight font-semibold", toCents(s.grossProfit) < 0n ? "text-red" : "text-panel-success")}><MoneyText>{formatMoneyString(s.grossProfit)}</MoneyText></p>
        <p className="text-sm text-on-panel-muted">
          مبيعات {formatMoneyString(s.sales)} − تكاليف مباشرة {formatMoneyString(s.costs)} · هامش {s.grossMargin === null ? "—" : `${s.grossMargin}%`} · {view.orders.length} أوردر
        </p>
        <p className="mt-1 text-xs text-on-panel-muted">ده مجمل ربح الأوردرات (قبل المصاريف) — مش صافي الربح.</p>
      </section>
      <dl className="grid grid-cols-2 gap-2 md:grid-cols-4" data-testid="accounting-figures">
        {card("مصاريف التشغيل", s.operatingExpenses, "مصاريف عامة بتاريخ الشهر (من غير الأصول)")}
        {card("صافي الربح (العرض ده)", s.netProfit, "مجمل الربح − مصاريف التشغيل", toCents(s.netProfit) < 0n ? "text-red" : "")}
        {card("فلوس اتحصّلت", s.cashCollected, "دفعات العملاء بتاريخ الشهر")}
        {card("مستحق على العملاء", s.receivables, "رصيد النهارده")}
        {card("مستحق للموردين", s.supplierLiabilities, "رصيد النهارده")}
        {card("رصيد الخزنة", s.treasuryTotal, s.treasury.map((t) => `${t.name}: ${t.balance ?? "—"}`).join(" · ") || "مفيش حسابات خزنة")}
      </dl>
      <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <table className="w-full min-w-[48rem] text-sm" data-testid="closed-orders">
          <thead className="bg-well text-xs text-graphite">
            <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:text-start">
              <th>الأوردر</th>
              <th>العميل</th>
              <th>تاريخ الأوردر</th>
              <th>قفل التكاليف</th>
              <th>المبيعات</th>
              <th>التكاليف</th>
              <th>مجمل الربح</th>
              <th>الهامش</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {view.orders.map((o) => (
              <tr key={o.id} className="[&>td]:px-3 [&>td]:py-2">
                <td>
                  <Link href={`/costs/orders/${o.id}`} className="font-semibold hover:underline">
                    {o.title}
                  </Link>
                  <span dir="ltr" className="tabular ms-1 text-xs text-graphite">
                    {formatOrderNumber(o.number)}
                  </span>
                </td>
                <td>{o.customerName}</td>
                <td className="whitespace-nowrap">{formatDateAr(o.orderDate)}</td>
                <td className="whitespace-nowrap">{formatDateAr(o.closedOn)}</td>
                <td className="tabular">{formatMoneyString(o.sales)}</td>
                <td className="tabular">{formatMoneyString(o.costs)}</td>
                <td className={cn("tabular font-semibold", toCents(o.grossProfit) < 0n && "text-red")}>{formatMoneyString(o.grossProfit)}</td>
                <td className="tabular">{o.margin === null ? "—" : `${o.margin}%`}</td>
              </tr>
            ))}
            {view.orders.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-4 text-center text-graphite">
                  مفيش أوردرات اتقفلت تكاليفها في الشهر ده.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-graphite">اضغط على الأوردر لتفاصيل ربحية كل بند. الإيراد الرسمي في التقارير التانية لسه بيتحسب عند التسليم الكامل.</p>
    </div>
  );
}
