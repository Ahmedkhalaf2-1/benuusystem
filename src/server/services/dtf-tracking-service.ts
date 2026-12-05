import type { Prisma } from "@/generated/prisma/client";
import { assertPermission, hasPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateFromString, dateToString, isValidDateString } from "@/lib/dates";
import { decimalToMilli, milliToString } from "@/lib/inventory/config";
import { centsToDecimalString, toCents } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { isItemSpecs } from "@/lib/orders/services";
import { formatMeters, itemLineCents, variantLabel } from "@/lib/orders/work-kinds";
import { paidByOrderIds } from "@/server/repositories/order-repository";
import type { Actor } from "./actor";
import { cost4FromDecimal, lineCostCents } from "./inventory-service";
import { orderScope } from "./order-access";

/**
 * «متابعة أوردرات DTF» — read-only, built from records that already exist
 * (nothing is copied or posted to fill it):
 *
 *  - PAPER: DTF paper items sold to customers (new and older items). Sales =
 *    the item's own line total (never the whole invoice).
 *  - GARMENT: DTF material CONSUMED to print garments. Internal use: it has a
 *    material cost but NO paper sales revenue (none is invented).
 *  - POS: DTF material sold as a raw material (point of sale).
 *
 * Money columns appear only with the matching permission: selling prices with
 * "orders:view-prices"; material cost, purchases and supplier obligations with
 * "inventory:view-costs"; customer payments with "payments:view". Customer
 * payments are recorded per ORDER, not per item — they are shown as order-level
 * figures and labelled so (item-level allocation is a Phase 3 rule).
 */

export const DTF_KINDS = ["PAPER", "GARMENT", "POS"] as const;
export type DtfKind = (typeof DTF_KINDS)[number];
export const DTF_KIND_LABELS: Record<DtfKind, string> = { PAPER: "بيع ورق DTF", GARMENT: "استهلاك لطباعة قطع", POS: "بيع خامة DTF" };

export type DtfRow = {
  key: string;
  kind: DtfKind;
  date: string;
  orderId: string;
  orderNumber: number;
  orderCode: string | null;
  customer: string;
  workName: string;
  /** "طول × عرض" as saved (older items may have a width); meters for new items. */
  fileDimensions: string | null;
  repetitions: number | null;
  pass: string | null;
  /** Billed linear meters (PAPER) or meters of material (GARMENT / POS). */
  linearMeters: string;
  consumed: string;
  purchased: string;
  suppliers: string[];
  pricePerMeter?: string | null;
  salesAmount?: string | null;
  materialCostPerMeter?: string | null;
  materialCost?: string | null;
  supplierObligation?: string | null;
  /** Phase 3: paid to the supplier against these purchases (net of credits) and still owed. */
  supplierPaid?: string | null;
  supplierRemaining?: string | null;
  /** Order-level (the whole invoice), labelled as such. */
  orderPaid?: string | null;
  orderOutstanding?: string | null;
  multiItemOrder: boolean;
};

export type DtfFilters = { customer?: string; supplierId?: string; order?: string; from?: string; to?: string; kind?: string; pass?: string };

export async function getDtfTracking(db: DbClient, actor: Actor, filters: DtfFilters = {}) {
  assertPermission(actor, "dtf:track");
  const prices = hasPermission(actor, "orders:view-prices");
  const costs = hasPermission(actor, "inventory:view-costs");
  const payments = hasPermission(actor, "payments:view") && prices;

  const dateWhere = {
    ...(filters.from && isValidDateString(filters.from) ? { gte: dateFromString(filters.from) } : {}),
    ...(filters.to && isValidDateString(filters.to) ? { lte: dateFromString(filters.to) } : {}),
  };
  const orderWhere: Prisma.OrderWhereInput = {
    AND: [
      orderScope(actor),
      { status: { not: "CANCELLED" } },
      Object.keys(dateWhere).length ? { receivedDate: dateWhere } : {},
      filters.customer ? { customer: { name: { contains: filters.customer.trim().slice(0, 80), mode: "insensitive" } } } : {},
      (() => {
        const q = normalizeDigits(filters.order ?? "").trim();
        if (!q) return {};
        const m = /^#?0*(\d{1,9})$/.exec(q);
        return { OR: [...(m ? [{ number: Number(m[1]) }] : []), { code: { contains: q.toUpperCase() } }] };
      })(),
    ],
  };

  const dtfProducts = await db.productPreset.findMany({ where: { materialKind: "DTF_PAPER" }, select: { id: true } });
  const dtfIds = dtfProducts.map((p) => p.id);
  const groups = await db.orderGroup.findMany({
    where: {
      order: orderWhere,
      OR: [
        { serviceType: "DTF_PAPER" },
        { workKind: "DTF_PAPER" },
        // Garment printing / POS items that used or sold DTF material.
        ...(dtfIds.length ? [{ stockMoves: { some: { productId: { in: dtfIds }, type: { in: ["CONSUMPTION", "POS_SALE"] } } } }] : []),
      ],
    },
    select: {
      id: true,
      name: true,
      position: true,
      quantity: true,
      serviceType: true,
      workKind: true,
      variant: true,
      variantText: true,
      specs: true,
      unitPrice: true,
      pricingBasis: true,
      billableLengthMm: true,
      fileLengthMm: true,
      fileWidthMm: true,
      measuredQuantity: true,
      order: { select: { id: true, number: true, code: true, receivedDate: true, totalPrice: true, customer: { select: { name: true } }, _count: { select: { groups: true } } } },
      stockMoves: { where: dtfIds.length ? { productId: { in: dtfIds } } : { id: { in: [] } }, select: { id: true, type: true, quantity: true, totalCost: true, supplierId: true, procurementId: true } },
      procurements: { select: { id: true, unitCost: true, supplier: { select: { id: true, name: true } }, receipts: { where: { type: { in: ["PURCHASE_RECEIPT", "RETURN", "REVERSAL"] } }, select: { quantity: true } }, payments: { where: { voidedAt: null }, select: { amount: true } }, creditSources: { where: { voidedAt: null }, select: { amount: true } } } },
      // Phase 3: the material cost actually POSTED to the order (net of reversals / returns).
      costs: { where: { sourceType: "INVENTORY_MOVEMENT", voidedAt: null }, select: { amount: true, sourceId: true } },
    },
    orderBy: [{ order: { receivedDate: "desc" } }, { order: { number: "desc" } }, { position: "asc" }],
    take: 500,
  });

  const paid = payments ? await paidByOrderIds(db, [...new Set(groups.map((g) => g.order.id))]) : new Map();
  const rows: DtfRow[] = [];
  for (const g of groups) {
    const specs = isItemSpecs(g.specs) ? g.specs : null;
    const paper = g.serviceType === "DTF_PAPER" || g.workKind === "DTF_PAPER";
    const posSale = g.stockMoves.some((m) => m.type === "POS_SALE");
    const kind: DtfKind = paper ? "PAPER" : posSale ? "POS" : "GARMENT";
    if (filters.kind && filters.kind !== kind) continue;
    const consumedMilli = -g.stockMoves.filter((m) => m.type === "CONSUMPTION" || m.type === "POS_SALE").reduce((s, m) => s + decimalToMilli(m.quantity), 0n);
    const dtfMoveIds = new Set(g.stockMoves.map((m) => m.id));
    const costCents = g.costs.filter((c) => dtfMoveIds.has(c.sourceId!)).reduce((s, c) => s + toCents(c.amount), 0n);
    const supplierPaid = g.procurements.reduce((s, p) => s + p.payments.reduce((x, y) => x + toCents(y.amount), 0n) - p.creditSources.reduce((x, y) => x + toCents(y.amount), 0n), 0n);
    const purchasedMilli = g.procurements.reduce((s, p) => s + p.receipts.reduce((x, r) => x + decimalToMilli(r.quantity), 0n), 0n);
    const obligation = g.procurements.reduce((s, p) => s + lineCostCents(p.receipts.reduce((x, r) => x + decimalToMilli(r.quantity), 0n), cost4FromDecimal(p.unitCost)!), 0n);
    const suppliers = [...new Set(g.procurements.map((p) => p.supplier?.name).filter((x): x is string => Boolean(x)))];
    if (filters.supplierId && !g.procurements.some((p) => p.supplier?.id === filters.supplierId)) continue;
    const pass = specs?.fields.pass && specs.fields.pass.type === "option" ? specs.fields.pass.value.label : g.workKind === "DTF_PAPER" ? variantLabel("DTF_PAPER", g.variant, g.variantText) : null;
    if (filters.pass && pass !== filters.pass) continue;
    const meters = paper ? BigInt(g.billableLengthMm ?? 0) : consumedMilli;
    const unitPrice = g.unitPrice === null ? null : toCents(g.unitPrice);
    const line = paper || kind === "POS" ? itemLineCents({ quantity: g.quantity, unitPriceCents: unitPrice, pricingBasis: g.pricingBasis, billableLengthMm: g.billableLengthMm, measuredQuantity: g.measuredQuantity }) : null;
    const orderPaid = paid.get(g.order.id) ?? 0n;
    const total = toCents(g.order.totalPrice);
    rows.push({
      key: g.id,
      kind,
      date: dateToString(g.order.receivedDate),
      orderId: g.order.id,
      orderNumber: g.order.number,
      orderCode: g.order.code,
      customer: g.order.customer.name,
      workName: g.name ?? `البند ${g.position}`,
      fileDimensions: paper && g.fileLengthMm ? (g.fileWidthMm ? `${formatMeters(g.fileWidthMm)} × ${formatMeters(g.fileLengthMm)} م` : `${formatMeters(g.fileLengthMm)} م`) : null,
      repetitions: paper ? g.quantity : null,
      pass,
      linearMeters: milliToString(meters),
      consumed: milliToString(consumedMilli),
      purchased: milliToString(purchasedMilli),
      suppliers,
      multiItemOrder: g.order._count.groups > 1,
      ...(prices
        ? {
            pricePerMeter: paper && unitPrice !== null ? centsToDecimalString(unitPrice) : null,
            // GARMENT rows: internal consumption — no paper revenue is invented.
            salesAmount: line === null ? null : centsToDecimalString(line),
          }
        : {}),
      ...(costs
        ? {
            materialCost: consumedMilli > 0n ? centsToDecimalString(costCents) : null,
            materialCostPerMeter: consumedMilli > 0n ? centsToDecimalString((costCents * 1000n + consumedMilli / 2n) / consumedMilli) : null,
            supplierObligation: purchasedMilli > 0n ? centsToDecimalString(obligation) : null,
            supplierPaid: purchasedMilli > 0n ? centsToDecimalString(supplierPaid) : null,
            supplierRemaining: purchasedMilli > 0n ? centsToDecimalString(obligation - supplierPaid > 0n ? obligation - supplierPaid : 0n) : null,
          }
        : {}),
      ...(payments ? { orderPaid: centsToDecimalString(orderPaid), orderOutstanding: centsToDecimalString(total - orderPaid > 0n ? total - orderPaid : 0n) } : {}),
    });
  }

  const sum = (pick: (r: DtfRow) => string | null | undefined) => rows.reduce((s, r) => s + (pick(r) ? decimalToMilli(pick(r)!) : 0n), 0n);
  const sumCents = (pick: (r: DtfRow) => string | null | undefined) => rows.reduce((s, r) => s + (pick(r) ? toCents(pick(r)!) : 0n), 0n);
  return {
    rows,
    access: { prices, costs, payments },
    totals: {
      soldMeters: milliToString(rows.filter((r) => r.kind === "PAPER").reduce((s, r) => s + decimalToMilli(r.linearMeters), 0n)),
      consumed: milliToString(sum((r) => r.consumed)),
      purchased: milliToString(sum((r) => r.purchased)),
      ...(prices ? { sales: centsToDecimalString(sumCents((r) => r.salesAmount)) } : {}),
      ...(costs ? { materialCost: centsToDecimalString(sumCents((r) => r.materialCost)), supplierObligation: centsToDecimalString(sumCents((r) => r.supplierObligation)), supplierPaid: centsToDecimalString(sumCents((r) => r.supplierPaid)), supplierRemaining: centsToDecimalString(sumCents((r) => r.supplierRemaining)) } : {}),
    },
  };
}

/** CSV (UTF-8 with BOM, for Excel) of exactly the columns the viewer may see. */
export function dtfCsv(data: Awaited<ReturnType<typeof getDtfTracking>>): string {
  const { prices, costs, payments } = data.access;
  const cols: [string, (r: DtfRow) => string | number | null | undefined][] = [
    ["التاريخ", (r) => r.date],
    ["رقم الأوردر", (r) => r.orderNumber],
    ["الكود", (r) => r.orderCode],
    ["العميل", (r) => r.customer],
    ["اسم الشغل", (r) => r.workName],
    ["النوع", (r) => DTF_KIND_LABELS[r.kind]],
    ["أبعاد الملف", (r) => r.fileDimensions],
    ["التكرار", (r) => r.repetitions],
    ["الباس", (r) => r.pass],
    ["متر طولي", (r) => r.linearMeters],
    ["المستهلك", (r) => r.consumed],
    ["المشترى", (r) => r.purchased],
    ["المورد", (r) => r.suppliers.join(" / ")],
    ...(prices ? ([["سعر المتر", (r) => r.pricePerMeter], ["قيمة البيع", (r) => r.salesAmount]] as [string, (r: DtfRow) => string | null | undefined][]) : []),
    ...(costs ? ([["تكلفة المتر", (r) => r.materialCostPerMeter], ["تكلفة الخامة", (r) => r.materialCost], ["التزام المورد", (r) => r.supplierObligation], ["اتدفع للمورد", (r) => r.supplierPaid], ["الباقي للمورد", (r) => r.supplierRemaining]] as [string, (r: DtfRow) => string | null | undefined][]) : []),
    ...(payments ? ([["المدفوع (الأوردر كله)", (r) => r.orderPaid], ["الباقي (الأوردر كله)", (r) => r.orderOutstanding]] as [string, (r: DtfRow) => string | null | undefined][]) : []),
  ];
  const esc = (v: string | number | null | undefined) => {
    const t = v === null || v === undefined ? "" : String(v);
    // Neutralize spreadsheet formulas.
    const safe = /^[=+\-@]/.test(t) && !/^-?\d/.test(t) ? `'${t}` : t;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return "﻿" + [cols.map((c) => esc(c[0])).join(","), ...data.rows.map((r) => cols.map((c) => esc(c[1](r))).join(","))].join("\r\n");
}
