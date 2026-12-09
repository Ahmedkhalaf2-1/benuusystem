import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Archive, Banknote, CalendarDays, ClipboardList, Eye, Factory, HardHat, History, Layers, Pencil, Phone, ReceiptText, TrendingUp, Truck, Wallet } from "lucide-react";
import { ArchiveOrderForm, RestoreOrderForm } from "@/components/orders/archive-order";
import { OrderVisibilityForm } from "@/components/orders/order-visibility-picker";
import { VISIBILITY_LABELS } from "@/lib/orders/visibility";
import { getOrderAccess, listAssignableStaff } from "@/server/services/order-visibility-service";
import { OrderItemsList } from "@/components/orders/order-items-section";
import { ARCHIVE_BLOCKER_LABELS, getArchiveCheck } from "@/server/services/order-archive-service";
import { OrderInvoiceActions } from "@/components/documents/document-actions";
import { Fold, ProductionBreakdown, ProductionReadout, StagesCard } from "@/components/production/production-section";
import { OrderCostsSection } from "@/components/finance/order-costs-section";
import { OrderLaborSection } from "@/components/workers/order-labor-section";
import { Flash } from "@/components/flash";
import { dueText } from "@/components/ds/date-stamp";
import { ProductIcon } from "@/components/ds/order-cards";
import { StatusBadge } from "@/components/orders/status-badge";
import { VoidPaymentForm } from "@/components/orders/void-payment-form";
import { BackLink } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission, isOwner } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { daysBetween, formatDateAr, formatDateTimeAr, todayDateString } from "@/lib/dates";
import { formatAmount, formatMoneyString, toCents } from "@/lib/money";
import { HideFromDepartmentsForm, ValueSplitForm } from "@/components/departments/order-department-tools";
import { listDepartmentOptions } from "@/server/services/department-service";
import { formatNumber } from "@/lib/numbers";
import { formatOrderNumber, OPERATION_LABELS, PAYMENT_METHOD_LABELS, UNIT_LABELS } from "@/lib/orders/labels";
import { cn } from "@/lib/utils";
import { getOrderCosts } from "@/server/services/cost-service";
import { getOrderLabor } from "@/server/services/labor-service";
import { getOrderProduction } from "@/server/services/production-service";
import { getOrderOperations } from "@/server/services/production-flow-service";
import { DimensionChips, ItemOperationsCard } from "@/components/production/order-operations";
import { getOrderDetails } from "@/server/services/order-service";
import { getOrderContributions } from "@/server/services/reports-service";
import { Caveat, WARNING_LABELS } from "@/components/reports/report-ui";
import { MoneyText } from "@/components/ds/money-text";

export const metadata: Metadata = { title: "تفاصيل الأوردر" };

const FLASH: Record<string, string> = {
  created: "تم حفظ الأوردر بنجاح ✓",
  updated: "تم حفظ التعديلات ✓",
  payment: "تم تسجيل الدفعة ✓",
  voided: "تم إلغاء الدفعة",
  cost: "تم حفظ التكلفة ✓",
  "cost-voided": "تم إلغاء التكلفة",
  "paid-out": "تم تسجيل الدفعة للمورد ✓",
  "payment-voided": "تم إلغاء الدفعة",
  stage: "تم تسجيل الإنتاج ✓",
  "stage-ready": "تم تسجيل الإنتاج والقطع بقت جاهزة للتسليم ✓",
  ready: "تم تسجيل القطع الجاهزة ✓",
  delivered: "تم تسجيل التسليم ✓",
  "production-voided": "تم إلغاء سجل الإنتاج",
  "delivery-voided": "تم إلغاء التسليم",
  restored: "رجع الأوردر للقوايم ✓",
  access: "تم حفظ ظهور الأوردر للعمال ✓",
  split: "تم حفظ تقسيم قيمة البند على الأقسام ✓",
  "departments-visibility": "تم حفظ ظهور الأوردر للأقسام ✓",
};

function Line({ label, children, strong, testId, tone }: { label: string; children: React.ReactNode; strong?: boolean; testId?: string; tone?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-2">
      <dt className={cn("text-sm", strong ? "font-semibold text-ink" : "text-graphite")}>{label}</dt>
      <dd data-testid={testId} className={cn("tabular font-display whitespace-nowrap", strong ? "text-xl font-semibold" : "font-medium", tone)}>
        {children}
      </dd>
    </div>
  );
}

export default async function OrderDetailsPage(props: PageProps<"/orders/[id]">) {
  const user = await requirePermission("orders:view");
  const { id } = await props.params;
  const { saved } = await props.searchParams;
  const order = /^[0-9a-f-]{36}$/i.test(id) ? await getOrderDetails(prisma, user, id) : null;
  if (!order) notFound();
  const costs = hasPermission(user, "costs:view") ? await getOrderCosts(prisma, user, order.id) : null;
  const labor = hasPermission(user, "labor:view") ? await getOrderLabor(prisma, user, order.id) : null;
  // Each block below is loaded only with its own permission; nothing hidden is fetched.
  const production = hasPermission(user, "production:view") || hasPermission(user, "deliveries:view") ? await getOrderProduction(prisma, user, order.id) : null;
  const operations = hasPermission(user, "production:view") ? await getOrderOperations(prisma, user, order.id) : null;
  const contribution = hasPermission(user, "finance:reports") ? (await getOrderContributions(prisma, user, { orderIds: [order.id] }))[0] : undefined;
  const access = hasPermission(user, "orders:manage-access") ? await getOrderAccess(prisma, user, order.id) : null;
  const assignable = access ? await listAssignableStaff(prisma, user) : [];
  // Owner: how this order meets the departments (value splits, hide from departments).
  const deptTools = isOwner(user) && order.archived === null
    ? await Promise.all([
        prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { hiddenFromDepartments: true } }),
        prisma.orderGroupValueShare.findMany({ where: { orderGroup: { orderId: order.id } }, select: { orderGroupId: true, departmentId: true, amount: true } }),
        listDepartmentOptions(prisma, user),
      ])
    : null;
  const partlyDelivered = (production?.totals.delivered ?? 0) > 0 && order.status !== "COMPLETED";

  const money = order.money;
  const outstanding = money ? toCents(money.outstanding) : 0n;
  const live = order.archived === null;
  const canPay = live && money !== null && hasPermission(user, "payments:record") && outstanding > 0n && order.status !== "CANCELLED" && order.status !== "COMPLETED";
  const canEdit = live && hasPermission(user, "orders:edit") && order.status !== "COMPLETED";
  const archiveCheck = live && hasPermission(user, "orders:archive") ? await getArchiveCheck(prisma, user, order.id) : null;
  const canVoid = hasPermission(user, "payments:void");
  const open = order.status === "NEW" || order.status === "IN_PROGRESS";
  const due = dueText(order.deliveryDate);
  const canRecordProd = live && hasPermission(user, "production:record") && order.status !== "CANCELLED";
  const canDeliver = live && hasPermission(user, "deliveries:record") && order.status !== "CANCELLED";
  const u = UNIT_LABELS[order.unit];
  const ops = [...new Set(order.groups.flatMap((g) => g.operations))];
  const hasReady = (production?.totals.readyNotDelivered ?? 0) > 0;

  const actions = (canRecordProd || canDeliver) && (
    <>
      {canRecordProd && (
        <Link
          href={`/orders/${order.id}/production/new`}
          className="flex h-13 flex-1 items-center justify-center gap-2 rounded-2xl bg-brand-solid font-display font-semibold text-white transition-transform active:scale-[0.97]"
        >
          <Factory className="size-5" aria-hidden="true" />
          تسجيل إنتاج
        </Link>
      )}
      {canDeliver && (
        <Link
          href={`/orders/${order.id}/deliveries/new`}
          className={cn(
            "flex h-13 flex-1 items-center justify-center gap-2 rounded-2xl font-display font-semibold transition-transform active:scale-[0.97]",
            hasReady ? "bg-brand-soft text-brand-ink" : "bg-surface text-ink border border-line ring-1 ring-hairline",
          )}
        >
          <Truck className="size-5" aria-hidden="true" />
          تسليم قطع
        </Link>
      )}
    </>
  );

  return (
    <div className="mx-auto max-w-5xl">
      <Flash message={typeof saved === "string" ? FLASH[saved] : undefined} />
      <BackLink href="/orders" label="كل الأوردرات" />
      {order.archived && (
        <section className="mb-4 rounded-2xl bg-danger-soft p-4 text-danger-ink" data-testid="archived-banner">
          <p className="flex items-center gap-2 font-semibold">
            <Archive className="size-5" aria-hidden="true" />
            الأوردر ده محذوف (مؤرشف)
          </p>
          <p className="mt-1 text-sm">
            حذفه {order.archived.byName}، {formatDateTimeAr(order.archived.at)} — {order.archived.reason}. مش ظاهر في القوايم ولا حسابات العميل ولا التقارير.
          </p>
          {hasPermission(user, "orders:archive") && <RestoreOrderForm orderId={order.id} />}
        </section>
      )}

      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start lg:gap-6">
        <div className="min-w-0 space-y-4">
          {/* Production control: the job on the brand stage */}
          <section className="stage animate-settle relative overflow-hidden rounded-2xl p-5 text-on-panel sm:p-6">
            <div className="relative">
              <div className="flex items-start gap-2">
                <span dir="ltr" className="tabular inline-flex h-7 items-center rounded-full bg-panel-2 px-2.5 font-display text-xs font-semibold ring-1 ring-panel-line">
                  {formatOrderNumber(order.number)}
                  {order.code && <span className="ms-1.5 opacity-80">{order.code}</span>}
                </span>
                <StatusBadge status={order.status} overdue={order.overdue} partlyDelivered={partlyDelivered} onDark />
                {canEdit && (
                  <Link
                    href={`/orders/${order.id}/edit`}
                    className="ms-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-panel-2 px-3 text-xs font-semibold whitespace-nowrap ring-1 ring-panel-line hover:bg-panel-line"
                  >
                    <Pencil className="size-3.5" aria-hidden="true" />
                    {order.multiDepartment ? "تعديل الفاتورة" : "تعديل الأوردر"}
                  </Link>
                )}
              </div>

              <div className="mt-4 flex items-center gap-3">
                <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-panel-2 ring-1 ring-panel-line">
                  <ProductIcon productType={order.productType} className="size-6" />
                </span>
                <div className="min-w-0">
                  <h1 className="font-display text-[1.55rem] leading-tight font-semibold text-balance">{order.title}</h1>
                  <p className="truncate text-sm text-on-panel-muted">
                    {hasPermission(user, "customers:view") ? (
                      <Link href={`/customers/${order.customerId}`} className="font-semibold text-white underline decoration-white/30 underline-offset-4">
                        {order.customerName}
                      </Link>
                    ) : (
                      <span className="font-semibold text-white">{order.customerName}</span>
                    )}
                    {"، "}
                    {order.productType}
                    {order.material && <> من {order.material}</>}
                  </p>
                </div>
              </div>

              <p
                className={cn(
                  "mt-4 inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold",
                  !open ? "bg-panel-2 ring-1 ring-panel-line" : due.tone === "late" ? "bg-danger-soft text-danger-ink" : due.tone === "today" || due.tone === "soon" ? "bg-warning-soft text-warning-ink" : "bg-panel-2 ring-1 ring-panel-line",
                )}
              >
                <CalendarDays className="size-3.5" aria-hidden="true" />
                التسليم {formatDateAr(order.deliveryDate)}
                {open && <span className="font-normal opacity-90">— {due.text}</span>}
              </p>

              {production && (
                <div className="mt-5">
                  <ProductionReadout production={production} />
                </div>
              )}
              {actions && <div className="mt-5 hidden gap-2.5 lg:flex">{actions}</div>}
            </div>
          </section>

          {operations && (
            <section className="space-y-3" aria-labelledby="ops-heading">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="ops-heading" className="font-display text-lg font-semibold">
                  شغل البنود
                </h2>
                <DimensionChips d={operations.dimensions} deliveredOn={operations.deliveredOn} />
              </div>
              {operations.items
                .filter((it) => it.workflow || it.matrix.length > 0 || it.materials.length > 0 || it.dependency || it.dependents.length > 0 || it.shortage > 0)
                .map((it) => (
                  <ItemOperationsCard
                    key={it.id}
                    orderId={order.id}
                    item={it}
                    can={{
                      stages: live && hasPermission(user, "production:record") && order.status !== "CANCELLED",
                      consume: live && hasPermission(user, "inventory:consume") && order.status !== "CANCELLED",
                      handover: live && hasPermission(user, "production:record") && order.status !== "CANCELLED",
                      shortage: live && hasPermission(user, "production:record") && order.status !== "CANCELLED",
                    }}
                  />
                ))}
            </section>
          )}
          {production && hasPermission(user, "production:view") && <StagesCard production={production} />}
          {production && <ProductionBreakdown production={production} canCorrect={hasPermission(user, "production:correct")} />}
        </div>

        {/* Money and paperwork */}
        <div className="mt-4 space-y-4 lg:mt-0">
          <Fold
            title="البنود"
            icon={Layers}
            hue="bg-brand-soft text-brand-ink"
            meta={`${formatNumber(order.groups.length)} بند · ${formatNumber(order.quantity)} ${u}`}
            open
          >
            <OrderItemsList order={order} unitLabel={u} />
            {order.attachments.length > 0 && (
              <div className="mt-3 space-y-1.5">
                <p className="text-sm font-semibold">مرفقات الأوردر</p>
                <ul className="flex flex-wrap gap-2">
                  {order.attachments.map((a) => (
                    <li key={a.id}>
                      <a href={a.url} target="_blank" rel="noopener" className="inline-flex h-9 items-center rounded-full bg-well px-3 text-sm font-semibold hover:underline">
                        {a.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Fold>

          {order.revisions && order.revisions.length > 0 && (
            <Fold title="تعديلات الفاتورة" icon={Pencil} hue="bg-warning-soft text-warning-ink" meta={`${formatNumber(order.revisions.length)} تعديل`}>
              <ul className="space-y-2 text-sm" data-testid="invoice-revisions">
                {order.revisions.map((r) => (
                  <li key={r.version} className="rounded-xl bg-well px-3 py-2">
                    <p className="font-semibold">
                      نسخة {r.version} — {r.byName}
                    </p>
                    <p className="text-xs text-graphite">{formatDateTimeAr(r.at)}</p>
                    <p className="tabular">
                      {formatMoneyString(r.totalBefore)} ← {formatMoneyString(r.totalAfter)} · المدفوع وقتها {formatMoneyString(r.paidAtChange)}
                    </p>
                    {r.reason && <p className="text-xs">السبب: {r.reason}</p>}
                  </li>
                ))}
              </ul>
            </Fold>
          )}

          {money && (
          <Fold
            title="الحساب"
            icon={Wallet}
            hue="bg-brand-soft text-brand-ink"
            meta={
              <>
                المتبقي <span className="tabular font-semibold text-ink">{formatMoneyString(money.outstanding)}</span>
              </>
            }
            open={canPay}
          >
            <div className="rounded-2xl bg-well px-3.5 py-1">
              <dl className="divide-y divide-hairline">
                <Line label="إجمالي الأوردر">{formatMoneyString(money.totalPrice)}</Line>
                <Line label="المدفوع" testId="paid" tone="text-green-ink">
                  {formatMoneyString(money.paid)}
                </Line>
                <Line label="المتبقي" testId="outstanding" strong>
                  {formatMoneyString(money.outstanding)}
                </Line>
              </dl>
            </div>
            {canPay ? (
              <Link
                href={`/orders/${order.id}/payments/new`}
                className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-solid font-semibold text-white transition-[background-color,transform] hover:bg-brand-hover active:scale-[0.98]"
              >
                <Banknote className="size-5" aria-hidden="true" />
                استلام دفعة
              </Link>
            ) : (
              <p className="mt-3 text-sm font-medium text-green-ink">{order.status === "CANCELLED" ? "الأوردر ملغي." : outstanding <= 0n ? "متدفع بالكامل ✓" : ""}</p>
            )}

            {hasPermission(user, "documents:customer-financial") && <OrderInvoiceActions orderId={order.id} className="mt-3" />}

            {order.payments && (
            <>
            <h3 className="mt-5 text-sm font-semibold">المدفوعات</h3>
            {order.payments.length === 0 ? (
              <p className="mt-1 text-sm text-graphite">لسه مفيش مدفوعات على الأوردر ده.</p>
            ) : (
              <ul className="mt-1 divide-y divide-hairline">
                {order.payments.map((p) => (
                  <li key={p.id} className="py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className={cn("tabular font-display text-lg font-semibold", p.voided && "text-graphite line-through")}><MoneyText>{formatMoneyString(p.amount)}</MoneyText></p>
                        <p className="text-sm text-graphite">
                          {formatDateAr(p.paidAt)}، {PAYMENT_METHOD_LABELS[p.method]}
                          {p.isAdvance && "، مقدم"}
                        </p>
                        <p className="text-xs text-graphite">سجّلها {p.recordedByName}</p>
                        {p.notes && <p className="mt-1 text-sm">{p.notes}</p>}
                      </div>
                      {p.voided && <span className="shrink-0 rounded-full bg-red-soft px-2.5 py-1 text-xs font-semibold text-red">ملغية</span>}
                    </div>
                    {p.voided ? (
                      <p className="mt-1 text-xs text-red">
                        ألغاها {p.voided.byName} — {p.voided.reason}
                      </p>
                    ) : (
                      canVoid && <VoidPaymentForm paymentId={p.id} />
                    )}
                  </li>
                ))}
              </ul>
            )}
            </>
            )}
          </Fold>
          )}

          {costs ? (
            <Fold title="تكاليف الأوردر" icon={ReceiptText} hue="bg-brand-soft text-brand-ink" meta={formatMoneyString(costs.totals.costs)} open>
              <OrderCostsSection
                orderId={order.id}
                summary={costs}
                canRecord={hasPermission(user, "costs:record")}
                canPay={hasPermission(user, "payables:pay")}
                canVoid={hasPermission(user, "finance:void")}
              />
            </Fold>
          ) : (
            hasPermission(user, "costs:record") && (
              // Staff may record costs without seeing the order's cost totals.
              <section id="costs" className="flex items-center gap-3 rounded-2xl bg-surface p-4 border border-line">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-amber-soft text-amber-ink">
                  <ReceiptText className="size-[1.1rem]" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="font-display font-semibold">تكاليف الأوردر</h2>
                  <p className="text-xs text-graphite">قماش، طباعة برّه، أي حاجة اتصرفت عليه.</p>
                </div>
                <Link href={`/orders/${order.id}/costs/new`} className={buttonVariants({ variant: "outline", className: "shrink-0" })}>
                  إضافة تكلفة
                </Link>
              </section>
            )
          )}
          {labor && (
            <Fold
              title="شغل العمال على الأوردر"
              icon={HardHat}
              hue="bg-brand-soft text-brand-ink"
              meta={<span className="tabular font-semibold text-ink">{formatMoneyString(labor.total)}</span>}
            >
              <OrderLaborSection labor={labor} />
            </Fold>
          )}

          {contribution && (
            <Fold
              id="contribution"
              title="هامش الأوردر قبل المصاريف العامة"
              icon={TrendingUp}
              hue="bg-brand-soft text-brand-ink"
              meta={<span className="tabular font-semibold text-ink">{formatMoneyString(contribution.contribution)}</span>}
            >
              <div className="rounded-2xl bg-well px-3.5 py-1">
                <dl className="divide-y divide-hairline">
                  <Line label="سعر الأوردر">{formatMoneyString(contribution.price)}</Line>
                  <Line label="خامات">{`− ${formatMoneyString(contribution.materials)}`}</Line>
                  <Line label="شغل برّه (طباعة/تطريز/ورش)">{`− ${formatMoneyString(contribution.outside)}`}</Line>
                  <Line label="تكاليف تانية (نقل…)">{`− ${formatMoneyString(contribution.otherCosts)}`}</Line>
                  <Line label="نصيبه من يوميات العمال">{`− ${formatMoneyString(contribution.labor)}`}</Line>
                  <Line label="الهامش" strong testId="contribution" tone={contribution.contribution.startsWith("-") ? "text-red" : "text-green-ink"}>
                    {formatMoneyString(contribution.contribution)}
                  </Line>
                </dl>
              </div>
              <p className="mt-2 text-sm text-graphite">{contribution.percent !== null ? `${contribution.percent}% من سعر الأوردر` : "السعر صفر — مفيش نسبة"}</p>
              <div className="mt-3 space-y-2">
                <Caveat>
                  ده الهامش قبل الإيجار والكهربا والمصاريف العامة واليوميات اللي مش متوزعة — مش الربح النهائي. التكاليف بتتحسب لما تتسجل حتى لو متدفعتش.
                </Caveat>
                {contribution.warnings.length > 0 && <Caveat tone="warn">{contribution.warnings.map((w) => WARNING_LABELS[w]).join("، ")}</Caveat>}
              </div>
            </Fold>
          )}

          <Fold title="تفاصيل الأوردر" icon={ClipboardList} meta={order.customerName}>
            <div className="rounded-2xl bg-well px-3.5 py-1">
              <dl className="divide-y divide-hairline">
                <Line label="العميل">{order.customerName}</Line>
                {order.customerPhone && (
                  <Line label="التليفون">
                    <a href={`tel:${order.customerPhone}`} dir="ltr" className="inline-flex items-center gap-1.5 text-violet">
                      <Phone className="size-4" aria-hidden="true" />
                      {order.customerPhone}
                    </a>
                  </Line>
                )}
                <Line label="المنتج">{order.productType}</Line>
                <Line label="الخامة">{order.material || "—"}</Line>
                <Line label="الكمية">{`${formatNumber(order.quantity)} ${u}`}</Line>
                {ops.length > 0 && <Line label="الشغل">{ops.map((op) => OPERATION_LABELS[op]).join(" + ")}</Line>}
                <Line label="تاريخ الاستلام">{formatDateAr(order.receivedDate)}</Line>
                <Line label="موعد التسليم">{formatDateAr(order.deliveryDate)}</Line>
              </dl>
            </div>
            {order.groups.some((g) => g.material !== order.material || g.notes) && (
              <ul className="mt-3 space-y-1 text-sm">
                {order.groups.map((g) =>
                  g.material !== order.material || g.notes ? (
                    <li key={g.position}>
                      <span className="font-semibold">{g.label}: </span>
                      {g.material !== order.material && g.material && <>الخامة {g.material}. </>}
                      {g.notes}
                    </li>
                  ) : null,
                )}
              </ul>
            )}
            {order.notes && (
              <div className="mt-3 rounded-2xl bg-amber-soft/60 p-3">
                <p className="text-xs font-semibold text-amber-ink">ملاحظات</p>
                <p className="mt-1 whitespace-pre-wrap text-[0.95rem] leading-relaxed">{order.notes}</p>
              </div>
            )}
            <p className="mt-3 text-xs text-graphite">
              سجّله {order.createdByName}، {formatDateTimeAr(order.createdAt)}
            </p>
            {/* Recorded well after it was received: both dates stay visible (the receipt date is the business date). */}
            {daysBetween(order.receivedDate, todayDateString(order.createdAt)) > 1 && (
              <p className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-well px-2.5 py-1 text-xs font-semibold text-graphite" data-testid="late-entry">
                <History className="size-3.5 text-violet" aria-hidden="true" />
                اتسجل متأخر: استلامه {formatDateAr(order.receivedDate)}
              </p>
            )}
          </Fold>

          {deptTools && (
            <Fold title="الأقسام وتقسيم القيمة" icon={Layers} id="departments" meta={deptTools[0].hiddenFromDepartments ? "مخفي عن الأقسام" : undefined}>
              <div className="space-y-3">
                <HideFromDepartmentsForm orderId={order.id} hidden={deptTools[0].hiddenFromDepartments} />
                {order.pricing === "PER_ITEM" ? (
                  <>
                    <p className="text-sm text-graphite">
                      كل بند قيمته بتتحسب لقسمه. لو بند واحد فيه شغل لأكتر من قسم وعايز تقسّم قيمته، اكتب نصيب كل قسم بالظبط (لازم المجموع يساوي قيمة البند). التحصيل الموزّع بيمشي على التقسيم ده.
                    </p>
                    {order.groups.map((g) => {
                      const shares = deptTools[1].filter((x) => x.orderGroupId === g.id).map((x) => ({ departmentId: x.departmentId, amount: formatAmount(toCents(x.amount)).replace(/,/g, "") }));
                      const stale = shares.length > 0 && g.lineTotal != null && shares.reduce((s, x) => s + toCents(x.amount), 0n) !== toCents(g.lineTotal);
                      return (
                        <details key={g.id} className="rounded-2xl border border-line p-3" open={shares.length > 0}>
                          <summary className="cursor-pointer text-sm font-semibold">
                            {g.label} — {g.department ? g.department.name : "من غير قسم"}
                            {g.lineTotal != null && <span className="tabular ms-2 text-graphite">{formatMoneyString(g.lineTotal)}</span>}
                            {shares.length > 0 && <span className="ms-2 rounded-full bg-violet-soft px-2 py-0.5 text-xs text-violet">متقسّم</span>}
                          </summary>
                          <div className="pt-2">
                            {g.lineTotal != null ? (
                              <ValueSplitForm orderId={order.id} itemId={g.id} lineTotal={g.lineTotal} departments={deptTools[2]} initial={shares} stale={stale} />
                            ) : (
                              <p className="text-sm text-graphite">البند ده مالوش سعر.</p>
                            )}
                          </div>
                        </details>
                      );
                    })}
                  </>
                ) : (
                  <p className="rounded-2xl bg-well p-3 text-sm text-graphite">أوردر قديم بسعر إجمالي واحد: قيمته وتحصيله بيفضلوا «غير موزّع» على الأقسام لحد ما يتحوّل لتسعير بالبند.</p>
                )}
              </div>
            </Fold>
          )}

          {access && live && (
            <Fold title="ظهور الأوردر للعمال" icon={Eye} hue="bg-violet-soft text-violet" meta={VISIBILITY_LABELS[access.visibility]}>
              <OrderVisibilityForm orderId={order.id} staff={assignable} initial={{ visibility: access.visibility, userIds: access.userIds }} version={access.version} />
            </Fold>
          )}

          {archiveCheck && (
            <ArchiveOrderForm
              orderId={order.id}
              orderLabel={formatOrderNumber(order.number)}
              blockers={archiveCheck.blockers.map((b) => `${ARCHIVE_BLOCKER_LABELS[b.kind]} (${formatNumber(b.count)})`)}
            />
          )}
        </div>
      </div>

      {/* Phones: the two daily actions float above the tab bar. */}
      {actions && (
        <div className="sticky bottom-[calc(6.5rem+env(safe-area-inset-bottom))] z-20 mt-5 lg:hidden">
          <div className="flex gap-2.5 rounded-2xl bg-canvas p-1.5">{actions}</div>
        </div>
      )}
    </div>
  );
}
