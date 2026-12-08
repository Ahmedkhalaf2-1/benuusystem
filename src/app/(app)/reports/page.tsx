import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft, Download, FileSpreadsheet } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission, type Permission } from "@/lib/auth/permissions";
import { MonthPicker } from "@/components/period/month-picker";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { OPERATIONAL_EXPORTS, OPERATIONAL_EXPORT_LABELS } from "@/server/services/operational-export-service";

export const metadata: Metadata = { title: "التقارير والتصدير" };

/** Screens that ARE the report (each with its own filters, totals and — where it has one — CSV / PDF). */
const SCREENS: { label: string; href: string; hint: string; any: Permission[] }[] = [
  { label: "لوحة التحكم حسب القسم والفترة", href: "/dashboard", hint: "كل رقم بيفتح السجلات نفسها", any: ["dashboard:view"] },
  { label: "الأوردرات", href: "/orders", hint: "بالحالة والقسم ونوع الشغل", any: ["orders:view"] },
  { label: "متابعة أوردرات DTF", href: "/dtf", hint: "أمتار، مورد، تكلفة، فلوس — CSV", any: ["dtf:track"] },
  { label: "الخامات المستخدمة بفترات", href: "/costs/materials", hint: "استهلاك الخامات بتاريخه", any: ["costs:view"] },
  { label: "حركات المخزن", href: "/inventory/movements", hint: "كل حركة بنوعها وتاريخها", any: ["inventory:view"] },
  { label: "احتياجات الخامات", href: "/inventory/requirements", hint: "المطلوب والمحجوز والمطلوب شراءه", any: ["inventory:view"] },
  { label: "المشتريات", href: "/inventory/purchases", hint: "طلبات الشراء والاستلام", any: ["inventory:view"] },
  { label: "فلوس متأخرة بعد التسليم", href: "/orders/overdue-payments", hint: "أكتر من 10 أيام بعد التسليم الكامل — CSV", any: ["payments:view"] },
  { label: "لينا عند العملاء", href: "/accounts/receivables", hint: "حسب الأوردر والعميل", any: ["finance:reports"] },
  { label: "علينا للموردين", href: "/accounts/payables", hint: "التزامات الموردين", any: ["finance:reports"] },
  { label: "حركة الخزنة", href: "/treasury/ledger", hint: "دخل وخرج لكل حساب — CSV", any: ["treasury:view", "treasury:manage"] },
  { label: "المصاريف", href: "/accounts/expenses", hint: "حسب البند — CSV", any: ["finance:reports"] },
  { label: "ربحية الأوردرات (الشهر)", href: "/accounts/monthly", hint: "إيراد وتكاليف ومجمل ربح كل أوردر — CSV", any: ["periods:close", "finance:reports"] },
  { label: "ربحية الأقسام", href: "/accounts/departments", hint: "Σ الأقسام + غير الموزع = الشركة — CSV", any: ["finance:department-profit", "finance:reports"] },
  { label: "الموازنة والتكاليف الثابتة", href: "/accounts/budget", hint: "مخطط وفعلي ومدفوع — CSV", any: ["budgets:manage", "expenses:view"] },
  { label: "كشف حساب عميل", href: "/customers", hint: "افتح العميل ← كشف الحساب — CSV / PDF", any: ["customers:view-balances"] },
  { label: "كشف حساب مورد", href: "/suppliers", hint: "افتح المورد ← كشف الحساب — CSV", any: ["suppliers:view-balances"] },
];

export default async function ReportsPage(props: PageProps<"/reports">) {
  const user = await requireUser();
  const can = (any: Permission[]) => any.some((p) => hasPermission(user, p));
  const screens = SCREENS.filter((s) => can(s.any));
  const exports = OPERATIONAL_EXPORTS.filter((k) => hasPermission(user, OPERATIONAL_EXPORT_LABELS[k].permission));
  // Shared month selector: production, deliveries, purchases and movements exports default to that calendar month.
  const sp = await props.searchParams;
  const picked = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const month = { from: picked.from, to: picked.to };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title="التقارير والتصدير" subtitle="اللي يظهر هنا حسب صلاحيات حسابك بس — والملفات بنفس أرقام الشاشات." />

      <section aria-labelledby="screens-h">
        <h2 id="screens-h" className="mb-2 font-display text-[1.1rem] font-semibold">التقارير على الشاشة</h2>
        {screens.length === 0 ? (
          <p className="rounded-2xl border border-line bg-surface p-4 text-sm text-graphite">مفيش تقارير متاحة لحسابك.</p>
        ) : (
          <ul className="divide-y divide-hairline overflow-hidden rounded-2xl border border-line bg-surface">
            {screens.map((s) => (
              <li key={s.href}>
                <Link href={s.href} className="flex min-h-14 items-center justify-between gap-3 px-4 py-2.5 hover:bg-well">
                  <span className="min-w-0">
                    <span className="block font-semibold">{s.label}</span>
                    <span className="block text-xs text-graphite">{s.hint}</span>
                  </span>
                  <ChevronLeft className="size-4 shrink-0 text-graphite" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {exports.length > 0 && (
        <section aria-labelledby="exports-h" className="space-y-2">
          <h2 id="exports-h" className="font-display text-[1.1rem] font-semibold">ملفات CSV للتشغيل</h2>
          <MonthPicker value={picked.key} current={currentMonthKey()} previous={previousMonthKey()} />
          <p className="text-xs text-graphite">الملف بيتفتح في Excel بالعربي. الكميات بوحدتها، والتواريخ بتاريخ القاهرة، والفلوس بالقرش. الأعمدة المالية بتظهر بس لو حسابك يشوفها.</p>
          <ul className="grid gap-3 sm:grid-cols-2">
            {exports.map((k) => {
              const e = OPERATIONAL_EXPORT_LABELS[k];
              return (
                <li key={k} className="rounded-2xl border border-line bg-surface p-4">
                  <p className="flex items-center gap-2 font-semibold">
                    <FileSpreadsheet className="size-4 text-brand-ink" aria-hidden="true" />
                    {e.label}
                  </p>
                  <p className="mt-0.5 text-xs text-graphite">{e.hint}</p>
                  <form action={`/api/exports/operations/${k}`} method="get" className="mt-3 flex flex-wrap items-end gap-2 text-sm">
                    {e.period && (
                      <>
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-graphite">من</span>
                          <input key={month.from} type="date" name="from" defaultValue={month.from} required className="h-10 rounded-xl border border-line bg-surface px-2" />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-graphite">إلى</span>
                          <input key={month.to} type="date" name="to" defaultValue={month.to} required className="h-10 rounded-xl border border-line bg-surface px-2" />
                        </label>
                      </>
                    )}
                    <button type="submit" className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-brand-solid px-4 font-semibold text-white">
                      <Download className="size-4" aria-hidden="true" />
                      تنزيل CSV
                    </button>
                  </form>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
