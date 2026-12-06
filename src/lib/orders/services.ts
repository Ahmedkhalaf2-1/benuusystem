/**
 * Multi-department invoice items («بنود الفاتورة») — ONE place that defines
 * the five operational departments, the services each offers and the
 * progressive form of each service (which fields appear, which are required,
 * whether sizes / placements / designs apply, unit and pricing basis, and the
 * production step). The order form, server validation, invoices, department
 * views and permissions all read this config. Safe for client and server.
 *
 * The VALUES of option fields (thread colours, vinyl types…) are not here:
 * they are rows of `option_values` (src/lib/options/categories.ts).
 */
import type { PrintOperation } from "@/generated/prisma/enums";
import type { OptionCategory } from "@/lib/options/categories";
import type { WorkKind } from "@/lib/orders/work-kinds";

export const DEPARTMENT_KINDS = ["EMBROIDERY", "PRINTING", "PAPER_PRINTING", "MANUFACTURING", "POINT_OF_SALE"] as const;
export type DepartmentKind = (typeof DEPARTMENT_KINDS)[number];

export const DEPARTMENT_KIND_LABELS: Record<DepartmentKind, { ar: string; en: string }> = {
  EMBROIDERY: { ar: "التطريز", en: "Embroidery" },
  PRINTING: { ar: "الطباعة", en: "Printing" },
  PAPER_PRINTING: { ar: "طباعة الورق", en: "Paper Printing" },
  MANUFACTURING: { ar: "تصنيع للغير", en: "Manufacturing" },
  POINT_OF_SALE: { ar: "نقاط البيع", en: "Point of Sale" },
};

export function isDepartmentKind(value: unknown): value is DepartmentKind {
  return typeof value === "string" && (DEPARTMENT_KINDS as readonly string[]).includes(value);
}

export const SERVICE_TYPES = ["EMBROIDERY", "DTF", "VINYL", "SILKSCREEN", "SUBLIMATION", "HEAT_PRESS", "DTF_PAPER", "VINYL_PAPER", "GARMENT", "READY_PRODUCT", "RAW_MATERIAL"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

export function isServiceType(value: unknown): value is ServiceType {
  return typeof value === "string" && (SERVICE_TYPES as readonly string[]).includes(value);
}

/** One field of a service's progressive form. */
export type SpecField =
  | { key: string; type: "option"; category: OptionCategory; label: string; required: boolean }
  | { key: string; type: "options"; category: OptionCategory; label: string; required: boolean; max?: number }
  | { key: string; type: "number"; label: string; required: boolean; min: number; max: number }
  | { key: string; type: "text"; label: string; required: boolean; max: number };

export type ServiceConfig = {
  key: ServiceType;
  department: DepartmentKind;
  label: string;
  english: string;
  fields: SpecField[];
  /** Placement system applies (garment decoration only — never paper or material sales). */
  placements: boolean;
  /** A size breakdown may be given (optional; when given it must add up to the quantity). */
  sizes: boolean;
  /** Designs / product images may be attached. */
  designs: boolean;
  /** Allowed units (SALE_UNITS codes); the first is the default. */
  units: string[];
  /** UNIT: quantity × price. LINEAR_METER: file length (m) × copies × price per meter. MEASURED: decimal quantity × price. */
  pricing: "UNIT" | "LINEAR_METER" | "MEASURED";
  /** Production step the item needs (null: goes straight to ready, like paper and sales). */
  operation: PrintOperation | null;
  /** Older work kind reused for its proven pricing rules (linear meter, measured materials). */
  workKind?: WorkKind;
  /**
   * Paper printing: the item references the inventory MATERIAL it is printed on
   * (a product of this material kind). Its billed linear meters become a
   * material requirement; a shortfall becomes a purchase from a supplier.
   */
  material?: "DTF_PAPER" | "VINYL_PAPER";
  /** Point of sale: the item references a product record. */
  productRef?: boolean;
  /** Raw material sale: the material name is typed. */
  materialName?: boolean;
};

const GARMENT_UNITS = ["PIECE", "SET", "DOZEN"];

export const SERVICE_CONFIG: Record<ServiceType, ServiceConfig> = {
  EMBROIDERY: {
    key: "EMBROIDERY",
    department: "EMBROIDERY",
    label: "تطريز",
    english: "Embroidery",
    fields: [
      // §3.3: the first question is the thread colour, then the thread type.
      { key: "threadColors", type: "options", category: "THREAD_COLOR", label: "ألوان الخيط", required: true },
      { key: "threadTypes", type: "options", category: "THREAD_TYPE", label: "نوع الخيط", required: true },
      { key: "details", type: "text", label: "مواصفات التطريز", required: false, max: 300 },
    ],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    operation: "EMBROIDERY",
  },
  DTF: {
    key: "DTF",
    department: "PRINTING",
    label: "طباعة DTF",
    english: "DTF Printing",
    fields: [{ key: "pass", type: "option", category: "DTF_PASS", label: "الباس", required: true }],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    operation: "DTF",
  },
  VINYL: {
    key: "VINYL",
    department: "PRINTING",
    label: "طباعة فينيل",
    english: "Vinyl Printing",
    fields: [
      { key: "vinylTypes", type: "options", category: "VINYL_TYPE", label: "نوع الفينيل", required: true },
      { key: "vinylColors", type: "options", category: "VINYL_COLOR", label: "ألوان الفينيل", required: true },
    ],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    operation: "VINYL",
  },
  SILKSCREEN: {
    key: "SILKSCREEN",
    department: "PRINTING",
    label: "طباعة سلك سكرين",
    english: "Silkscreen Printing",
    fields: [
      { key: "ink", type: "option", category: "SILK_INK", label: "نوع الحبر", required: true },
      { key: "colorsCount", type: "number", label: "عدد الألوان", required: true, min: 1, max: 12 },
      { key: "effects", type: "options", category: "SILK_EFFECT", label: "تأثير الطباعة", required: true },
    ],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    operation: "SCREEN_PRINT",
  },
  SUBLIMATION: {
    key: "SUBLIMATION",
    department: "PRINTING",
    label: "طباعة سبلميشن",
    english: "Sublimation Printing",
    fields: [
      { key: "options", type: "options", category: "SUBLIMATION_OPTION", label: "مواصفات السبلميشن", required: false },
      { key: "details", type: "text", label: "مواصفات إضافية", required: false, max: 300 },
    ],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    operation: "SUBLIMATION",
  },
  HEAT_PRESS: {
    key: "HEAT_PRESS",
    department: "PRINTING",
    label: "كبس للغير",
    english: "Heat Press for Others",
    fields: [{ key: "details", type: "text", label: "مواصفات الكبس", required: false, max: 300 }],
    placements: true,
    sizes: true,
    designs: true,
    units: ["PIECE"],
    pricing: "UNIT",
    // Same as the older «كبس للغير» work kind: no production step (straight to ready).
    operation: null,
  },
  DTF_PAPER: {
    key: "DTF_PAPER",
    department: "PAPER_PRINTING",
    label: "ورق DTF",
    english: "DTF Paper",
    fields: [
      { key: "pass", type: "option", category: "DTF_PASS", label: "الباس", required: true },
      { key: "details", type: "text", label: "مقاسات / ملاحظات الملف", required: false, max: 300 },
    ],
    placements: false,
    sizes: false,
    designs: true,
    units: ["LINEAR_METER"],
    pricing: "LINEAR_METER",
    operation: null,
    workKind: "DTF_PAPER",
    material: "DTF_PAPER",
  },
  VINYL_PAPER: {
    key: "VINYL_PAPER",
    department: "PAPER_PRINTING",
    label: "ورق فينيل",
    english: "Vinyl Paper",
    fields: [
      { key: "vinylTypes", type: "options", category: "VINYL_TYPE", label: "نوع الفينيل", required: true },
      { key: "vinylColors", type: "options", category: "VINYL_COLOR", label: "ألوان الفينيل", required: true },
      { key: "details", type: "text", label: "مقاسات / ملاحظات الملف", required: false, max: 300 },
    ],
    placements: false,
    sizes: false,
    designs: true,
    units: ["LINEAR_METER"],
    pricing: "LINEAR_METER",
    operation: null,
    workKind: "VINYL_PAPER",
    material: "VINYL_PAPER",
  },
  GARMENT: {
    key: "GARMENT",
    department: "MANUFACTURING",
    label: "تصنيع",
    english: "Manufacturing",
    fields: [
      { key: "productType", type: "option", category: "PRODUCT_TYPE", label: "نوع المنتج", required: true },
      { key: "fit", type: "option", category: "FIT", label: "القَصّة (Fit)", required: true },
      { key: "fabricType", type: "option", category: "FABRIC_TYPE", label: "نوع القماش", required: true },
      { key: "fabricColor", type: "option", category: "FABRIC_COLOR", label: "لون القماش", required: true },
      { key: "fabricDetails", type: "text", label: "تفاصيل القماش", required: false, max: 300 },
      { key: "details", type: "text", label: "مواصفات إضافية", required: false, max: 300 },
    ],
    placements: false,
    sizes: true,
    designs: true,
    units: GARMENT_UNITS,
    pricing: "UNIT",
    operation: "MANUFACTURING",
  },
  READY_PRODUCT: {
    key: "READY_PRODUCT",
    department: "POINT_OF_SALE",
    label: "منتج جاهز",
    english: "Ready product",
    fields: [{ key: "details", type: "text", label: "مواصفات", required: false, max: 300 }],
    placements: false,
    sizes: true,
    designs: true,
    units: ["PIECE", "SET", "DOZEN", "BOX"],
    pricing: "UNIT",
    operation: null,
    productRef: true,
  },
  RAW_MATERIAL: {
    key: "RAW_MATERIAL",
    department: "POINT_OF_SALE",
    label: "خامات / مواد طباعة",
    english: "Raw material",
    fields: [{ key: "details", type: "text", label: "مواصفات", required: false, max: 300 }],
    placements: false,
    sizes: false,
    designs: true,
    units: ["PIECE", "METER", "LINEAR_METER", "ROLL", "SHEET", "KG", "LITER", "CONE", "BOX"],
    pricing: "MEASURED",
    operation: null,
    workKind: "RAW_MATERIALS",
    productRef: true,
  },
};

export function servicesOf(kind: DepartmentKind): ServiceConfig[] {
  return SERVICE_TYPES.map((s) => SERVICE_CONFIG[s]).filter((s) => s.department === kind);
}

// ───────────────────────────── Stored specifications ─────────────────────────────

/** One chosen option, as stored: the id plus a snapshot of its code and labels. */
export type SpecOption = { id: string; code: string; label: string; labelEn: string | null };

export type SpecValue =
  | { type: "option"; value: SpecOption }
  | { type: "options"; values: SpecOption[] }
  | { type: "number"; value: number }
  | { type: "text"; value: string };

/** `order_groups.specs` (version 1). */
export type ItemSpecs = {
  v: 1;
  service: ServiceType;
  /** Field key → value; only answered fields are present. */
  fields: Record<string, SpecValue>;
  /** Point of sale: the referenced product (id + name snapshot). */
  product?: { id: string; name: string };
  /** Paper printing: the inventory material it is printed on (id + name snapshot). */
  material?: { id: string; name: string };
};

export function isItemSpecs(value: unknown): value is ItemSpecs {
  return typeof value === "object" && value !== null && (value as { v?: unknown }).v === 1 && isServiceType((value as { service?: unknown }).service);
}

/** Specification lines for pages, PDFs and department views: [label, value] in form order. */
export function specLines(specs: unknown): { label: string; value: string }[] {
  if (!isItemSpecs(specs)) return [];
  const cfg = SERVICE_CONFIG[specs.service];
  const out: { label: string; value: string }[] = [];
  if (specs.product) out.push({ label: "المنتج", value: specs.product.name });
  if (specs.material) out.push({ label: "الخامة", value: specs.material.name });
  for (const field of cfg.fields) {
    const v = specs.fields[field.key];
    if (!v) continue;
    const text =
      v.type === "option" ? v.value.label : v.type === "options" ? v.values.map((o) => o.label).join("، ") : v.type === "number" ? String(v.value) : v.value;
    if (text) out.push({ label: field.label, value: text });
  }
  return out;
}

/** One line: «طباعة DTF · الباس: 6 Pass 80%». */
export function serviceSummary(specs: unknown): string | null {
  if (!isItemSpecs(specs)) return null;
  const lines = specLines(specs);
  return [SERVICE_CONFIG[specs.service].label, ...lines.map((l) => `${l.label}: ${l.value}`)].join(" · ");
}

/**
 * Work type of an item saved by the older form (same rule as the Phase 1
 * migration backfill): its work kind / method, or its single operation.
 * Null when it can't be told reliably (then work-type-restricted accounts
 * don't see it — the safe default).
 */
export function legacyServiceType(item: { workKind: string | null; variant: string | null; operations: readonly string[] }): ServiceType | null {
  switch (item.workKind) {
    case "DTF_PAPER":
      return "DTF_PAPER";
    case "VINYL_PAPER":
      return "VINYL_PAPER";
    case "RAW_MATERIALS":
      return "RAW_MATERIAL";
    case "EMBROIDERY_FOR_OTHERS":
      return "EMBROIDERY";
    case "HEAT_PRESS_FOR_OTHERS":
      return "HEAT_PRESS";
    case "PRINT_FOR_OTHERS":
      return item.variant === "DTF" ? "DTF" : item.variant === "VINYL" ? "VINYL" : item.variant === "SILK_SCREEN" ? "SILKSCREEN" : item.variant === "SUBLIMATION" ? "SUBLIMATION" : null;
    case null:
    case undefined:
      if (item.operations.length !== 1) return null;
      return ({ DTF: "DTF", EMBROIDERY: "EMBROIDERY", VINYL: "VINYL", SUBLIMATION: "SUBLIMATION", SCREEN_PRINT: "SILKSCREEN", MANUFACTURING: "GARMENT" } as Record<string, ServiceType>)[item.operations[0]!] ?? null;
    default:
      return null;
  }
}
