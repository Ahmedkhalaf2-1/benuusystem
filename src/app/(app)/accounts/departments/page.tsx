import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { allocateExpenseAction, allocationPolicyAction } from "@/app/(app)/accounts/finance-actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { dateToString, formatDateAr, isValidDateString, monthRange, todayDateString } from "@/lib/dates";
import { formatMoneyString, toCents } from "@/lib/money";
import { purchasesByDepartment } from "@/server/services/operations-inventory-service";
import { ALLOCATION_METHOD_LABELS, ALLOCATION_METHODS, getAllocationPolicy, getDepartmentProfitability, listUnallocatedExpenses } from "@/server/services/management-accounting-service";

export const metadata: Metadata = { title: "ربحية الأقسام" };

/** «ربحية الأقسام» — management report (not statutory statements). */
export default async function DepartmentProfitPage(props: PageProps<"/accounts/departments">) {
  const user = await requireUser();
  if (!hasPermission(user, "finance:department-profit") && !hasPermission(user, "finance:reports")) redirect("/no-access");
  const sp = await props.searchParams;
  const month = monthRange(todayDateString());
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : month.from;
  const to = typeof sp.to === "string" && isValidDateString(sp.to) && sp.to >= from ? sp.to : month.to;
  const [r, purchases] = await Promise.all([getDepartmentProfitability(prisma, user, { from, to }), purchasesByDepartment(prisma, { from, to })]);
  const canAllocate = hasPermission(user, "allocations:configure");
  const [policy, pending, depts] = canAllocate
    ? await Promise.all([getAllocationPolicy(prisma), listUnallocatedExpenses(prisma, { from, to }), prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } })])
    : [null, [], []];
  const cell = (v: string) => <td className="tabular px-2 py-1.5 text-left">{formatMoneyString(v)}</td>;
  const ok = Object.values(r.reconciles).every(Boolean);

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <PageHeader title="ربحية الأقسام" backHref="/accounts" backLabel="الحسابات" subtitle="تقرير إداري — مش قوائم مالية رسمية. الإيراد والتكاليف بتتحسب لما الأوردر يتسلم بالكامل." />
      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-line bg-surface p-3" method="get">
        <Inline label="من"><input type="date" name="from" defaultValue={from} className={inputClass} /></Inline>
        <Inline label="إلى"><input type="date" name="to" defaultValue={to} className={inputClass} /></Inline>
        <button className="h-11 rounded-xl border border-line px-4 font-semibold">عرض</button>
        {hasPermission(user, "finance:export") && <a href={`/api/exports/department-profit?from=${from}&to=${to}`} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">CSV</a>}
      </form>

      <div className="overflow-x-auto rounded-2xl border border-line bg-surface" data-testid="department-profit">
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-well text-xs text-graphite">
            <tr>
              {["القسم", "مفوتر في الفترة", "الإيراد المعترف به", "تكاليف مباشرة", "مجمل الربح", "هامش", "مصاريف القسم", "ثابتة", "عامة موزعة", "الصافي", "أوردرات (تكاليفها مقفولة)"].map((h) => (
                <th key={h} className="px-2 py-2 text-right font-semibold">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {r.departments.map((d) => (
              <tr key={d.departmentId}>
                <td className="px-2 py-1.5 font-semibold">{d.name}{d.legacy && <span className="ms-1 text-xs text-graphite">(قديم)</span>}</td>
                {cell(d.invoicedRevenue)}{cell(d.revenue)}{cell(d.directCosts)}{cell(d.grossProfit)}
                <td className="px-2 py-1.5 text-left">{d.margin ? `${d.margin}%` : "—"}</td>
                {cell(d.directExpenses)}{cell(d.fixedCosts)}{cell(d.allocatedExpenses)}
                <td className={`tabular px-2 py-1.5 text-left font-semibold ${toCents(d.netResult) < 0n ? "text-red" : ""}`}>{formatMoneyString(d.netResult)}</td>
                <td className="px-2 py-1.5 text-left">{d.ordersRecognised} ({d.ordersCostsClosed})</td>
              </tr>
            ))}
            <tr className="bg-well/50" data-testid="unallocated-row">
              <td className="px-2 py-1.5 font-semibold">غير موزع</td>
              <td />
              {cell(r.unallocated.revenue)}
              <td className="tabular px-2 py-1.5 text-left">{formatMoneyString(r.unallocated.directCosts)} + عمالة {formatMoneyString(r.unallocated.labor)}</td>
              <td /><td />
              {cell(r.unallocated.generalExpenses)}{cell(r.unallocated.fixedCosts)}<td /><td /><td />
            </tr>
            <tr className="font-semibold">
              <td className="px-2 py-1.5">إجمالي الشركة</td><td />
              {cell(r.company.revenue)}{cell(r.company.directCosts)}{cell(r.company.grossProfit)}<td />
              {cell(r.company.operatingExpenses)}{cell(r.company.fixedCosts)}<td />
              {cell(r.company.netResult)}<td />
            </tr>
          </tbody>
        </table>
      </div>
      {purchases.size > 0 && (
        <section className="rounded-2xl border border-line bg-surface p-4 text-sm" data-testid="department-purchases">
          <h2 className="font-display font-semibold">مشتريات المخزن في الفترة</h2>
          <p className="mb-2 text-xs text-graphite">رصيد مخزن، مش مصروف تشغيل — بيدخل التكاليف لما الخامة تتستهلك على أوردر (مرة واحدة)، فمش داخل في الأرقام اللي فوق.</p>
          <ul className="divide-y divide-hairline">
            {[...purchases.entries()].map(([id, total]) => (
              <li key={id ?? "none"} className="flex justify-between py-1.5">
                <span>{r.departments.find((d) => d.departmentId === id)?.name ?? "من غير قسم"}</span>
                <b className="tabular">{formatMoneyString(total)}</b>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className={`rounded-xl p-3 text-sm ${ok ? "bg-success-soft" : "bg-red-soft text-red"}`} data-testid="reconciliation">
        {ok ? "✓ مجموع الأقسام + غير الموزع = إجمالي الشركة (إيراد، تكاليف، مصاريف، صافي)." : "⚠ الأقسام مش مطابقة لإجمالي الشركة — راجع البيانات."}
        {toCents(r.company.capitalPurchases) > 0n && ` مشتريات معدات/أصول ${formatMoneyString(r.company.capitalPurchases)} مش داخلة في النتيجة (محتاجة قرار محاسب).`}
      </p>

      {canAllocate && policy && (
        <>
          <details className="rounded-2xl border border-line bg-surface">
            <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold">طريقة توزيع المصاريف العامة {policy.configured ? `— ${ALLOCATION_METHOD_LABELS[policy.method]}` : "(لسه متحددتش — المقترح: حسب الإيراد)"}</summary>
            <div className="px-4 pb-4">
              <ActionForm action={allocationPolicyAction} submitLabel="احفظ الطريقة">
                <Inline label="الطريقة الافتراضية" hint="تغييرها مش بيغيّر توزيعات اتعملت قبل كده">
                  <select name="method" defaultValue={policy.method} className={inputClass}>
                    {ALLOCATION_METHODS.filter((m) => m !== "MANUAL").map((m) => <option key={m} value={m}>{ALLOCATION_METHOD_LABELS[m]}</option>)}
                  </select>
                </Inline>
                <div className="grid gap-2 sm:grid-cols-3">
                  {depts.map((d) => (
                    <Inline key={d.id} label={`${d.name} %`}>
                      <input name={`pct_${d.id}`} defaultValue={policy.percents[d.id] ?? ""} inputMode="decimal" dir="ltr" className={`${inputClass} text-left`} />
                    </Inline>
                  ))}
                </div>
              </ActionForm>
            </div>
          </details>
          <section className="space-y-2 rounded-2xl border border-line bg-surface p-4" data-testid="unallocated-expenses">
            <h2 className="font-display font-semibold">مصاريف عامة لسه متوزعتش ({pending.length})</h2>
            {pending.map((e) => (
              <details key={e.id} className="rounded-xl bg-well">
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm">
                  <span>{e.categoryOption?.name ?? "مصروف"} — {e.description ?? ""} · {formatDateAr(dateToString(e.expenseDate))}{e.isFixed ? " · ثابت" : ""}</span>
                  <b className="tabular">{formatMoneyString(e.amount.toString())}</b>
                </summary>
                <div className="px-3 pb-3">
                  <ActionForm action={allocateExpenseAction} submitLabel="وزّع">
                    <input type="hidden" name="expenseId" value={e.id} />
                    <Inline label="الطريقة">
                      <select name="method" defaultValue={policy.method} className={inputClass}>
                        {ALLOCATION_METHODS.map((m) => <option key={m} value={m}>{ALLOCATION_METHOD_LABELS[m]}</option>)}
                      </select>
                    </Inline>
                    <p className="text-xs text-graphite">يدوي: اكتب مبلغ لكل قسم (المجموع = المصروف). النسب: من الإعداد فوق.</p>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {depts.map((d) => (
                        <Inline key={d.id} label={d.name}>
                          <input name={`manual_${d.id}`} inputMode="decimal" dir="ltr" placeholder="0" className={`${inputClass} text-left`} />
                        </Inline>
                      ))}
                    </div>
                  </ActionForm>
                </div>
              </details>
            ))}
            {pending.length === 0 && <p className="text-sm text-graphite">كل المصاريف العامة في الفترة اتوزعت.</p>}
          </section>
        </>
      )}
    </div>
  );
}
