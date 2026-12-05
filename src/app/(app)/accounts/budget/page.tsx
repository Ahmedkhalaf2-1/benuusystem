import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { budgetLineAction } from "@/app/(app)/accounts/finance-actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { todayDateString } from "@/lib/dates";
import { formatMoneyString, toCents } from "@/lib/money";
import { getBudgetMonth, listExpenseCategories } from "@/server/services/management-accounting-service";

export const metadata: Metadata = { title: "التكاليف الثابتة والموازنة" };

/**
 * «التكاليف الثابتة والموازنة»: planned (budget) vs actually incurred
 * (expenses dated in the month) vs paid. A budget is never an expense, an
 * unpaid incurred cost is never cash out, and paying it is never a second expense.
 */
export default async function BudgetPage(props: PageProps<"/accounts/budget">) {
  const user = await requireUser();
  if (!hasPermission(user, "budgets:manage") && !hasPermission(user, "expenses:view")) redirect("/no-access");
  const sp = await props.searchParams;
  const month = typeof sp.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) ? sp.month : todayDateString().slice(0, 7);
  const [b, categories, depts] = await Promise.all([
    getBudgetMonth(prisma, user, month),
    listExpenseCategories(prisma),
    prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
  ]);
  const canManage = hasPermission(user, "budgets:manage");
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="التكاليف الثابتة والموازنة" backHref="/accounts" backLabel="الحسابات" />
      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-line bg-surface p-3" method="get">
        <Inline label="الشهر"><input type="month" name="month" defaultValue={month} className={inputClass} /></Inline>
        <button className="h-11 rounded-xl border border-line px-4 font-semibold">عرض</button>
        <Link href="/expenses/recurring" className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">المصاريف الثابتة الشهرية</Link>
        {hasPermission(user, "finance:export") && <a href={`/api/exports/budget?month=${month}`} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">CSV</a>}
      </form>
      <div className="overflow-x-auto rounded-2xl border border-line bg-surface" data-testid="budget-table">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-well text-xs text-graphite">
            <tr>{["البند", "القسم", "المخطط", "الفعلي (اتسجل)", "اتدفع", "لسه متدفعش", "الفرق"].map((h) => <th key={h} className="px-2 py-2 text-right">{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {b.rows.map((r) => (
              <tr key={`${r.categoryId}-${r.departmentId ?? ""}`}>
                <td className="px-2 py-1.5">{r.category}{r.kind === "FIXED" ? " · ثابت" : r.kind === "CAPITAL" ? " · أصول" : ""}</td>
                <td className="px-2 py-1.5">{r.departmentName ?? "عام"}</td>
                {[r.budget, r.actual, r.paid, r.unpaid].map((v, i) => <td key={i} className="tabular px-2 py-1.5 text-left">{formatMoneyString(v)}</td>)}
                <td className={`tabular px-2 py-1.5 text-left ${toCents(r.variance) < 0n ? "text-red" : ""}`}>{formatMoneyString(r.variance)}</td>
              </tr>
            ))}
            <tr className="font-semibold">
              <td className="px-2 py-1.5" colSpan={2}>الإجمالي</td>
              {[b.totals.budget, b.totals.actual, b.totals.paid, b.totals.unpaid, b.totals.variance].map((v, i) => <td key={i} className="tabular px-2 py-1.5 text-left">{formatMoneyString(v)}</td>)}
            </tr>
          </tbody>
        </table>
        {b.rows.length === 0 && <p className="p-3 text-sm text-graphite">مفيش موازنة ولا مصاريف للشهر ده.</p>}
      </div>
      {canManage && (
        <details className="rounded-2xl border border-line bg-surface" open={b.rows.length === 0}>
          <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">بند موازنة (مخطط)</summary>
          <div className="px-4 pb-4">
            <ActionForm action={budgetLineAction} submitLabel="احفظ">
              <input type="hidden" name="month" value={month} />
              <div className="grid gap-3 sm:grid-cols-2">
                <Inline label="البند">
                  <select name="categoryId" className={inputClass} required>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Inline>
                <Inline label="القسم">
                  <select name="departmentId" className={inputClass}>
                    <option value="">عام (الشركة)</option>
                    {depts.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </Inline>
                <Inline label="المبلغ المخطط"><input name="amount" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} /></Inline>
                <Inline label="وصف (اختياري)"><input name="description" maxLength={200} className={inputClass} /></Inline>
              </div>
              <p className="text-xs text-graphite">الموازنة خطة بس — مش مصروف ومش فلوس. المصروف الفعلي بيتسجل من «المصاريف».</p>
            </ActionForm>
          </div>
        </details>
      )}
    </div>
  );
}
