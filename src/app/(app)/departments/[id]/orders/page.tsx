import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardList } from "lucide-react";
import { DepartmentOrderCard } from "@/components/departments/department-ui";
import { EmptyState } from "@/components/ds/primitives";
import { PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { SearchBox } from "@/components/search-box";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { formatNumber } from "@/lib/numbers";
import { cn } from "@/lib/utils";
import { listDepartmentOrders, type DepartmentOrderFilter } from "@/server/services/department-service";
import { ORDER_FILTER_LABELS } from "@/server/services/order-filters";
import { isValidDateString } from "@/lib/dates";
import { isServiceType, SERVICE_CONFIG } from "@/lib/orders/services";
import { orNotFound } from "../../load";

export const metadata: Metadata = { title: "أوردرات القسم" };

const FILTERS: { value: DepartmentOrderFilter; label: string }[] = [
  { value: "open", label: "شغّالة" },
  { value: "completed", label: "مكتملة" },
  { value: "all", label: "الكل" },
];

/** States reached from the dashboard (same definitions as the KPI that links here). */
const EXTRA = ["NEW", "IN_PROGRESS", "overdue", "materials", "ready", "produced", "partial", "costs", "cost-review", "received", "delivered", "CANCELLED"] as const;

export default async function DepartmentOrdersPage(props: PageProps<"/departments/[id]/orders">) {
  const user = await requireUser();
  const { id } = await props.params;
  const sp = await props.searchParams;
  const from = typeof sp.from === "string" && isValidDateString(sp.from) ? sp.from : undefined;
  const to = typeof sp.to === "string" && isValidDateString(sp.to) ? sp.to : undefined;
  const raw = typeof sp.filter === "string" ? sp.filter : "";
  const filter: DepartmentOrderFilter = FILTERS.find((f) => f.value === raw)?.value ?? ((EXTRA as readonly string[]).includes(raw) && ((raw !== "received" && raw !== "delivered") || (from && to)) ? (raw as DepartmentOrderFilter) : "open");
  const work = typeof sp.work === "string" && isServiceType(sp.work) ? sp.work : undefined;
  const q = typeof sp.q === "string" ? sp.q.slice(0, 100) : "";
  const page = Math.max(1, Number.parseInt(typeof sp.page === "string" ? sp.page : "1", 10) || 1);
  const result = await orNotFound(() => listDepartmentOrders(prisma, user, id, { filter, page, query: q, from, to, work }));
  const base = `/departments/${result.department.departmentId}`;
  const extraLabel = FILTERS.some((f) => f.value === filter) ? null : ORDER_FILTER_LABELS[filter as keyof typeof ORDER_FILTER_LABELS];
  const link = (f: DepartmentOrderFilter) => {
    const params = new URLSearchParams({ ...(f !== "open" ? { filter: f } : {}), ...(q ? { q } : {}) });
    const qs = params.toString();
    return qs ? `${base}/orders?${qs}` : `${base}/orders`;
  };

  return (
    <div>
      <PageHeader title={`أوردرات ${result.department.name}`} subtitle={`${formatNumber(result.total)} أوردر — بنود القسم بس`} backHref={base} backLabel={result.department.name} />
      <div className="space-y-3">
        <SearchBox action={`${base}/orders`} defaultValue={q} placeholder="دوّر برقم الأوردر أو اسمه أو اسم العميل" hidden={{ filter: filter === "open" ? undefined : filter }} />
        {(extraLabel || work) && (
          <p className="flex flex-wrap gap-2 rounded-2xl bg-brand-soft px-3 py-2 text-sm text-brand-ink" data-testid="active-drilldown">
            {extraLabel && <span>{extraLabel}{from && to && (filter === "received" || filter === "delivered") ? ` (${from} — ${to})` : ""}</span>}
            {work && <span>نوع الشغل: {SERVICE_CONFIG[work].label}</span>}
            <Link href={link("open")} className="font-semibold underline">شيل الفلتر</Link>
          </p>
        )}
        <div className="flex gap-2" aria-label="فلترة">
          {FILTERS.map((f) => (
            <Link
              key={f.value}
              href={link(f.value)}
              aria-current={filter === f.value ? "true" : undefined}
              className={cn(
                "inline-flex h-10 items-center rounded-full px-4 text-sm font-semibold transition-colors",
                filter === f.value ? "bg-brand-solid text-white" : "border border-line bg-surface text-ink hover:bg-well",
              )}
            >
              {f.label}
            </Link>
          ))}
        </div>
      </div>
      {result.items.length === 0 ? (
        <div className="mt-5">
          <EmptyState icon={ClipboardList} title={q ? "مفيش أوردرات بالبحث ده" : "مفيش أوردرات هنا"}>
            {filter === "open" ? "مفيش شغل مفتوح للقسم دلوقتي." : "جرّب فلتر تاني."}
          </EmptyState>
        </div>
      ) : (
        <ul className="mt-4 grid gap-3 lg:grid-cols-2">
          {result.items.map((row) => (
            <li key={row.orderId}>
              <DepartmentOrderCard row={row} href={`${base}/orders/${row.orderId}`} />
            </li>
          ))}
        </ul>
      )}
      <Pagination page={result.page} pageCount={result.pageCount} basePath={`${base}/orders`} params={{ filter: filter === "open" ? undefined : filter, q: q || undefined }} />
    </div>
  );
}
