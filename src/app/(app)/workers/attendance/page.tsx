import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { absentAction, checkInAction, checkOutAction, correctAttendanceAction } from "@/app/(app)/account/actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { MonthPicker } from "@/components/period/month-picker";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { BUSINESS_TIME_ZONE, dateFromString, formatDateAr, todayDateString } from "@/lib/dates";
import { prisma } from "@/lib/db/prisma";
import { currentMonthKey, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { attendanceHistory, monthlyAttendance, myAttendanceToday } from "@/server/services/attendance-service";

export const metadata: Metadata = { title: "الحضور والانصراف" };

const TIME = new Intl.DateTimeFormat("ar-EG-u-nu-latn", { timeZone: BUSINESS_TIME_ZONE, hour: "2-digit", minute: "2-digit" });
const HM = new Intl.DateTimeFormat("en-GB", { timeZone: BUSINESS_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hours = (m: number | null) => (m === null ? "—" : `${Math.floor(m / 60)}س ${m % 60}د`);

/**
 * «الحضور والانصراف» (Africa/Cairo): a worker with a login checks in / out
 * here; whoever records attendance («تسجيل يومية») does it for others and marks
 * absences; the monthly report and each worker's history; owner corrections.
 */
export default async function AttendancePage(props: PageProps<"/workers/attendance">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const mine = await myAttendanceToday(prisma, user);
  const canRecord = hasPermission(user, "work:record");
  const canView = hasPermission(user, "workers:view");
  const canCorrect = hasPermission(user, "workers:correct");
  if (!mine && !canView) redirect("/no-access");
  const month = resolveMonth(typeof sp.month === "string" ? sp.month : null);
  const today = todayDateString();
  const [report, todayRows, selected] = await Promise.all([
    canView ? monthlyAttendance(prisma, user, month.key) : Promise.resolve([]),
    canRecord ? prisma.attendanceRecord.findMany({ where: { workDate: dateFromString(today) } }) : Promise.resolve([]),
    typeof sp.worker === "string" && (canView || mine?.worker.id === sp.worker) ? attendanceHistory(prisma, user, sp.worker, month.key) : mine ? attendanceHistory(prisma, user, mine.worker.id, month.key) : Promise.resolve(null),
  ]);
  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <PageHeader title="الحضور والانصراف" subtitle={`النهارده ${formatDateAr(today)} — بتوقيت القاهرة`} />

      {mine && (
        <section className="rounded-2xl bg-panel p-5 text-on-panel" data-testid="my-attendance">
          <p className="text-sm text-on-panel-muted">{mine.worker.name}{mine.worker.shiftStart && ` · الوردية ${mine.worker.shiftStart}–${mine.worker.shiftEnd}`}</p>
          {mine.open ? (
            <>
              <p className="mt-1 font-display text-xl font-semibold">حاضر من {TIME.format(mine.open.checkIn!)}{mine.open.lateMinutes > 0 && ` (متأخر ${mine.open.lateMinutes} دقيقة)`}</p>
              <ActionForm action={checkOutAction} submitLabel="انصراف" successText="اتسجل الانصراف ✓" className="mt-3" />
            </>
          ) : mine.today ? (
            <p className="mt-1 font-display text-xl font-semibold">{mine.today.status === "ABSENT" ? "متسجل غياب النهارده" : `اشتغلت ${hours(mine.today.workedMinutes)} النهارده`}</p>
          ) : (
            <ActionForm action={checkInAction} submitLabel="حضور" successText="اتسجل الحضور ✓" className="mt-3" />
          )}
        </section>
      )}

      {canRecord && report.length > 0 && (
        <section className="space-y-2" data-testid="today-attendance">
          <h2 className="font-display font-semibold">النهارده</h2>
          <ul className="grid gap-2 sm:grid-cols-2">
            {report.map((w) => {
              const r = todayRows.find((x) => x.workerId === w.workerId);
              return (
                <li key={w.workerId} className="space-y-2 rounded-2xl border border-line bg-surface p-3">
                  <p className="font-semibold">{w.name}{w.jobTitle && <span className="text-graphite"> — {w.jobTitle}</span>}</p>
                  <p className="text-xs text-graphite">
                    {!r ? "لسه متسجلش" : r.status === "ABSENT" ? "غياب" : `حضور ${TIME.format(r.checkInAt!)}${r.checkOutAt ? ` · انصراف ${TIME.format(r.checkOutAt)}` : ""}${r.lateMinutes ? ` · تأخير ${r.lateMinutes}د` : ""}`}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {!r && (
                      <>
                        <ActionForm action={checkInAction} submitLabel="حضور" variant="outline" successText="">
                          <input type="hidden" name="workerId" value={w.workerId} />
                        </ActionForm>
                        <ActionForm action={absentAction} submitLabel="غياب" variant="outline" successText="">
                          <input type="hidden" name="workerId" value={w.workerId} />
                        </ActionForm>
                      </>
                    )}
                    {r && r.status === "PRESENT" && !r.checkOutAt && (
                      <ActionForm action={checkOutAction} submitLabel="انصراف" variant="outline" successText="">
                        <input type="hidden" name="workerId" value={w.workerId} />
                      </ActionForm>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {canView && (
        <section className="space-y-2" data-testid="attendance-report">
          <h2 className="font-display font-semibold">تقرير الشهر — {month.label}</h2>
          <MonthPicker value={month.key} current={currentMonthKey()} previous={previousMonthKey()} />
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[40rem] text-sm">
              <thead className="bg-well text-xs text-graphite">
                <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:text-start">
                  <th>العامل</th><th>القسم</th><th>حضور</th><th>غياب</th><th>أيام تأخير</th><th>دقائق تأخير</th><th>ساعات فعلية</th><th>ساعات مجدولة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {report.map((r) => (
                  <tr key={r.workerId} className="[&>td]:px-3 [&>td]:py-2">
                    <td><Link href={`/workers/attendance?worker=${r.workerId}&month=${month.key}`} className="font-semibold hover:underline">{r.name}</Link></td>
                    <td>{r.department ?? "—"}</td>
                    <td className="tabular">{r.present}</td>
                    <td className="tabular">{r.absent}</td>
                    <td className="tabular">{r.lateDays}</td>
                    <td className="tabular">{r.lateMinutes}</td>
                    <td className="tabular">{hours(r.workedMinutes)}</td>
                    <td className="tabular">{hours(r.scheduledMinutes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {selected && (
        <section className="space-y-2" data-testid="attendance-history">
          <h2 className="font-display font-semibold">سجل الحضور — {month.label}</h2>
          <ul className="space-y-2">
            {selected.map((d) => (
              <li key={d.id} className="rounded-2xl border border-line bg-surface p-3 text-sm">
                <p className="font-semibold">{formatDateAr(d.date)} — {d.status === "ABSENT" ? "غياب" : `حضور ${d.checkIn ? TIME.format(d.checkIn) : "—"} · انصراف ${d.checkOut ? TIME.format(d.checkOut) : "—"}`}</p>
                {d.status === "PRESENT" && <p className="text-xs text-graphite">اشتغل {hours(d.workedMinutes)} من {hours(d.scheduledMinutes)} · تأخير {d.lateMinutes} دقيقة</p>}
                {canCorrect && d.status === "PRESENT" && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-semibold text-violet">تصحيح</summary>
                    <ActionForm action={correctAttendanceAction} submitLabel="حفظ التصحيح" className="mt-2">
                      <input type="hidden" name="id" value={d.id} />
                      <input type="hidden" name="expectedVersion" value={d.version} />
                      <div className="grid gap-2 sm:grid-cols-3">
                        <Inline label="الحضور"><input name="checkIn" type="time" required defaultValue={d.checkIn ? HM.format(d.checkIn) : ""} className={inputClass} /></Inline>
                        <Inline label="الانصراف"><input name="checkOut" type="time" defaultValue={d.checkOut ? HM.format(d.checkOut) : ""} className={inputClass} /></Inline>
                        <Inline label="السبب"><input name="reason" required minLength={3} maxLength={300} className={inputClass} /></Inline>
                      </div>
                    </ActionForm>
                  </details>
                )}
              </li>
            ))}
            {selected.length === 0 && <p className="text-sm text-graphite">مفيش سجلات في الشهر ده.</p>}
          </ul>
        </section>
      )}
    </div>
  );
}
