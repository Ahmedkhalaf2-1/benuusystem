import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangle, CalendarRange, CheckCircle2, ChevronLeft, Factory, HandCoins, Info, Plus, ReceiptText, ShoppingCart, Truck, UserCheck, type LucideIcon } from "lucide-react";
import { BarList, PairedColumns } from "@/components/dashboard/charts";
import { DepartmentSelect } from "@/components/dashboard/department-select";
import { RememberDashboardFilters } from "@/components/dashboard/remember-filters";
import { MonthPicker } from "@/components/period/month-picker";
import { currentMonthKey, MONTH_RE, previousMonthKey, resolveMonth } from "@/lib/period/month";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { DASHBOARD_PREFS_COOKIE, RANGE_LABELS, RANGE_PRESETS, rangeParams, resolveRange } from "@/lib/dashboard/range";
import { formatDateAr } from "@/lib/dates";
import { prisma } from "@/lib/db/prisma";
import { greetingAr } from "@/lib/format";
import { formatMoneyString } from "@/lib/money";
import { formatNumber } from "@/lib/numbers";
import { formatOrderNumber } from "@/lib/orders/labels";
import { DEPARTMENT_KINDS, type DepartmentKind } from "@/lib/orders/services";
import { cn } from "@/lib/utils";
import { getDashboard, type Dashboard, type Kpi, type MoneyKpi, type UnitQty } from "@/server/services/dashboard-service";

export const metadata: Metadata = { title: "الرئيسية" };

const TODAY = new Intl.DateTimeFormat("ar-EG-u-nu-latn", { weekday: "long", day: "numeric", month: "long", timeZone: "Africa/Cairo" });

type QuickAction = { href: string; label: string; icon: LucideIcon };

function SectionTitle({ id, children, hint, action }: { id: string; children: React.ReactNode; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3">
      <div className="min-w-0">
        <h2 id={id} className="font-display text-[1.15rem] font-semibold tracking-[-0.01em]">
          {children}
        </h2>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-graphite">{hint}</p>}
      </div>
      {action}
    </div>
  );
}

function Basis({ basis }: { basis: "period" | "current" }) {
  return (
    <span className={cn("inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full px-1.5 text-[0.65rem] font-semibold", basis === "period" ? "bg-brand-soft text-brand-ink" : "bg-well text-graphite")}>
      {basis === "period" ? "في الفترة" : "دلوقتي"}
    </span>
  );
}

const TONE: Record<string, string> = { danger: "text-danger-ink", warning: "text-warning-ink", success: "text-green-ink" };

function KpiCard({ k }: { k: Kpi }) {
  return (
    <li>
      <Link href={k.href} className="flex h-full flex-col justify-between gap-2 rounded-2xl border border-line bg-surface p-3 transition-colors hover:border-line-strong" data-testid={`kpi-${k.key}`}>
        <span className="flex items-start justify-between gap-2">
          <span className="text-[0.78rem] leading-snug text-graphite">{k.label}</span>
          <Basis basis={k.basis} />
        </span>
        <span className={cn("tabular font-display text-[1.6rem] leading-none font-semibold", k.value > 0 && k.tone ? TONE[k.tone] : "")}>{formatNumber(k.value)}</span>
      </Link>
    </li>
  );
}

function MoneyCard({ k }: { k: MoneyKpi }) {
  const numeric = /^-?\d+(\.\d+)?$/.test(k.value);
  const body = (
    <>
      <span className="flex items-start justify-between gap-2">
        <span className="text-[0.78rem] leading-snug text-graphite">{k.label}</span>
        <Basis basis={k.basis} />
      </span>
      <span className={cn("tabular font-display text-[1.2rem] leading-tight font-semibold", k.tone ? TONE[k.tone] : "")}>{numeric ? formatMoneyString(k.value) : k.value}</span>
      {k.note && <span className="text-[0.7rem] leading-snug text-graphite">{k.note}</span>}
    </>
  );
  return (
    <li data-testid={`money-${k.key}`}>
      {k.href ? (
        <Link href={k.href} className="flex h-full flex-col gap-1.5 rounded-2xl border border-line bg-surface p-3 transition-colors hover:border-line-strong">
          {body}
        </Link>
      ) : (
        <div className="flex h-full flex-col gap-1.5 rounded-2xl border border-line bg-surface p-3">{body}</div>
      )}
    </li>
  );
}

function Units({ list, empty = "—" }: { list: UnitQty[]; empty?: string }) {
  if (list.length === 0) return <span className="text-graphite">{empty}</span>;
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5">
      {list.map((u) => (
        <span key={u.unit} className="tabular">
          <b className="font-semibold">{formatNumber(u.qty)}</b> {u.label}
        </span>
      ))}
    </span>
  );
}

function Chip({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "true" : undefined}
      className={cn(
        "inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-[0.82rem] font-semibold transition-colors",
        active ? "bg-brand-solid text-white" : "bg-well text-graphite hover:text-ink",
      )}
    >
      {children}
    </Link>
  );
}

/** Dropdown order and names: الكل, then the five departments, then legacy departments (history only). */
const DEPT_LABEL: Record<DepartmentKind, string> = { EMBROIDERY: "التطريز", PRINTING: "الطباعة", PAPER_PRINTING: "طباعة الورق", MANUFACTURING: "التصنيع للغير", POINT_OF_SALE: "نقطة البيع" };
const scopeRank = (s: { key: string; kind: DepartmentKind | null }) => (s.key === "all" ? -1 : s.kind ? DEPARTMENT_KINDS.indexOf(s.kind) : DEPARTMENT_KINDS.length);

/** The month a range covers exactly (whole calendar month), else "". */
function monthOfRange(r: { from: string; to: string }) {
  const m = resolveMonth(r.from.slice(0, 7));
  return m.from === r.from && m.to === r.to ? m.key : "";
}

function parseQuery(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    return Object.fromEntries(new URLSearchParams(decodeURIComponent(raw)));
  } catch {
    return {};
  }
}

export default async function DashboardPage(props: PageProps<"/dashboard">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  // No filter in the URL → reopen on the filters this device chose last time (re-validated on the server).
  const fromUrl = ["scope", "range", "from", "to", "work", "month"].some((k) => str(sp[k]) !== undefined);
  const saved = fromUrl ? {} : parseQuery((await cookies()).get(DASHBOARD_PREFS_COOKIE)?.value);
  const pick = (k: string) => str(sp[k]) ?? saved[k];
  // Shared month selector: a whole calendar month becomes the dashboard's custom range.
  const pickedMonth = MONTH_RE.test(str(sp.month) ?? "") ? resolveMonth(str(sp.month)) : null;
  const range = pickedMonth ? resolveRange({ range: "custom", from: pickedMonth.from, to: pickedMonth.to }) : resolveRange({ range: pick("range"), from: pick("from"), to: pick("to") });
  const data = await getDashboard(prisma, user, { scope: pick("scope"), range, workType: pick("work") ?? null });

  const firstName = user.name.trim().split(/\s+/)[0];
  const canCreate = hasPermission(user, "orders:create");
  const actions = [
    hasPermission(user, "production:record") && { href: "/orders/pick?action=production", label: "تسجيل إنتاج", icon: Factory },
    hasPermission(user, "deliveries:record") && { href: "/orders/pick?action=delivery", label: "تسليم قطع", icon: Truck },
    hasPermission(user, "payments:record") && { href: "/orders/pick?action=payment", label: "تحصيل دفعة", icon: HandCoins },
    hasPermission(user, "expenses:record") && { href: "/expenses/new", label: "تسجيل مصروف", icon: ReceiptText },
    hasPermission(user, "inventory:receive") && { href: "/inventory/purchases/new", label: "المشتريات", icon: ShoppingCart },
    hasPermission(user, "work:record") && hasPermission(user, "workers:view") && { href: "/workers", label: "حضور العمال", icon: UserCheck },
  ].filter(Boolean) as QuickAction[];

  const pulse = data ? (["NEW", "IN_PROGRESS", "ready"] as const).map((key) => data.orders.kpis.find((k) => k.key === key)).filter((k): k is Kpi => !!k) : [];
  const header = (
    <section aria-labelledby="hello" className="stage animate-settle relative overflow-hidden rounded-2xl p-5 text-on-panel sm:p-6">
      <p className="text-sm text-on-panel-muted">{TODAY.format(new Date())}</p>
      <h1 id="hello" className="mt-1 font-display text-[1.75rem] leading-tight font-semibold tracking-[-0.02em]">
        {greetingAr(new Date())} يا {firstName}
      </h1>
      {pulse.length > 0 && (
        <ul className="mt-5 grid grid-cols-3 gap-2" data-testid="dashboard-pulse">
          {pulse.map((k) => (
            <li key={k.key}>
              <Link href={k.href} className="flex h-full flex-col rounded-2xl bg-panel-2 px-3 py-3 ring-1 ring-panel-line transition-colors hover:bg-panel-line">
                <span className="tabular font-display text-[1.9rem] leading-none font-semibold">{formatNumber(k.value)}</span>
                <span className="mt-1.5 text-xs leading-tight text-on-panel-muted">{k.label}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {!data && (
        <p className="mt-3 max-w-[34ch] text-[0.95rem] leading-relaxed text-on-panel-muted" data-testid="no-order-access">
          {actions.length > 0 ? "الإجراءات المتاحة لحسابك تحت." : "حسابك لسه مالوش صلاحيات. كلّم المدير يحدد لك اللي تقدر تشوفه وتعمله."}
        </p>
      )}
    </section>
  );

  const quick = (canCreate || actions.length > 0) && (
    <section aria-labelledby="quick-heading">
      <SectionTitle id="quick-heading">إجراءات سريعة</SectionTitle>
      <ul className="grid grid-cols-3 gap-2.5 md:grid-cols-6">
        {canCreate && (
          <li>
            <Link href="/orders/new" className="flex h-[6.25rem] flex-col justify-between rounded-2xl bg-brand-solid p-3 text-white transition-transform duration-150 active:scale-[0.96]">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-white/15">
                <Plus className="size-6" strokeWidth={2.5} aria-hidden="true" />
              </span>
              <span className="font-display text-[0.88rem] leading-snug font-semibold">أوردر جديد</span>
            </Link>
          </li>
        )}
        {actions.map((a) => (
          <li key={a.href}>
            <Link href={a.href} className="flex h-[6.25rem] flex-col justify-between rounded-2xl border border-line bg-surface p-3 transition-[transform,box-shadow] duration-150 hover:border-line-strong active:scale-[0.96]">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-ink">
                <a.icon className="size-5" strokeWidth={2.1} aria-hidden="true" />
              </span>
              <span className="font-display text-[0.88rem] leading-snug font-semibold">{a.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );

  if (!data) {
    return (
      <div className="space-y-7">
        {header}
        {quick}
      </div>
    );
  }

  const base = { scope: data.scope.key, ...rangeParams(data.range), ...(data.workType ? { work: data.workType } : {}) };
  const href = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...base, ...patch })) if (v) p.set(k, v);
    return `/dashboard?${p.toString()}`;
  };
  const currentQuery = new URLSearchParams(Object.entries(base).filter(([, v]) => v) as [string, string][]).toString();

  return (
    <div className="space-y-7">
      <RememberDashboardFilters query={currentQuery} />
      {header}
      {quick}

      {/* Filters: scope (department), period, work type — one row each, scrollable on phones. */}
      <section aria-label="فلاتر لوحة التحكم" className="space-y-2.5">
        {data.scopes.length > 1 && (
          <DepartmentSelect
            value={data.scope.key}
            options={[...data.scopes]
              .sort((a, b) => scopeRank(a) - scopeRank(b))
              .map((s) => ({ key: s.key, label: s.key === "all" ? "الكل" : s.kind ? DEPT_LABEL[s.kind] : `${s.name} (قديم)`, href: href({ scope: s.key, work: undefined }) }))}
          />
        )}
        <nav aria-label="الفترة" className="-mx-4 flex items-center gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
          <CalendarRange className="size-4 shrink-0 text-graphite" aria-hidden="true" />
          <MonthPicker value={monthOfRange(data.range)} current={currentMonthKey()} previous={previousMonthKey()} />
          {RANGE_PRESETS.filter((p) => p !== "custom").map((p) => (
            <Chip key={p} href={href({ range: p === "month" ? undefined : p, from: undefined, to: undefined })} active={data.range.preset === p}>
              {RANGE_LABELS[p]}
            </Chip>
          ))}
        </nav>
        <details className="group" open={data.range.preset === "custom"}>
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 text-xs text-graphite [&::-webkit-details-marker]:hidden">
            <span data-testid="dashboard-range">
              {formatDateAr(data.range.from)} — {formatDateAr(data.range.to)}
            </span>
            <span className="font-semibold text-brand-ink underline underline-offset-2">فترة مخصوصة</span>
          </summary>
        <form action="/dashboard" className="mt-2 flex flex-wrap items-end gap-2 text-sm">
          <input type="hidden" name="scope" value={data.scope.key} />
          <input type="hidden" name="range" value="custom" />
          {data.workType && <input type="hidden" name="work" value={data.workType} />}
          <label className="flex flex-col gap-1">
            <span className="text-xs text-graphite">من</span>
            <input type="date" name="from" defaultValue={data.range.from} required className="h-10 rounded-xl border border-line bg-surface px-2" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-graphite">إلى</span>
            <input type="date" name="to" defaultValue={data.range.to} required className="h-10 rounded-xl border border-line bg-surface px-2" />
          </label>
          <button type="submit" className="h-10 rounded-xl bg-brand-solid px-4 font-semibold text-white">
            عرض
          </button>
        </form>
        </details>
        {data.workTypes.length > 1 && (
          <nav aria-label="نوع الشغل" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
            <Chip href={href({ work: undefined })} active={!data.workType}>
              كل أنواع الشغل
            </Chip>
            {data.workTypes.map((w) => (
              <Chip key={w.key} href={href({ work: w.key })} active={data.workType === w.key}>
                {w.label}
              </Chip>
            ))}
          </nav>
        )}
      </section>

      {/* Alerts: actionable, each opens the records behind it. */}
      {data.alerts.length > 0 && (
        <section aria-labelledby="alerts-h">
          <h2 id="alerts-h" className="sr-only">
            تنبيهات
          </h2>
          <ul className="flex flex-wrap gap-2" data-testid="dashboard-alerts">
            {data.alerts.map((a) => (
              <li key={a.key}>
                <Link
                  href={a.href}
                  className={cn(
                    "inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold",
                    a.level === "danger" ? "bg-danger-solid text-white" : a.level === "warning" ? "bg-warning-soft text-warning-ink" : "bg-brand-soft text-brand-ink",
                  )}
                >
                  {a.level === "info" ? <Info className="size-3.5" aria-hidden="true" /> : <AlertTriangle className="size-3.5" aria-hidden="true" />}
                  {a.text}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <OrdersSection data={data} />
      {data.department && <DepartmentSection data={data} />}
      {data.finance && <FinanceSection data={data} />}
      {data.inventory && <InventorySection data={data} />}
      {data.departments && <DepartmentsSection data={data} />}
    </div>
  );
}

function OrdersSection({ data }: { data: Dashboard }) {
  const o = data.orders;
  const statusRows = o.kpis.filter((k) => ["NEW", "IN_PROGRESS", "materials", "ready", "overdue"].includes(k.key)).map((k) => ({ label: k.label, value: k.value, href: k.href }));
  return (
    <section aria-labelledby="orders-h" className="space-y-4">
      <SectionTitle id="orders-h" hint="كل أوردر بيتعد مرة واحدة حتى لو فيه أكتر من قسم. «في الفترة» بتتبع الفلتر؛ «دلوقتي» حالة النهارده. اضغط أي رقم يفتح الأوردرات نفسها.">
        الأوردرات — {data.scope.name}
        {data.workType ? ` · ${data.workTypes.find((w) => w.key === data.workType)?.label}` : ""}
      </SectionTitle>
      <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-4" data-testid="order-kpis">
        {o.kpis.map((k) => (
          <KpiCard key={k.key} k={k} />
        ))}
      </ul>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="rounded-2xl border border-line bg-surface p-4 text-sm">
          <h3 className="font-display font-semibold">البنود وحجم الشغل (دلوقتي)</h3>
          <p className="mt-0.5 text-xs text-graphite">بنود الفاتورة في الأوردرات الشغّالة — عدد بنود، مش عدد أوردرات.</p>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2" data-testid="item-counts">
            <div><dt className="text-xs text-graphite">بنود مفتوحة</dt><dd className="tabular font-semibold">{formatNumber(o.items.open)}</dd></div>
            <div><dt className="text-xs text-graphite">لسه مبدأتش</dt><dd className="tabular font-semibold">{formatNumber(o.items.notStarted)}</dd></div>
            <div><dt className="text-xs text-graphite">في الإنتاج</dt><dd className="tabular font-semibold">{formatNumber(o.items.inProduction)}</dd></div>
            <div><dt className="text-xs text-graphite">خلصت ومستنية تسليم</dt><dd className="tabular font-semibold">{formatNumber(o.items.ready)}</dd></div>
            <div className="col-span-2"><dt className="text-xs text-graphite">لسه هيتنتج</dt><dd><Units list={o.workload.pending} /></dd></div>
            <div className="col-span-2"><dt className="text-xs text-graphite">جاهز ومستني التسليم للعميل</dt><dd><Units list={o.workload.readyNotDelivered} /></dd></div>
          </dl>
        </div>
        <div className="rounded-2xl border border-line bg-surface p-4 text-sm">
          <h3 className="font-display font-semibold">الإنتاج والتسليم في الفترة</h3>
          <p className="mt-0.5 text-xs text-graphite">الإنتاج بتاريخ تسجيله، والتسليم بتاريخ التسليم الفعلي للعميل. كل وحدة لوحدها.</p>
          <dl className="mt-3 space-y-2" data-testid="production-period">
            <div><dt className="text-xs text-graphite">قطع خلصت (جاهزة)</dt><dd><Units list={data.production.finished} /></dd></div>
            <div><dt className="text-xs text-graphite">عمليات إنتاج متسجلة (كل عملية لوحدها)</dt><dd><Units list={data.production.operations} /></dd></div>
            <div><dt className="text-xs text-graphite">اتسلّم للعميل</dt><dd><Units list={data.production.delivered} /></dd></div>
            <div className="flex flex-wrap gap-x-5">
              <span className="text-xs text-graphite">تسليم أماكن داخلي: <b className="tabular text-ink">{formatNumber(data.production.placementHandovers)}</b></span>
              <span className="text-xs text-graphite">قطع اتسلمت من التصنيع للتزيين: <b className="tabular text-ink">{formatNumber(data.production.garmentHandovers)}</b></span>
            </div>
          </dl>
        </div>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <BarList title="حالة الأوردرات دلوقتي" caption="عدد أوردرات — الحالات مش بتتجمع (أوردر ممكن يكون متأخر وجاهز في نفس الوقت)." rows={statusRows} unit="أوردر" />
        <section aria-labelledby="attention-h" className="rounded-2xl border border-line bg-surface p-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 id="attention-h" className="font-display text-[0.98rem] font-semibold">محتاج انتباه — متأخر أو ميعاده خلال 3 أيام</h3>
            {(o.kpis.find((k) => k.key === "overdue")?.value ?? 0) > o.attention.length && (
              <Link href={o.kpis.find((k) => k.key === "overdue")!.href} className="shrink-0 text-xs font-semibold text-brand-ink underline">
                كل المتأخر ({formatNumber(o.kpis.find((k) => k.key === "overdue")!.value)})
              </Link>
            )}
          </div>
          {o.attention.length === 0 ? (
            <p className="mt-3 flex items-center gap-2 rounded-xl bg-green-soft px-3 py-3 text-sm font-semibold text-green-ink">
              <CheckCircle2 className="size-5 shrink-0" aria-hidden="true" />
              مفيش حاجة متأخرة أو مستعجلة دلوقتي.
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-hairline text-sm">
              {o.attention.map((a) => (
                <li key={a.id}>
                  <Link href={a.href} className="flex items-center justify-between gap-3 py-2.5 hover:text-brand-ink">
                    <span className="min-w-0">
                      <span className="tabular font-semibold">{formatOrderNumber(a.number)}</span> · <span className="truncate">{a.title}</span>
                      <span className="block truncate text-xs text-graphite">{a.customer}</span>
                    </span>
                    <span className={cn("shrink-0 text-xs font-semibold", a.overdue ? "text-danger-ink" : "text-warning-ink")}>{a.overdue ? "متأخر" : "قريب"} · {formatDateAr(a.deliveryDate)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {o.services.length > 0 && (
        <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
          <table className="w-full min-w-[34rem] text-sm" data-testid="service-breakdown">
            <caption className="p-4 pb-2 text-start">
              <span className="block font-display font-semibold">الشغل المفتوح حسب نوع الشغل</span>
              <span className="block text-xs text-graphite">كل صف بوحدة واحدة — مفيش جمع بين قطع وأمتار.</span>
            </caption>
            <thead className="text-xs text-graphite">
              <tr>
                <th className="px-4 py-2 text-start font-medium">نوع الشغل</th>
                <th className="px-2 py-2 text-start font-medium">بنود</th>
                <th className="px-2 py-2 text-start font-medium">المطلوب</th>
                <th className="px-2 py-2 text-start font-medium">جاهز</th>
                <th className="px-2 py-2 text-start font-medium">اتسلّم</th>
                <th className="px-2 py-2 text-start font-medium">باقي</th>
                <th className="px-4 py-2 text-start font-medium">متر طولي</th>
              </tr>
            </thead>
            <tbody className="tabular">
              {o.services.map((s) => (
                <tr key={`${s.service}-${s.unit}`} className="border-t border-hairline">
                  <td className="px-4 py-2">{s.label}</td>
                  <td className="px-2 py-2">{formatNumber(s.items)}</td>
                  <td className="px-2 py-2">{formatNumber(s.ordered)} {s.unitLabel}</td>
                  <td className="px-2 py-2">{formatNumber(s.ready)}</td>
                  <td className="px-2 py-2">{formatNumber(s.delivered)}</td>
                  <td className="px-2 py-2 font-semibold">{formatNumber(s.pending)}</td>
                  <td className="px-4 py-2">{s.meters ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function DepartmentSection({ data }: { data: Dashboard }) {
  const d = data.department!;
  const empty = d.stages.length + d.placements.length + d.sizes.length + d.requirements.length === 0 && !d.garments && !d.money;
  if (empty) return null;
  return (
    <section aria-labelledby="dept-h" className="space-y-3">
      <SectionTitle id="dept-h" hint="الشغل المفتوح للقسم بس.">شغل القسم بالتفصيل</SectionTitle>
      {d.money && (
        <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <MoneyCard k={{ key: "workValue", label: "قيمة شغل القسم (أوردرات اتستلمت في الفترة)", value: d.money.workValue, basis: "period", note: "قيمة بنود القسم بس — مش إيراد ولا إجمالي الفاتورة" }} />
          {d.money.collected !== null && <MoneyCard k={{ key: "collected", label: "نصيب القسم من التحصيل (موزع بالنسبة)", value: d.money.collected, basis: "period" }} />}
          {d.money.outstanding !== null && <MoneyCard k={{ key: "outstanding", label: "الباقي على شغل القسم", value: d.money.outstanding, basis: "period" }} />}
        </ul>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {d.stages.length > 0 && <BarList title="مراحل الإنتاج الحالية" caption="كل بند مفتوح في أول مرحلة لسه مخلصتش." rows={d.stages.map((s) => ({ label: s.label, value: s.items }))} unit="بند" />}
        {d.placements.length > 0 && (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface p-4">
            <h3 className="font-display text-[0.98rem] font-semibold">تقدّم الأماكن</h3>
            <p className="text-xs text-graphite">قطع مطلوبة لكل مكان / اتنفذت / اتسلمت داخليًا.</p>
            <table className="mt-2 w-full text-sm">
              <tbody className="tabular">
                {d.placements.map((p) => (
                  <tr key={p.label} className="border-t border-hairline">
                    <td className="py-1.5">{p.label}</td>
                    <td className="py-1.5">{formatNumber(p.required)}</td>
                    <td className="py-1.5">{formatNumber(p.produced)}</td>
                    <td className="py-1.5">{formatNumber(p.handedOver)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d.sizes.length > 0 && <BarList title="المقاسات اللي لسه هتتنتج" caption="قطع — من البنود المفتوحة اللي ليها مقاسات." rows={d.sizes.map((s) => ({ label: s.label, value: s.pending }))} unit="قطعة" />}
        {d.garments && (
          <div className="rounded-2xl border border-line bg-surface p-4 text-sm">
            <h3 className="font-display text-[0.98rem] font-semibold">تسليم القطع للتزيين</h3>
            <p className="mt-1">بنود تصنيع مرتبطة: <b className="tabular">{formatNumber(d.garments.sourceItems)}</b></p>
            <p>قطع مطلوبة للتطريز/الطباعة: <b className="tabular">{formatNumber(d.garments.dependentPieces)}</b> · اتسلّم: <b className="tabular">{formatNumber(d.garments.handedOver)}</b></p>
          </div>
        )}
      </div>
      {d.requirements.length > 0 && (
        <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
          <table className="w-full min-w-[36rem] text-sm" data-testid="dept-requirements">
            <caption className="p-4 pb-2 text-start font-display font-semibold">الخامات المطلوبة للشغل المفتوح</caption>
            <thead className="text-xs text-graphite">
              <tr>
                <th className="px-4 py-2 text-start font-medium">الخامة</th>
                <th className="px-2 py-2 text-start font-medium">أوردر</th>
                <th className="px-2 py-2 text-start font-medium">مطلوب</th>
                <th className="px-2 py-2 text-start font-medium">محجوز</th>
                <th className="px-2 py-2 text-start font-medium">اتصرف</th>
                <th className="px-2 py-2 text-start font-medium">متاح في المخزن</th>
                <th className="px-4 py-2 text-start font-medium">محتاج يتشترى</th>
              </tr>
            </thead>
            <tbody className="tabular">
              {d.requirements.map((r, i) => (
                <tr key={i} className="border-t border-hairline">
                  <td className="px-4 py-2">{r.product}</td>
                  <td className="px-2 py-2"><Link href={r.href} className="text-brand-ink underline">{r.order}</Link></td>
                  <td className="px-2 py-2">{r.required} {r.unitLabel}</td>
                  <td className="px-2 py-2">{r.reserved}</td>
                  <td className="px-2 py-2">{r.consumed}</td>
                  <td className="px-2 py-2">{r.availableNow}</td>
                  <td className={cn("px-4 py-2 font-semibold", Number(r.toProcure) > 0 ? "text-warning-ink" : "")}>{r.toProcure}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function FinanceSection({ data }: { data: Dashboard }) {
  const f = data.finance!;
  const period = f.kpis.filter((k) => k.basis === "period");
  const current = f.kpis.filter((k) => k.basis === "current");
  return (
    <section aria-labelledby="money-h" className="space-y-4">
      <SectionTitle
        id="money-h"
        hint="المبيعات المفوترة غير الإيراد المعترف به غير الفلوس اللي اتحصلت غير الأرصدة. أرقام إدارية — مش قوائم مالية رسمية أو ضريبية."
        action={data.access.profit && (
          <Link href="/accounts" className="inline-flex h-9 shrink-0 items-center gap-0.5 rounded-full px-3 text-sm font-semibold text-brand-ink hover:bg-brand-soft">
            الحسابات
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Link>
        )}
      >
        الفلوس
      </SectionTitle>
      {f.provisional && f.provisional.provisional > 0 && (
        <p className="flex items-start gap-2 rounded-2xl bg-warning-soft p-3 text-sm text-warning-ink" data-testid="provisional-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          النتيجة مبدئية: {formatNumber(f.provisional.provisional)} من {formatNumber(f.provisional.recognised)} أوردر اتعرف بإيرادهم في الفترة تكاليفهم لسه مش مقفولة — الربح ممكن يتغير.
        </p>
      )}
      {f.negativeAccounts.length > 0 && (
        <ul className="space-y-1.5" data-testid="negative-treasury">
          {f.negativeAccounts.map((a) => (
            <li key={a.id}>
              <Link href={a.href} className="flex items-center gap-2 rounded-2xl bg-danger-soft p-3 text-sm font-semibold text-danger-ink">
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                رصيد «{a.name}» بالسالب: {formatMoneyString(a.balance)} — افتح الحركات وراجعها
              </Link>
            </li>
          ))}
        </ul>
      )}
      {period.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-graphite">نتيجة الفترة</h3>
          <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-4">{period.map((k) => <MoneyCard key={k.key} k={k} />)}</ul>
        </div>
      )}
      {current.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-graphite">الأرصدة دلوقتي</h3>
          <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-4">{current.map((k) => <MoneyCard key={k.key} k={k} />)}</ul>
        </div>
      )}
      {f.unresolved.length > 0 && (
        <div className="rounded-2xl border border-line bg-surface p-4 text-sm">
          <h3 className="font-display font-semibold">سجلات مالية محتاجة حل</h3>
          <ul className="mt-2 divide-y divide-hairline" data-testid="unresolved">
            {f.unresolved.map((u) => (
              <li key={u.key}>
                <Link href={u.href} className="flex justify-between gap-3 py-2 hover:text-brand-ink">
                  <span>{u.label}</span>
                  <b className={cn("tabular", u.count > 0 ? "text-warning-ink" : "text-green-ink")}>{u.count > 0 ? formatNumber(u.count) : "تمام"}</b>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {f.trend && (
          <PairedColumns
            title="الإيراد المعترف به والتكاليف المباشرة — آخر 6 شهور"
            caption="ج.م، بشهر التسليم الكامل. نفس أرقام تقرير ربحية الأقسام."
            months={f.trend.map((t) => ({ month: t.month, a: t.revenue, b: t.directCosts }))}
            a="الإيراد"
            b="التكاليف المباشرة"
          />
        )}
        {f.cash && (
          <PairedColumns
            title="الفلوس اللي دخلت وخرجت — آخر 6 شهور"
            caption="ج.م، بتاريخ الدفع الفعلي. حركة فلوس — مش ربح."
            months={f.cash.map((c) => ({ month: c.month, a: c.receipts, b: c.payments }))}
            a="دخل"
            b="خرج"
          />
        )}
      </div>
    </section>
  );
}

function InventorySection({ data }: { data: Dashboard }) {
  const i = data.inventory!;
  return (
    <section aria-labelledby="inv-h" className="space-y-3">
      <SectionTitle
        id="inv-h"
        hint="الكميات متجمعة لكل وحدة لوحدها (كيلو مع كيلو، متر مع متر)."
        action={
          <Link href="/inventory" className="inline-flex h-9 shrink-0 items-center gap-0.5 rounded-full px-3 text-sm font-semibold text-brand-ink hover:bg-brand-soft">
            المخزن
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Link>
        }
      >
        المخزن
      </SectionTitle>
      <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <li><Link href="/inventory" className="flex h-full flex-col gap-1 rounded-2xl border border-line bg-surface p-3"><span className="text-xs text-graphite">أصناف نشطة</span><b className="tabular font-display text-[1.4rem]">{formatNumber(i.products)}</b></Link></li>
        <li><Link href="/inventory?low=1" className="flex h-full flex-col gap-1 rounded-2xl border border-line bg-surface p-3"><span className="text-xs text-graphite">تحت الحد الأدنى</span><b className={cn("tabular font-display text-[1.4rem]", i.low.length > 0 && "text-warning-ink")}>{formatNumber(i.low.length)}</b></Link></li>
        <li><Link href="/inventory/requirements" className="flex h-full flex-col gap-1 rounded-2xl border border-line bg-surface p-3"><span className="text-xs text-graphite">احتياجات خامات مفتوحة</span><b className="tabular font-display text-[1.4rem]">{formatNumber(i.openRequirements)}</b></Link></li>
        <li><Link href="/inventory/purchases" className="flex h-full flex-col gap-1 rounded-2xl border border-line bg-surface p-3"><span className="text-xs text-graphite">طلبات شراء مستنية / استلام جزئي</span><b className="tabular font-display text-[1.4rem]">{formatNumber(i.procurements.ordered)} / {formatNumber(i.procurements.partial)}</b></Link></li>
      </ul>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="overflow-x-auto rounded-2xl border border-line bg-surface p-4 text-sm">
          <h3 className="font-display font-semibold">الرصيد حسب الوحدة</h3>
          {i.stock.length === 0 ? (
            <p className="mt-2 text-graphite">مفيش أصناف لسه.</p>
          ) : (
            <table className="mt-2 w-full">
              <thead className="text-xs text-graphite"><tr><th className="py-1 text-start font-medium">الوحدة</th><th className="py-1 text-start font-medium">في المخزن</th><th className="py-1 text-start font-medium">محجوز</th><th className="py-1 text-start font-medium">متاح</th></tr></thead>
              <tbody className="tabular">
                {i.stock.map((s) => (
                  <tr key={s.unit} className="border-t border-hairline"><td className="py-1.5">{s.label}</td><td className="py-1.5">{s.onHand}</td><td className="py-1.5">{s.reserved}</td><td className="py-1.5">{s.available}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          {i.toProcure.length > 0 && <p className="mt-3 text-xs text-warning-ink">محتاج يتشترى: {i.toProcure.map((t) => `${t.qty} ${t.label}`).join(" · ")}</p>}
          <p className="mt-2 text-xs text-graphite">أصناف خلصت من المخزن: {formatNumber(i.outOfStock)}</p>
          {i.valuation !== null && (
            <p className="mt-1 text-xs">
              قيمة المخزن (بمتوسط التكلفة): <b className="tabular">{formatMoneyString(i.valuation)}</b>
              {i.unknownCostProducts ? <span className="text-warning-ink"> — {formatNumber(i.unknownCostProducts)} رصيد تكلفته مش معروفة ومش داخل</span> : null}
            </p>
          )}
        </div>
        <div className="rounded-2xl border border-line bg-surface p-4 text-sm">
          <h3 className="font-display font-semibold">آخر حركات المخزن</h3>
          {i.recentMovements.length === 0 ? (
            <p className="mt-2 text-graphite">مفيش حركات لسه.</p>
          ) : (
            <ul className="mt-2 divide-y divide-hairline">
              {i.recentMovements.map((m) => (
                <li key={m.id} className="flex justify-between gap-3 py-1.5">
                  <span className="min-w-0 truncate">{m.product}</span>
                  <span className="tabular shrink-0 text-xs text-graphite">{m.quantity} {m.unitLabel} · {formatDateAr(m.date)}</span>
                </li>
              ))}
            </ul>
          )}
          <Link href="/inventory/movements" className="mt-2 inline-flex text-xs font-semibold text-brand-ink underline">كل الحركات</Link>
        </div>
      </div>
    </section>
  );
}

function DepartmentsSection({ data }: { data: Dashboard }) {
  const d = data.departments!;
  const showMoney = d.rows.some((r) => r.money);
  return (
    <section aria-labelledby="depts-h" className="space-y-3">
      <SectionTitle id="depts-h" hint="مقارنة بالأرقام الفعلية بس — مفيش «تقييم» محسوب. الأوردر اللي فيه أكتر من قسم بيظهر في كل قسم من أقسامه هنا، لكنه بيتعد مرة واحدة في الإجمالي فوق.">
        أداء الأقسام
      </SectionTitle>
      {showMoney && (
        <BarList
          title="صافي نتيجة كل قسم في الفترة"
          caption="ج.م — إيراد معترف به − تكاليف مباشرة − مصاريف القسم − الثابتة − المصاريف العامة الموزعة."
          rows={d.rows.filter((r) => r.money).map((r) => ({ label: r.name, value: Number(r.money!.netResult), href: r.href }))}
          format="money"
        />
      )}
      <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <table className="w-full min-w-[44rem] text-sm" data-testid="department-performance">
          <thead className="text-xs text-graphite">
            <tr>
              <th className="px-4 py-2 text-start font-medium">القسم</th>
              <th className="px-2 py-2 text-start font-medium">أوردرات شغّالة</th>
              <th className="px-2 py-2 text-start font-medium">متأخرة</th>
              <th className="px-2 py-2 text-start font-medium">لسه هيتنتج</th>
              <th className="px-2 py-2 text-start font-medium">اتنتج في الفترة</th>
              {showMoney && (
                <>
                  <th className="px-2 py-2 text-start font-medium">مفوتر</th>
                  <th className="px-2 py-2 text-start font-medium">إيراد معترف به</th>
                  <th className="px-2 py-2 text-start font-medium">تكاليف مباشرة</th>
                  <th className="px-2 py-2 text-start font-medium">مجمل الربح</th>
                  <th className="px-2 py-2 text-start font-medium">مصاريف القسم</th>
                  <th className="px-2 py-2 text-start font-medium">عامة موزعة</th>
                  <th className="px-4 py-2 text-start font-medium">الصافي</th>
                </>
              )}
            </tr>
          </thead>
          <tbody className="tabular">
            {d.rows.map((r) => (
              <tr key={r.departmentId ?? "none"} className="border-t border-hairline align-top">
                <td className="px-4 py-2">
                  <Link href={r.href} className="font-semibold text-brand-ink underline-offset-2 hover:underline">{r.name}</Link>
                  {r.legacy && r.departmentId && <span className="ms-1 text-xs text-graphite">(قديم)</span>}
                </td>
                <td className="px-2 py-2">{formatNumber(r.openOrders)}</td>
                <td className={cn("px-2 py-2", r.delayedOrders > 0 && "font-semibold text-danger-ink")}>{formatNumber(r.delayedOrders)}</td>
                <td className="px-2 py-2"><Units list={r.pending} /></td>
                <td className="px-2 py-2"><Units list={r.producedInPeriod} /></td>
                {showMoney && (
                  <>
                    <td className="px-2 py-2">{r.money ? formatMoneyString(r.money.invoiced) : "—"}</td>
                    <td className="px-2 py-2">{r.money ? formatMoneyString(r.money.revenue) : "—"}</td>
                    <td className="px-2 py-2">{r.money ? formatMoneyString(r.money.directCosts) : "—"}</td>
                    <td className="px-2 py-2">{r.money ? formatMoneyString(r.money.grossProfit) : "—"}</td>
                    <td className="px-2 py-2">{r.money ? formatMoneyString((Number(r.money.directExpenses) + Number(r.money.fixedCosts)).toFixed(2)) : "—"}</td>
                    <td className="px-2 py-2">{r.money ? formatMoneyString(r.money.allocatedExpenses) : "—"}</td>
                    <td className={cn("px-4 py-2 font-semibold", r.money && Number(r.money.netResult) < 0 && "text-danger-ink")}>{r.money ? formatMoneyString(r.money.netResult) : "—"}</td>
                  </>
                )}
              </tr>
            ))}
            {showMoney && d.unallocated && (
              <tr className="border-t border-line bg-well/60" data-testid="unallocated-row">
                <td className="px-4 py-2 font-semibold">غير موزع</td>
                <td colSpan={4} className="px-2 py-2 text-xs text-graphite">مبالغ ملهاش قسم بشكل موثوق — ظاهرة لحد ما تتوزع.</td>
                <td className="px-2 py-2">—</td>
                <td className="px-2 py-2">{formatMoneyString(d.unallocated.revenue)}</td>
                <td className="px-2 py-2">{formatMoneyString((Number(d.unallocated.directCosts) + Number(d.unallocated.labor)).toFixed(2))}</td>
                <td className="px-2 py-2">—</td>
                <td className="px-2 py-2">{formatMoneyString((Number(d.unallocated.generalExpenses) + Number(d.unallocated.fixedCosts)).toFixed(2))}</td>
                <td className="px-2 py-2">—</td>
                <td className="px-4 py-2">—</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {d.reconciles && (
        <p className={cn("text-xs", Object.values(d.reconciles).every(Boolean) ? "text-green-ink" : "text-danger-ink")} data-testid="reconciles">
          {Object.values(d.reconciles).every(Boolean) ? "✓ مجموع الأقسام + غير الموزع = إجمالي الشركة (إيراد، تكاليف، مصاريف، صافي)." : "تنبيه: مجموع الأقسام مش مطابق لإجمالي الشركة — راجع تقرير ربحية الأقسام."}
        </p>
      )}
    </section>
  );
}
