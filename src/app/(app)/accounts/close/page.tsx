import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { backfillInventoryCostsAction, closePeriodAction, reopenPeriodAction } from "@/app/(app)/accounts/finance-actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { todayDateString } from "@/lib/dates";
import { formatOrderNumber } from "@/lib/orders/labels";
import { listUnpostedInventorySources } from "@/server/services/inventory-cost-posting";
import { getPeriodCloseReview } from "@/server/services/profitability-service";

export const metadata: Metadata = { title: "القفل النهائي للشهر" };

function previousMonth(): string {
  const [y, m] = todayDateString().slice(0, 7).split("-").map(Number);
  return m === 1 ? `${y! - 1}-12` : `${y}-${String(m! - 1).padStart(2, "0")}`;
}

/** «القفل النهائي»: review everything unresolved, then lock the month (or reopen it, with a reason). */
export default async function PeriodClosePage(props: PageProps<"/accounts/close">) {
  const user = await requireUser();
  if (!hasPermission(user, "periods:close")) redirect("/no-access");
  const sp = await props.searchParams;
  const month = typeof sp.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) ? sp.month : previousMonth();
  const [r, unposted, close] = await Promise.all([
    getPeriodCloseReview(prisma, user, month),
    listUnpostedInventorySources(prisma),
    prisma.monthlyClose.findUnique({ where: { month }, select: { version: true, events: { orderBy: { createdAt: "desc" }, take: 10, select: { action: true, reason: true, createdAt: true, by: { select: { name: true } } } } } }),
  ]);
  const b = r.blockers;
  const items = [
    [b.unpostedInventory, "حركات مخزن من غير تكلفة متسجلة"],
    [b.unresolvedCustomerMoney, "أوردرات عليها فلوس عملاء محتاجة قرار (استرداد / رصيد دائن)"],
    [b.unallocatedExpenses, "مصاريف عامة لسه متوزعتش على الأقسام"],
    [b.supplierInconsistencies, "حسابات موردين فيها رصيد مستخدم أكتر من المدفوع"],
  ] as const;
  const blocked = items.some(([n]) => n > 0) || b.treasury.length > 0;
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="القفل النهائي للشهر" backHref="/accounts/monthly" backLabel="قفل الشهر والربح" subtitle="بعد القفل مفيش حركة بتاريخ في الشهر ده تتسجل أو تتلغي، ولا أوردر اتحسب فيه يتغير — إلا بعد فتح الشهر بسبب." />
      <form className="flex flex-wrap items-end gap-2 rounded-2xl border border-line bg-surface p-3" method="get">
        <Inline label="الشهر"><input type="month" name="month" defaultValue={month} className={inputClass} /></Inline>
        <button className="h-11 rounded-xl border border-line px-4 font-semibold">عرض</button>
        <Link href={`/accounts/monthly?month=${month}`} className="h-11 rounded-xl border border-line px-4 font-semibold leading-[2.75rem]">أرقام الشهر</Link>
      </form>
      <section className="space-y-2 rounded-2xl border border-line bg-surface p-4" data-testid="close-review">
        <h2 className="font-display font-semibold">المراجعة — الحالة: {r.status === "CLOSED" ? "مقفول نهائي" : r.status === "OPEN" ? "مفتوح" : r.status}</h2>
        <ul className="space-y-1 text-sm">
          {items.map(([n, label]) => <li key={label} className={n > 0 ? "text-red" : "text-success-ink"}>{n > 0 ? `✗ ${n} ${label}` : `✓ ${label}: مفيش`}</li>)}
          {b.treasury.length === 0 ? <li className="text-success-ink">✓ الخزنة متسوّية</li> : b.treasury.map((t) => <li key={t} className="text-red">✗ {t}</li>)}
          <li className={r.provisionalOrders.length ? "text-warning-ink" : "text-success-ink"}>
            {r.provisionalOrders.length ? `⚠ ${r.provisionalOrders.length} أوردر ربحه مبدئي: ${r.provisionalOrders.map((o) => formatOrderNumber(o.number)).join("، ")}` : "✓ كل أوردرات الشهر تكاليفها مقفولة"}
          </li>
        </ul>
        {unposted.length > 0 && (
          <ActionForm action={backfillInventoryCostsAction} submitLabel="رحّل تكاليف المخزن اللي ناقصة" variant="outline" successText="اترحّلت ✓">
            <p className="text-xs text-graphite">بيرحّل كل حركة مخزن تكلفتها معروفة مرة واحدة بس (رقم الحركة). الحركات من غير تكلفة معروفة بتفضل للمراجعة — مفيش تخمين.</p>
          </ActionForm>
        )}
      </section>
      {r.status !== "CLOSED" ? (
        <section className="rounded-2xl border border-line bg-surface p-4">
          <ActionForm action={closePeriodAction} submitLabel="اقفل الشهر نهائي" confirm={`قفل شهر ${month} نهائي؟`} variant={blocked ? "outline" : "default"} successText="اتقفل ✓">
            <input type="hidden" name="month" value={month} />
            <input type="hidden" name="expectedVersion" value={close?.version ?? 0} />
            {r.provisionalOrders.length > 0 && (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="acceptProvisional" className="mt-1 size-4" />
                <span>أنا قابل النتيجة المبدئية للأوردرات دي (معالجة محاسبية صريحة)</span>
              </label>
            )}
            <Inline label="ملاحظة / سبب"><input name="reason" maxLength={500} className={inputClass} /></Inline>
          </ActionForm>
        </section>
      ) : (
        <section className="rounded-2xl border border-line bg-surface p-4">
          <ActionForm action={reopenPeriodAction} submitLabel="افتح الشهر" variant="outline" confirm="فتح الشهر المقفول؟" successText="اتفتح ✓">
            <input type="hidden" name="month" value={month} />
            <input type="hidden" name="expectedVersion" value={close?.version ?? 0} />
            <Inline label="السبب (مطلوب)"><input name="reason" required minLength={3} maxLength={500} className={inputClass} /></Inline>
          </ActionForm>
        </section>
      )}
      {close?.events.length ? (
        <section className="rounded-2xl border border-line bg-surface p-4 text-sm">
          <h2 className="mb-2 font-display font-semibold">السجل</h2>
          <ul className="space-y-1">{close.events.map((e, i) => <li key={i}>{e.action} · {e.by.name} · {e.createdAt.toISOString().slice(0, 16).replace("T", " ")}{e.reason ? ` — ${e.reason}` : ""}</li>)}</ul>
        </section>
      ) : null}
    </div>
  );
}
