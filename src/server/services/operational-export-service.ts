import { Prisma } from "@/generated/prisma/client";
import { assertPermission, hasPermission, isOwner } from "@/lib/auth/permissions";
import { toCsv, type CsvCell } from "@/lib/csv";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { unitLabel } from "@/lib/inventory/config";
import { centsToDecimalString, toCents } from "@/lib/money";
import { ORDER_STATUS_LABELS, formatOrderNumber, itemLabel } from "@/lib/orders/labels";
import { SERVICE_CONFIG, isServiceType, type ServiceType } from "@/lib/orders/services";
import { paidByOrderIds } from "@/server/repositories/order-repository";
import type { Actor } from "./actor";
import { countUnitLabel, getDashboard } from "./dashboard-service";
import { listMovements, listProcurements } from "./inventory-service";
import { getMaterialConsumption } from "./material-report-service";
import { orderScope } from "./order-access";
import { isOrderFilter } from "./order-filters";
import { orderListFilter } from "./order-service";
import { resolveRange } from "@/lib/dashboard/range";

/**
 * Operational CSV exports («التقارير والتصدير»). Each reuses the service /
 * filter the matching screen uses and is limited to what the viewer may see:
 *  - rows: the viewer's order visibility (orderScope) or inventory access;
 *  - columns: money columns only with the money permission of that screen
 *    (order prices, inventory costs) — never hidden fields.
 * Quantities always carry their unit; dates are Cairo business dates
 * (YYYY-MM-DD); amounts keep their exact piasters.
 */
export const OPERATIONAL_EXPORTS = ["orders", "department-workload", "production", "deliveries", "placement-handovers", "inventory-movements", "material-consumption", "procurement"] as const;
export type OperationalExport = (typeof OPERATIONAL_EXPORTS)[number];

export const OPERATIONAL_EXPORT_LABELS: Record<OperationalExport, { label: string; permission: Parameters<typeof hasPermission>[1]; period: boolean; hint: string }> = {
  orders: { label: "الأوردرات", permission: "orders:view", period: false, hint: "نفس فلاتر صفحة الأوردرات (الحالة، القسم، نوع الشغل، الفترة)." },
  "department-workload": { label: "حجم شغل الأقسام", permission: "orders:view", period: true, hint: "الأوردرات والبنود المفتوحة والمتبقي والمنتج في الفترة لكل قسم، كل وحدة لوحدها." },
  production: { label: "الإنتاج (قطع خلصت)", permission: "production:view", period: true, hint: "بتاريخ تسجيل الإنتاج." },
  deliveries: { label: "التسليم للعملاء", permission: "deliveries:view", period: true, hint: "بتاريخ التسليم الفعلي." },
  "placement-handovers": { label: "تسليم الأماكن الداخلي", permission: "production:view", period: true, hint: "تسليم بين الأقسام لكل مكان — مش تسليم للعميل." },
  "inventory-movements": { label: "حركات المخزن", permission: "inventory:view", period: true, hint: "التكلفة بتظهر لصلاحية تكاليف المخزن بس." },
  "material-consumption": { label: "الخامات المستخدمة", permission: "costs:view", period: true, hint: "بتاريخ الاستهلاك الفعلي، من غير جمع وحدات مختلفة." },
  procurement: { label: "المشتريات وطلبات الشراء", permission: "inventory:view", period: false, hint: "آخر 200 طلب شراء — المطلوب والمستلم والمتبقي (والالتزام لصلاحية التكاليف)." },
};

const MAX_ROWS = 10_000;

function period(p: Record<string, string | undefined>): { from: string; to: string } {
  const from = p.from ?? "";
  const to = p.to ?? "";
  if (!isValidDateString(from) || !isValidDateString(to) || from > to) throw new AppError("VALIDATION_ERROR", "اختار الفترة (من / إلى)", { fieldErrors: { from: ["اختار الفترة"] } });
  return { from, to };
}

/** Visible orders as a SQL condition (owner: all; staff: their visibility). */
function scopeWhere(actor: Actor): Prisma.OrderWhereInput {
  return orderScope(actor);
}

export async function buildOperationalCsv(db: DbClient, actor: Actor, kind: string, p: Record<string, string | undefined>): Promise<{ name: string; body: string }> {
  if (!(OPERATIONAL_EXPORTS as readonly string[]).includes(kind)) throw new AppError("NOT_FOUND");
  const k = kind as OperationalExport;
  assertPermission(actor, OPERATIONAL_EXPORT_LABELS[k].permission);
  const prices = hasPermission(actor, "orders:view-prices");
  switch (k) {
    case "orders": {
      const status = isOrderFilter(p.status) ? p.status : "all";
      const work = p.work && isServiceType(p.work) ? [p.work] : undefined;
      const where = await orderListFilter(db, actor, { status, query: p.q?.slice(0, 100), department: p.department, workTypes: work, from: p.from, to: p.to });
      const rows = await db.order.findMany({
        where,
        orderBy: [{ receivedDate: "asc" }, { number: "asc" }],
        take: MAX_ROWS,
        select: { id: true, number: true, code: true, title: true, status: true, receivedDate: true, deliveryDate: true, deliveredOn: true, totalPrice: true, costStatus: true, customer: { select: { name: true } }, groups: { select: { department: { select: { name: true } } } } },
      });
      const paid = prices ? await paidByOrderIds(db, rows.map((r) => r.id)) : new Map();
      const header = ["رقم الأوردر", "الكود", "الأوردر", "العميل", "الحالة", "تاريخ الاستلام", "ميعاد التسليم", "تاريخ التسليم الكامل", "الأقسام", ...(prices ? ["إجمالي الفاتورة", "المحصّل", "المتبقي"] : [])];
      return {
        name: "orders",
        body: toCsv(header, rows.map((o) => {
          const total = toCents(o.totalPrice);
          const got = paid.get(o.id) ?? 0n;
          return [formatOrderNumber(o.number), o.code, o.title, o.customer.name, ORDER_STATUS_LABELS[o.status], dateToString(o.receivedDate), dateToString(o.deliveryDate), o.deliveredOn ? dateToString(o.deliveredOn) : "", [...new Set(o.groups.map((g) => g.department?.name ?? "غير محدد"))].join(" / "), ...(prices ? [centsToDecimalString(total), centsToDecimalString(got), centsToDecimalString(total - got)] : [])];
        })),
      };
    }
    case "department-workload": {
      const range = period(p);
      const dash = await getDashboard(db, actor, { scope: "all", range: resolveRange({ range: "custom", from: range.from, to: range.to }) });
      const rows: CsvCell[][] = [];
      for (const r of dash?.departments?.rows ?? []) {
        const units = new Set([...r.pending.map((u) => u.unit), ...r.producedInPeriod.map((u) => u.unit)]);
        if (units.size === 0) rows.push([r.name, r.openOrders, r.openItems, r.delayedOrders, "", 0, 0]);
        for (const u of units) rows.push([r.name, r.openOrders, r.openItems, r.delayedOrders, countUnitLabel(u), r.pending.find((x) => x.unit === u)?.qty ?? 0, r.producedInPeriod.find((x) => x.unit === u)?.qty ?? 0]);
      }
      return { name: `department-workload-${range.from}-${range.to}`, body: toCsv(["القسم", "أوردرات شغّالة", "بنود مفتوحة", "أوردرات متأخرة", "الوحدة", "لسه هيتنتج", "اتنتج في الفترة"], rows) };
    }
    case "production":
    case "deliveries":
    case "placement-handovers": {
      const range = period(p);
      const between = { gte: dateFromString(range.from), lte: dateFromString(range.to) };
      const orderWhere = scopeWhere(actor);
      const item = { select: { position: true, name: true, serviceType: true, saleUnit: true, pricingBasis: true, measuredQuantity: true, department: { select: { name: true } } } } as const;
      const order = { select: { number: true, title: true, unit: true, customer: { select: { name: true } } } } as const;
      const unitOf = (g: { saleUnit: string | null; pricingBasis: string; measuredQuantity: unknown }, orderUnit: string) => countUnitLabel(g.measuredQuantity !== null ? "LOT" : g.pricingBasis === "LINEAR_METER" ? "COPY" : (g.saleUnit ?? orderUnit));
      const service = (t: string | null) => (t && t in SERVICE_CONFIG ? SERVICE_CONFIG[t as ServiceType].label : "");
      if (k === "production") {
        const rows = await db.productionReady.findMany({ where: { voidedAt: null, readyDate: between, order: orderWhere }, orderBy: [{ readyDate: "asc" }, { createdAt: "asc" }], take: MAX_ROWS, select: { readyDate: true, quantity: true, orderGroupSize: { select: { label: true } }, orderGroup: item, order } });
        return { name: `production-${range.from}-${range.to}`, body: toCsv(["تاريخ الإنتاج", "رقم الأوردر", "الأوردر", "العميل", "البند", "نوع الشغل", "القسم", "المقاس", "الكمية", "الوحدة"], rows.map((r) => [dateToString(r.readyDate), formatOrderNumber(r.order.number), r.order.title, r.order.customer.name, itemLabel(r.orderGroup.position, r.orderGroup.name), service(r.orderGroup.serviceType), r.orderGroup.department?.name ?? "", r.orderGroupSize?.label ?? "", r.quantity, unitOf(r.orderGroup, r.order.unit)])) };
      }
      if (k === "deliveries") {
        const rows = await db.delivery.findMany({ where: { voidedAt: null, deliveredAt: between, order: orderWhere }, orderBy: [{ deliveredAt: "asc" }, { createdAt: "asc" }], take: MAX_ROWS, select: { deliveredAt: true, quantity: true, orderGroupSize: { select: { label: true } }, orderGroup: item, order } });
        return { name: `deliveries-${range.from}-${range.to}`, body: toCsv(["تاريخ التسليم", "رقم الأوردر", "الأوردر", "العميل", "البند", "نوع الشغل", "القسم", "المقاس", "الكمية", "الوحدة"], rows.map((r) => [dateToString(r.deliveredAt), formatOrderNumber(r.order.number), r.order.title, r.order.customer.name, itemLabel(r.orderGroup.position, r.orderGroup.name), service(r.orderGroup.serviceType), r.orderGroup.department?.name ?? "", r.orderGroupSize?.label ?? "", r.quantity, unitOf(r.orderGroup, r.order.unit)])) };
      }
      const rows = await db.placementHandover.findMany({ where: { voidedAt: null, handedAt: between, order: orderWhere }, orderBy: [{ handedAt: "asc" }, { createdAt: "asc" }], take: MAX_ROWS, select: { handedAt: true, quantity: true, placement: { select: { label: true } }, orderGroupSize: { select: { label: true } }, orderGroup: item, order } });
      return { name: `placement-handovers-${range.from}-${range.to}`, body: toCsv(["تاريخ التسليم الداخلي", "رقم الأوردر", "الأوردر", "البند", "نوع الشغل", "القسم", "المكان", "المقاس", "الكمية", "الوحدة"], rows.map((r) => [dateToString(r.handedAt), formatOrderNumber(r.order.number), r.order.title, itemLabel(r.orderGroup.position, r.orderGroup.name), service(r.orderGroup.serviceType), r.orderGroup.department?.name ?? "", r.placement.label, r.orderGroupSize?.label ?? "", r.quantity, unitOf(r.orderGroup, r.order.unit)])) };
    }
    case "inventory-movements": {
      const range = period(p);
      const costs = isOwner(actor) || hasPermission(actor, "inventory:view-costs");
      const rows: CsvCell[][] = [];
      for (let page = 1; rows.length < MAX_ROWS; page++) {
        const r = await listMovements(db, actor, { from: range.from, to: range.to, productId: p.productId, type: p.type, page });
        for (const m of r.items) rows.push([m.date, m.type, m.product.name, m.size, m.quantity, unitLabel(m.unit), m.order ? formatOrderNumber(m.order.number) : "", m.supplier?.name ?? "", m.by, m.reversed ? "اتلغت" : "", ...(costs ? [m.unitCost ?? "غير معروفة", m.totalCost ?? ""] : [])]);
        if (page >= r.pageCount) break;
      }
      return { name: `inventory-movements-${range.from}-${range.to}`, body: toCsv(["التاريخ", "النوع", "الصنف", "المقاس", "الكمية", "الوحدة", "الأوردر", "المورد", "سجلها", "حالة", ...(costs ? ["تكلفة الوحدة", "إجمالي التكلفة"] : [])], rows) };
    }
    case "material-consumption": {
      const range = period(p);
      const r = await getMaterialConsumption(db, actor, { from: range.from, to: range.to, material: p.material, supplierId: p.supplierId });
      return { name: `material-consumption-${range.from}-${range.to}`, body: toCsv(["الخامة", "النوع", "الوحدة", "المورد", "الكمية", "التكلفة", "منها تقديري (مسودة)", "من", "إلى", "عدد الأوردرات"], r.rows.map((m) => [m.materialName, m.materialVariant ?? "", unitLabel(m.unit), m.supplier?.name ?? "", m.quantity, m.total, m.draftTotal, m.firstDate, m.lastDate, m.orders.length])) };
    }
    case "procurement": {
      const rows = await listProcurements(db, actor, { open: p.open === "1" });
      const costs = rows.some((r) => "obligation" in r);
      return {
        name: "procurement",
        body: toCsv(
          ["التاريخ", "الصنف", "المقاس", "المورد", "الأوردر", "المطلوب", "المستلم", "المتبقي", "الوحدة", "الحالة", ...(costs ? ["سعر الوحدة", "الالتزام (المستلم × السعر)"] : [])],
          rows.map((r) => [dateToString(r.createdAt), r.product.name, r.size, r.supplier?.name ?? "", r.order ? formatOrderNumber(r.order.number) : "", r.ordered, r.received, r.remaining, unitLabel(r.product.unit), r.status, ...(costs ? [r.unitCost ?? "", r.obligation ?? ""] : [])]),
        ),
      };
    }
  }
}
