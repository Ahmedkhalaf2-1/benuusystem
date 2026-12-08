import type { Metadata } from "next";
import Link from "next/link";
import { payrollAdjustAction, payrollApproveAction, payrollSettingsAction } from "@/app/(app)/account/actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { MonthPicker } from "@/components/period/month-picker";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatMoneyString, toCents } from "@/lib/money";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { cn } from "@/lib/utils";
import { getPayroll, getPayrollSettings, laborByDepartment } from "@/server/services/attendance-service";

export const metadata: Metadata = { title: "المرتبات" };

/**
 * «المرتبات» of a month: earned (from the days — hourly or daily), deductions /
 * additions, advances already paid, calculated net, the approved figure and
 * what was actually paid from the treasury. Paying stays on the worker page
 * («دفع لعامل»), so every payment is one treasury movement.
 */
export default async function PayrollPage(props: PageProps<"/workers/payroll">) {
  const user = await requirePermission("workers:view-pay");
  const sp = await props.searchParams;
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const [rows, byDept, settings] = await Promise.all([getPayroll(prisma, user, month.key), laborByDepartment(prisma, user, month.key), getPayrollSettings(prisma)]);
  const canPay = hasPermission(user, "workers:pay");
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <PageHeader title="المرتبات" subtitle={month.label} backHref="/workers" backLabel="العمال" />
      <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} />
      <p className="text-xs text-graphite">المستحق = اليوميات (بالساعة لو العامل ليه أجر ساعة، وإلا اليومية) + الإضافات − الخصومات − السلف. السلفة اتدفعت قبل كده من الخزنة، فبتتخصم مرة واحدة ومش بتتحسب مصروف تاني.</p>
      <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <table className="w-full min-w-[56rem] text-sm" data-testid="payroll-table">
          <thead className="bg-well text-xs text-graphite">
            <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:text-start">
              <th>العامل</th><th>أيام</th><th>ساعات</th><th>تأخير</th><th>غياب</th><th>المستحق</th><th>إضافات/خصومات</th><th>سلف</th><th>المحسوب</th><th>المعتمد</th><th>اتدفع</th><th>الباقي</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {rows.map((r) => (
              <tr key={r.workerId} className="align-top [&>td]:px-3 [&>td]:py-2">
                <td><Link href={`/workers/${r.workerId}`} className="font-semibold hover:underline">{r.name}</Link><span className="block text-xs text-graphite">{r.department ?? "—"}</span></td>
                <td className="tabular">{r.days}</td>
                <td className="tabular">{Math.round(r.workedMinutes / 6) / 10}</td>
                <td className="tabular">{r.lateMinutes}د</td>
                <td className="tabular">{r.absent}</td>
                <td className="tabular">{formatMoneyString(r.earned)}</td>
                <td className={cn("tabular", toCents(r.adjustments) < 0n && "text-red")}>{formatMoneyString(r.adjustments)}</td>
                <td className="tabular">{formatMoneyString(r.advances)}</td>
                <td className="tabular font-semibold">{formatMoneyString(r.calculatedNet)}</td>
                <td className="tabular">{r.approvedNet ? formatMoneyString(r.approvedNet) : "—"}</td>
                <td className="tabular text-green-ink">{formatMoneyString(r.paidWages)}</td>
                <td className="tabular font-semibold">{formatMoneyString(r.remaining)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canPay && rows.length > 0 && (
        <div className="grid gap-3 md:grid-cols-2">
          <details className="rounded-2xl border border-line bg-surface p-4">
            <summary className="cursor-pointer font-semibold">خصم أو إضافة</summary>
            <ActionForm action={payrollAdjustAction} submitLabel="تسجيل" className="mt-2">
              <input type="hidden" name="month" value={month.key} />
              <Inline label="العامل"><select name="workerId" className={inputClass}>{rows.map((r) => <option key={r.workerId} value={r.workerId}>{r.name}</option>)}</select></Inline>
              <Inline label="النوع"><select name="kind" className={inputClass}><option value="DEDUCTION">خصم</option><option value="ADDITION">إضافة</option></select></Inline>
              <Inline label="المبلغ"><input name="amount" inputMode="decimal" required className={inputClass} dir="ltr" /></Inline>
              <Inline label="السبب"><input name="reason" required minLength={3} maxLength={300} className={inputClass} /></Inline>
            </ActionForm>
          </details>
          <details className="rounded-2xl border border-line bg-surface p-4">
            <summary className="cursor-pointer font-semibold">اعتماد مرتب</summary>
            <ActionForm action={payrollApproveAction} submitLabel="اعتماد" className="mt-2">
              <input type="hidden" name="month" value={month.key} />
              <Inline label="العامل"><select name="workerId" className={inputClass}>{rows.map((r) => <option key={r.workerId} value={r.workerId}>{r.name} — محسوب {r.calculatedNet}</option>)}</select></Inline>
              <Inline label="المبلغ المعتمد (فاضي = المحسوب)"><input name="approvedNet" inputMode="decimal" className={inputClass} dir="ltr" /></Inline>
            </ActionForm>
            <p className="mt-2 text-xs text-graphite">الدفع الفعلي من صفحة العامل («دفع لعامل») — بيطلع من الخزنة مرة واحدة.</p>
          </details>
        </div>
      )}
      {canPay && (
        <details className="rounded-2xl border border-line bg-surface p-4" data-testid="payroll-settings">
          <summary className="cursor-pointer font-semibold">إعدادات الوقت الإضافي — {settings.overtimePaid ? `بيتحسب ×${settings.overtimeMultiplier}` : "مش بيتحسب"}</summary>
          <ActionForm action={payrollSettingsAction} submitLabel="حفظ" className="mt-2">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="overtimePaid" defaultChecked={settings.overtimePaid} className="size-4" /> احسب الوقت الزيادة عن الوردية (للعمال بأجر الساعة)</label>
            <Inline label="المعامل (1 = نفس أجر الساعة، 1.5 = ساعة ونص)"><input name="overtimeMultiplier" defaultValue={settings.overtimeMultiplier} inputMode="decimal" className={inputClass} dir="ltr" /></Inline>
            <p className="text-xs text-graphite">بيتطبق على الأيام اللي بتتقفل (انصراف أو تصحيح) بعد الحفظ — الأيام اللي فاتت بتفضل زي ما اتحسبت.</p>
          </ActionForm>
        </details>
      )}
      <section className="rounded-2xl border border-line bg-surface p-4" data-testid="labor-by-department">
        <h2 className="mb-2 font-display font-semibold">تكلفة العمالة حسب القسم</h2>
        <ul className="divide-y divide-hairline text-sm">
          {byDept.map((d) => (
            <li key={d.department} className="flex justify-between py-1.5"><span>{d.department}</span><b className="tabular">{formatMoneyString(d.total)}</b></li>
          ))}
        </ul>
        <p className="mt-1 text-xs text-graphite">نفس المبالغ اللي بتتوزع على الأوردرات حسب الشغل المسجل — مش بتتحسب مرتين.</p>
      </section>
    </div>
  );
}
