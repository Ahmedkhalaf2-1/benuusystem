import type { OrderStatus, PaymentMethod } from "@/generated/prisma/enums";
import { todayDateString } from "@/lib/dates";
import { parseQuantity, usageTotalCents } from "@/lib/finance/usage";
import { parseMoney, toCents, formatAmount, type Cents } from "@/lib/money";
import { parseWholeNumber } from "@/lib/numbers";
import { isFractionalUnit, linearLineCents, metersToMm, formatMeters } from "@/lib/orders/work-kinds";
import { SERVICE_CONFIG, type DepartmentKind, type ServiceType } from "@/lib/orders/services";
import type { CreateOrderPayload, UpdateOrderPayload } from "@/lib/validations/order";
import type { OrderDetails } from "@/server/services/order-service";
import type { CustomerChoice } from "../customer-picker";
import type { SizeDraft } from "../order-draft";
import type { SupplierChoice } from "@/components/finance/supplier-picker";

/**
 * Form state of the multi-department order form («فاتورة متعددة الأقسام»):
 * strings exactly as typed. The browser only PREVIEWS totals; the server
 * recomputes every line and the invoice total with exact decimals.
 */

export type ItemDraft = {
  key: string;
  /** Existing item id (edit) — keeps production / cost / delivery records attached. */
  id?: string;
  departmentKind: DepartmentKind | "";
  serviceType: ServiceType | "";
  /** Field key → option id / ids / typed text or number. */
  spec: Record<string, string | string[]>;
  name: string;
  quantity: string;
  unit: string;
  sizesOn: boolean;
  sizes: SizeDraft[];
  placements: { optionId: string; quantity: string }[];
  designIds: string[];
  productPresetId: string;
  unitPrice: string;
  /** Paper printing: file length in meters (copies = quantity). */
  fileLengthM: string;
  /** Paper printing: inventory material + (for a shortfall) supplier and price per meter. */
  paper: { productId: string; supplier: SupplierChoice | null; unitCost: string };
  /**
   * Decoration items: the manufacturing item whose garments it works on — that
   * item's `ref` (saved id or unsaved key), never a position. "" = customer-supplied.
   */
  appliesTo: string;
  /** The linked manufacturing item was removed: the user must choose again (never relinked silently). */
  appliesToMissing?: boolean;
  notes: string;
};

export type InvoiceDraft = {
  customer: CustomerChoice | null;
  title: string;
  code: string;
  receivedDate: string;
  deliveryDate: string;
  notes: string;
  attachmentIds: string[];
  items: ItemDraft[];
  advance: string;
  advanceMethod: PaymentMethod;
  advancePaidAt: string;
  status: OrderStatus;
  editReason: string;
};

export function newItemDraft(partial: Partial<ItemDraft> = {}): ItemDraft {
  return {
    key: `i-${Math.random().toString(36).slice(2, 10)}`,
    departmentKind: "",
    serviceType: "",
    spec: {},
    name: "",
    quantity: "",
    unit: "",
    sizesOn: false,
    sizes: [],
    placements: [],
    designIds: [],
    productPresetId: "",
    unitPrice: "",
    fileLengthM: "",
    paper: { productId: "", supplier: null, unitCost: "" },
    appliesTo: "",
    notes: "",
    ...partial,
  };
}

/** The stable reference other items use for this item: its database id once saved, its client key before. */
export function itemRef(item: ItemDraft): string {
  return item.id ?? item.key;
}

/**
 * Removes an item; decoration items linked to it keep pointing at the removed
 * reference and are flagged, so the user must choose again (no silent relink).
 */
export function removeItem(items: ItemDraft[], index: number): ItemDraft[] {
  const gone = items[index];
  if (!gone) return items;
  const ref = itemRef(gone);
  return items.filter((_, i) => i !== index).map((it) => (it.appliesTo && it.appliesTo === ref ? { ...it, appliesToMissing: true } : it));
}

export function emptyInvoiceDraft(customer: CustomerChoice | null = null): InvoiceDraft {
  const today = todayDateString();
  return { customer, title: "", code: "", receivedDate: today, deliveryDate: "", notes: "", attachmentIds: [], items: [], advance: "", advanceMethod: "CASH", advancePaidAt: today, status: "NEW", editReason: "" };
}

/** Preview of an item's line total (null while incomplete). Same rules as the server. */
export function itemLinePreview(item: ItemDraft): Cents | null {
  if (!item.serviceType) return null;
  const cfg = SERVICE_CONFIG[item.serviceType];
  const price = parseMoney(item.unitPrice.trim());
  if (price === null) return null;
  if (cfg.pricing === "LINEAR_METER") {
    const mm = metersToMm(item.fileLengthM);
    const copies = parseWholeNumber(item.quantity);
    return mm && copies ? linearLineCents(mm * copies, price) : null;
  }
  if (cfg.pricing === "MEASURED" && isFractionalUnit(item.unit || cfg.units[0])) {
    const milli = parseQuantity(item.quantity);
    return milli && milli > 0n ? usageTotalCents(milli, price) : null;
  }
  const qty = parseWholeNumber(item.quantity);
  return qty ? BigInt(qty) * price : null;
}

export function invoicePreviewTotal(items: ItemDraft[]): Cents | null {
  let total = 0n;
  for (const item of items) {
    const line = itemLinePreview(item);
    if (line === null) return null;
    total += line;
  }
  return total;
}

/** Order «نوع المنتج» (a required order field): what the invoice is made of. */
function productTypeOf(items: ItemDraft[]): string {
  const labels = [...new Set(items.map((i) => (i.serviceType ? SERVICE_CONFIG[i.serviceType].label : "")).filter(Boolean))];
  const text = labels.join(" + ") || "أوردر";
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

export function groupPayload(item: ItemDraft) {
  const cfg = item.serviceType ? SERVICE_CONFIG[item.serviceType] : null;
  const supplier = item.paper.supplier;
  return {
    id: item.id,
    serviceType: item.serviceType || undefined,
    spec: Object.fromEntries(Object.entries(item.spec).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v.trim() !== ""))),
    name: item.name.trim() || undefined,
    quantity: item.quantity,
    saleUnit: item.unit || undefined,
    sizes: cfg?.sizes && item.sizesOn ? item.sizes.filter((s) => s.quantity.trim() !== "").map((s) => ({ label: s.label, quantity: s.quantity })) : [],
    placements: cfg?.placements ? item.placements.map((p) => ({ optionId: p.optionId, quantity: p.quantity || undefined })) : [],
    designAssetIds: cfg?.designs ? item.designIds : [],
    productPresetId: cfg?.productRef ? item.productPresetId || undefined : undefined,
    unitPrice: item.unitPrice,
    fileLengthM: cfg?.pricing === "LINEAR_METER" ? item.fileLengthM : undefined,
    paperMaterial: cfg?.material
      ? {
          productId: item.paper.productId,
          ...(supplier ? { supplier: supplier.mode === "existing" ? { mode: "existing" as const, id: supplier.id } : { mode: "new" as const, name: supplier.name, phone: supplier.phone } } : {}),
          unitCost: item.paper.unitCost || undefined,
        }
      : undefined,
    clientKey: item.id ? undefined : item.key,
    // A removed target is sent as-is so the server refuses it too.
    appliesTo: cfg?.placements && item.appliesTo ? item.appliesTo : undefined,
    notes: item.notes.trim() || undefined,
  };
}

function corePayload(d: InvoiceDraft) {
  return {
    customer: d.customer?.mode === "existing" ? { mode: "existing" as const, id: d.customer.id } : d.customer?.mode === "new" ? { mode: "new" as const, name: d.customer.name, phone: d.customer.phone } : (undefined as never),
    title: d.title,
    code: d.code || undefined,
    productType: productTypeOf(d.items),
    material: "",
    pricing: "items" as const,
    unit: "PIECE",
    sizesEnabled: false,
    groups: d.items.map(groupPayload),
    receivedDate: d.receivedDate,
    deliveryDate: d.deliveryDate,
    notes: d.notes || undefined,
    attachmentIds: d.attachmentIds,
  };
}

export function toCreatePayload(d: InvoiceDraft, idempotencyKey: string, advanceAccountId: string): CreateOrderPayload {
  return { ...corePayload(d), idempotencyKey, advance: d.advance, advanceMethod: d.advanceMethod, advancePaidAt: d.advancePaidAt, advanceAccountId: advanceAccountId || undefined } as CreateOrderPayload;
}

export function toUpdatePayload(d: InvoiceDraft, orderId: string, version: string, confirmPriceChange: boolean): UpdateOrderPayload {
  return { ...corePayload(d), orderId, status: d.status as "NEW", expectedUpdatedAt: version, confirmPriceChange, editReason: d.editReason || undefined } as UpdateOrderPayload;
}

/** Edit form state from a multi-department order. */
export function invoiceDraftFromDetails(o: OrderDetails): InvoiceDraft {
  return {
    customer: { mode: "existing", id: o.customerId, name: o.customerName, phone: o.customerPhone },
    title: o.title,
    code: o.code ?? "",
    receivedDate: o.receivedDate,
    deliveryDate: o.deliveryDate,
    notes: o.notes ?? "",
    attachmentIds: o.attachments.map((a) => a.id),
    advance: "",
    advanceMethod: "CASH",
    advancePaidAt: todayDateString(),
    status: o.status,
    editReason: "",
    items: o.groups
      .filter((g) => g.service)
      .map((g) => {
        const s = g.service!;
        const cfg = SERVICE_CONFIG[s.type as ServiceType];
        const spec: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(s.specs.fields)) spec[k] = v.type === "option" ? v.value.id : v.type === "options" ? v.values.map((x) => x.id) : String(v.value);
        return newItemDraft({
          id: g.id,
          departmentKind: cfg.department,
          serviceType: cfg.key,
          spec,
          name: g.name ?? "",
          quantity: g.work.pricingBasis === "MEASURED" && g.work.measuredQuantity ? g.work.measuredQuantity : String(g.quantity),
          unit: s.unit ?? cfg.units[0]!,
          sizesOn: g.sizes.length > 0,
          sizes: g.sizes.map((x) => ({ label: x.label, quantity: String(x.quantity) })),
          placements: s.placements.map((p) => ({ optionId: p.optionId, quantity: p.quantity ? String(p.quantity) : "" })),
          designIds: s.designs.map((x) => x.id),
          productPresetId: s.specs.product?.id ?? "",
          paper: { productId: s.specs.material?.id ?? "", supplier: null, unitCost: "" },
          appliesTo: s.appliesTo ?? "",
          unitPrice: g.unitPrice ? formatAmount(toCents(g.unitPrice)).replace(/,/g, "") : "",
          fileLengthM: g.work.fileLengthMm ? formatMeters(g.work.fileLengthMm) : "",
          notes: g.notes ?? "",
        });
      }),
  };
}
