import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { OrderCard } from "@/components/orders/order-card";
import { DepartmentSelect } from "@/components/dashboard/department-select";
import { MonthPicker } from "@/components/period/month-picker";
import { currentMonthKey, MONTH_RE, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { Flash } from "@/components/flash";
import { PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { SearchBox } from "@/components/search-box";
import { buttonVariants } from "@/components/ui/button";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr, isValidDateString } from "@/lib/dates";
import { formatNumber } from "@/lib/numbers";
import { cn } from "@/lib/utils";
import { listOrders, type OrderSort, type OrderStatusFilter } from "@/server/services/order-service";
import { DEPARTMENT_KIND_LABELS, DEPARTMENT_KINDS, isDepartmentKind, isServiceType, SERVICE_CONFIG } from "@/lib/orders/services";

export const metadata: Metadata = { title: "كل الأوردرات" };

/** The main status filters (Phase 1), each derived from real order / production / delivery / cost records (order-filters). */
const FILTERS: { value: OrderStatusFilter; label: string }[] = [
  { value: "all", label: "الكل" },
  { value: "NEW", label: "جديدة" },
  { value: "IN_PROGRESS", label: "تحت التنفيذ" },
  { value: "producing", label: "تحت الإنتاج" },
  { value: "ready", label: "جاهزة للتسليم" },
  { value: "partial", label: "تم تسليمها جزئياً" },
  { value: "COMPLETED", label: "تم تسليمها بالكامل" },
  { value: "overdue", label: "متأخرة" },
  { value: "costs", label: "غير مقفلة التكاليف" },
];
/** Other states (dashboard drill-downs) stay reachable from «حالات تانية». */
const MORE_FILTERS: { value: OrderStatusFilter; label: string }[] = [
  { value: "open", label: "شغّالة" },
  { value: "materials", label: "مستنية خامات" },
  { value: "produced", label: "خلصت إنتاج" },
  { value: "cost-review", label: "تكاليف محتاجة مراجعة" },
  { value: "CANCELLED", label: "ملغي" },
];
/** Period filters reached from the dashboard (need from/to); shown as a chip only while active. */
const PERIOD_FILTER_LABELS: Partial<Record<OrderStatusFilter, string>> = { received: "اتسجلت (تاريخ الاستلام) في الفترة", delivered: "اتسلّمت بالكامل في الفترة" };

const SORTS: { value: OrderSort; label: string }[] = [
  // newest/oldest follow the business receipt date; «آخر تسجيل» the real entry time.
  { value: "newest", label: "الأحدث استلامًا" },
  { value: "oldest", label: "الأقدم" },
  { value: "delivery", label: "أقرب تسليم" },
  { value: "recorded", label: "آخر تسجيل" },
];

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export default async function OrdersPage(props: PageProps<"/orders">) {
  const user = await requirePermission("orders:view");
  const sp = await props.searchParams;
  const q = typeof sp.q === "string" ? sp.q.slice(0, 100) : "";
  const canArchive = hasPermission(user, "orders:archive");
  const more = canArchive ? [...MORE_FILTERS, { value: "archived" as const, label: "المحذوفة" }] : MORE_FILTERS;
  const filters = [...FILTERS, ...more];
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : "";
  const to = typeof sp.to === "string" && isValidDateString(sp.to) ? sp.to : "";
  const hasRange = from !== "" && to !== "" && from <= to;
  const periodValues = (hasRange ? Object.keys(PERIOD_FILTER_LABELS) : []) as OrderStatusFilter[];
  const status = pick(sp.status, [...filters.map((f) => f.value), ...periodValues], "all");
  const sort = pick(sp.sort, SORTS.map((s) => s.value), "newest");
  const page = Math.max(1, Number.parseInt(typeof sp.page === "string" ? sp.page : "1", 10) || 1);
  // A department kind (EMBROIDERY…) or a department id (legacy «كوفرات» and other departments outside the five kinds).
  const deptRows = await prisma.department.findMany({ where: { OR: [{ kind: null }, { kind: { notIn: [...DEPARTMENT_KINDS] } }], items: { some: {} } }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true } });
  const department: string = typeof sp.department === "string" && (isDepartmentKind(sp.department) || deptRows.some((d) => d.id === sp.department) || /^[0-9a-f-]{36}$/i.test(sp.department)) ? sp.department : "";
  const work = typeof sp.work === "string" && isServiceType(sp.work) ? sp.work : "";
  const usesRange = hasRange && (status === "received" || status === "delivered");

  const month = typeof sp.month === "string" && MONTH_RE.test(sp.month) ? resolveMonth(sp.month) : null;
  const result = await listOrders(prisma, user, { query: q, status, sort, page, department: department || undefined, workTypes: work ? [work] : undefined, ...(usesRange ? { from, to } : {}), ...(month ? { receivedMonth: month } : {}) });
  const canCreate = hasPermission(user, "orders:create");
  const showMoney = hasPermission(user, "orders:view-prices");
  // The invoice items of the listed orders (same wording as the order form: service × quantity · department).
  const itemRows = await prisma.orderGroup.findMany({
    where: { orderId: { in: result.items.map((o) => o.id) } },
    orderBy: { position: "asc" },
    select: { orderId: true, position: true, name: true, serviceType: true, quantity: true, department: { select: { name: true } } },
  });
  const itemsOf = (orderId: string) =>
    itemRows
      .filter((g) => g.orderId === orderId)
      .map((g) => ({ label: g.serviceType && isServiceType(g.serviceType) ? SERVICE_CONFIG[g.serviceType].label : (g.name ?? `البند ${g.position}`), quantity: g.quantity, department: g.department?.name ?? null }));
  const departmentOptions = [{ value: "", label: "كل الأقسام" }, ...DEPARTMENT_KINDS.map((k) => ({ value: k, label: DEPARTMENT_KIND_LABELS[k].ar })), ...deptRows.map((d) => ({ value: d.id, label: `${d.name} (قديم)` }))];

  const linkWith = (patch: Record<string, string>) => {
    const params = new URLSearchParams({ ...(q ? { q } : {}), status, sort, ...(department ? { department } : {}), ...(work ? { work } : {}), ...(usesRange ? { from, to } : {}), ...(month ? { month: month.key } : {}), ...patch });
    if (params.get("status") === "all") params.delete("status");
    if (!params.get("department")) params.delete("department");
    if (!params.get("work")) params.delete("work");
    if (!(params.get("status") === "received" || params.get("status") === "delivered")) {
      params.delete("from");
      params.delete("to");
    }
    if (params.get("sort") === "newest") params.delete("sort");
    const qs = params.toString();
    return qs ? `/orders?${qs}` : "/orders";
  };

  const filtered = q !== "" || status !== "all" || department !== "" || work !== "" || month !== null;

  return (
    <div>
      <Flash message={sp.saved === "archived" ? "تم حذف الأوردر (اتنقل للمحذوفة) ✓" : undefined} />
      {status === "archived" && (
        <p className="mb-3 rounded-2xl bg-well p-3 text-sm text-graphite">
          الأوردرات المحذوفة: مش ظاهرة في القوايم ولا حسابات العملاء ولا التقارير. افتح أي أوردر عشان تشوف مين حذفه وليه، أو ترجّعه.
        </p>
      )}
      <PageHeader
        title="كل الأوردرات"
        subtitle={result.total > 0 ? `${formatNumber(result.total)} أوردر` : undefined}
        action={
          canCreate && (
            <Link href="/orders/new" className={buttonVariants({ className: "shrink-0" })}>
              <Plus className="size-5" aria-hidden="true" />
              أوردر جديد
            </Link>
          )
        }
      />

      <div className="space-y-3">
        <SearchBox
          action="/orders"
          defaultValue={q}
          placeholder="دوّر برقم الأوردر أو اسم العميل أو الموبايل"
          hidden={{ month: month?.key, status: status === "all" ? undefined : status, sort: sort === "newest" ? undefined : sort, department: department || undefined, work: work || undefined, from: usesRange ? from : undefined, to: usesRange ? to : undefined }}
        />
        <MonthPicker value={month?.key ?? ""} current={currentMonthKey()} previous={previousMonthKey()} allowAll />
        <DepartmentSelect value={department} options={departmentOptions.map((d) => ({ key: d.value, label: d.label, href: linkWith({ department: d.value, work: "", page: "1" }) }))} />
        {(usesRange || work || (department && !isDepartmentKind(department) && !deptRows.some((d) => d.id === department))) && (
          <p className="flex flex-wrap items-center gap-2 rounded-2xl bg-brand-soft px-3 py-2 text-sm text-brand-ink" data-testid="active-drilldown">
            {usesRange && <span>{PERIOD_FILTER_LABELS[status]}: {formatDateAr(from)} — {formatDateAr(to)}</span>}
            {work && <span>نوع الشغل: {SERVICE_CONFIG[work].label}</span>}
            <Link href={linkWith({ status: "all", work: "", page: "1" })} className="font-semibold underline">شيل الفلتر</Link>
          </p>
        )}
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0" aria-label="فلترة بالحالة">
          {FILTERS.map((f) => (
            <Link
              key={f.value}
              href={linkWith({ status: f.value, page: "1" })}
              aria-current={status === f.value ? "true" : undefined}
              className={cn(
                "inline-flex h-10 shrink-0 items-center rounded-full px-4 text-sm font-semibold transition-[background-color,box-shadow] duration-200",
                status === f.value
                  ? f.value === "overdue"
                    ? "bg-danger-soft text-danger-ink"
                    : "bg-brand-solid text-white"
                  : "bg-surface text-ink border border-line hover:bg-well",
              )}
            >
              {f.label}
            </Link>
          ))}
          <details className="relative shrink-0">
            <summary className={cn("inline-flex h-10 cursor-pointer list-none items-center rounded-full px-4 text-sm font-semibold [&::-webkit-details-marker]:hidden", more.some((m) => m.value === status) ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
              {more.find((m) => m.value === status)?.label ?? "حالات تانية"}
            </summary>
            <div className="absolute z-30 mt-1 flex min-w-44 flex-col rounded-2xl border border-line bg-surface p-1 shadow-lg">
              {more.map((m) => (
                <Link key={m.value} href={linkWith({ status: m.value, page: "1" })} className="rounded-xl px-3 py-2 text-sm hover:bg-well">
                  {m.label}
                </Link>
              ))}
            </div>
          </details>
        </div>
        {(hasPermission(user, "production:view") || hasPermission(user, "deliveries:view")) && (
          <Link href="/orders/history" className="me-4 inline-flex text-sm font-semibold text-violet hover:underline">
            سجل الإنتاج والتسليم بالشهر
          </Link>
        )}
        {hasPermission(user, "payments:view") && (
          <Link href="/orders/overdue-payments" className="inline-flex text-sm font-semibold text-red hover:underline">
            فلوس متأخرة بعد التسليم (١٠ أيام)
          </Link>
        )}
        <div className="flex items-center gap-2 text-sm">
          <span className="shrink-0 text-graphite">الترتيب</span>
          <span className="inline-flex max-w-full overflow-x-auto rounded-full bg-surface p-1 border border-line [scrollbar-width:none]">
          {SORTS.map((s) => (
            <Link
              key={s.value}
              href={linkWith({ sort: s.value, page: "1" })}
              aria-current={sort === s.value ? "true" : undefined}
              className={cn(
                "inline-flex h-8 shrink-0 items-center rounded-full px-3 whitespace-nowrap transition-colors",
                sort === s.value ? "bg-violet-soft font-semibold text-violet" : "text-graphite hover:text-ink",
              )}
            >
              {s.label}
            </Link>
          ))}
          </span>
        </div>
      </div>

      {result.items.length === 0 ? (
        <div className="mt-6 flex flex-col items-center rounded-2xl border-2 border-dashed border-line-strong bg-surface px-6 py-12 text-center">
          <span className="flex size-14 items-center justify-center rounded-2xl bg-violet-soft text-violet">
            <ClipboardList className="size-7" aria-hidden="true" />
          </span>
          <p className="mt-4 font-display text-lg font-semibold">{filtered ? "مفيش أوردرات بالبحث ده" : "لسه مفيش أوردرات"}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {filtered ? "جرّب كلمة تانية أو شيل الفلتر." : "أول أوردر تسجله هيظهر هنا."}
          </p>
          {!filtered && canCreate && (
            <Link href="/orders/new" className={buttonVariants({ size: "lg", className: "mt-5" })}>
              <Plus className="size-5" aria-hidden="true" />
              سجّل أول أوردر
            </Link>
          )}
          {filtered && (
            <Link href="/orders" className={buttonVariants({ variant: "outline", className: "mt-5" })}>
              عرض كل الأوردرات
            </Link>
          )}
        </div>
      ) : (
        <>
          {/* One vertical list on every screen: each order with its invoice items. */}
          <ul className="mt-4 grid grid-cols-1 gap-3" data-testid="orders-list">
            {result.items.map((order) => (
              <li key={order.id}>
                <OrderCard order={order} showMoney={showMoney} items={itemsOf(order.id)} />
              </li>
            ))}
          </ul>

          <Pagination
            page={result.page}
            pageCount={result.pageCount}
            basePath="/orders"
            params={{ month: month?.key, q: q || undefined, status: status === "all" ? undefined : status, sort: sort === "newest" ? undefined : sort, department: department || undefined, work: work || undefined, from: usesRange ? from : undefined, to: usesRange ? to : undefined }}
          />
        </>
      )}
    </div>
  );
}
