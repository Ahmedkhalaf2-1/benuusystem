import { normalizeDigits } from "@/lib/numbers";

/**
 * Configurable option categories of the dynamic item forms. The CATEGORIES
 * are code (they drive form logic); their VALUES live in the `option_values`
 * table, so the owner (or an authorized employee, via «+») can add new
 * thread colours, vinyl types, fabrics… without a code change. Safe for
 * client and server.
 */
export const OPTION_CATEGORIES = [
  "THREAD_TYPE",
  "THREAD_COLOR",
  "VINYL_TYPE",
  "VINYL_COLOR",
  "DTF_PASS",
  "SILK_INK",
  "SILK_EFFECT",
  "SUBLIMATION_OPTION",
  "PRODUCT_TYPE",
  "FIT",
  "FABRIC_TYPE",
  "FABRIC_COLOR",
  "PLACEMENT",
  "SIZE",
] as const;

export type OptionCategory = (typeof OPTION_CATEGORIES)[number];

export type OptionCategoryConfig = {
  key: OptionCategory;
  label: string;
  english: string;
  /** Options of this category may be limited to one option of the parent category. */
  parentCategory?: OptionCategory;
  /** «+» from the order form is allowed for this category (settings can always add). */
  inlineAdd: boolean;
};

export const OPTION_CATEGORY_CONFIG: Record<OptionCategory, OptionCategoryConfig> = {
  THREAD_TYPE: { key: "THREAD_TYPE", label: "نوع الخيط", english: "Thread type", inlineAdd: true },
  THREAD_COLOR: { key: "THREAD_COLOR", label: "لون الخيط", english: "Thread color", parentCategory: "THREAD_TYPE", inlineAdd: true },
  VINYL_TYPE: { key: "VINYL_TYPE", label: "نوع الفينيل", english: "Vinyl type", inlineAdd: true },
  VINYL_COLOR: { key: "VINYL_COLOR", label: "لون الفينيل", english: "Vinyl color", parentCategory: "VINYL_TYPE", inlineAdd: true },
  DTF_PASS: { key: "DTF_PASS", label: "الباس (DTF)", english: "DTF pass", inlineAdd: true },
  SILK_INK: { key: "SILK_INK", label: "نوع حبر السلك سكرين", english: "Silkscreen ink", inlineAdd: true },
  SILK_EFFECT: { key: "SILK_EFFECT", label: "تأثير الطباعة", english: "Print effect", inlineAdd: true },
  SUBLIMATION_OPTION: { key: "SUBLIMATION_OPTION", label: "مواصفات السبلميشن", english: "Sublimation option", inlineAdd: true },
  PRODUCT_TYPE: { key: "PRODUCT_TYPE", label: "نوع المنتج", english: "Product type", inlineAdd: true },
  FIT: { key: "FIT", label: "القَصّة (Fit)", english: "Fit", inlineAdd: true },
  FABRIC_TYPE: { key: "FABRIC_TYPE", label: "نوع القماش", english: "Fabric type", inlineAdd: true },
  FABRIC_COLOR: { key: "FABRIC_COLOR", label: "لون القماش", english: "Fabric color", inlineAdd: true },
  PLACEMENT: { key: "PLACEMENT", label: "مكان الشغل", english: "Placement", inlineAdd: true },
  SIZE: { key: "SIZE", label: "المقاس", english: "Size", inlineAdd: true },
};

export function isOptionCategory(value: unknown): value is OptionCategory {
  return typeof value === "string" && (OPTION_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Normalizes a label for DUPLICATE detection only (never for display):
 * Unicode NFKC, Arabic/Persian digits → 0-9, tatweel and diacritics removed,
 * أ/إ/آ → ا, ى → ي, ة → ه, Latin lower-cased, punctuation spacing unified,
 * whitespace collapsed. «خيط  بوليستر» and «خيط بوليستر» are the same option;
 * so are «Puff» and «PUFF».
 */
export function normalizeOptionLabel(input: string): string {
  return normalizeDigits(input.normalize("NFKC"))
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase()
    .replace(/[\s\-_/]+/g, " ")
    .trim()
    .slice(0, 80);
}

/** A stored option as the forms receive it. */
export type OptionView = {
  id: string;
  category: OptionCategory;
  code: string;
  labelAr: string;
  labelEn: string | null;
  parentId: string | null;
  isActive: boolean;
  sortOrder: number;
};

/** Seeded options (the migration inserts exactly these; codes are stable). */
export const SEED_OPTIONS: { category: OptionCategory; code: string; labelAr: string; labelEn: string }[] = [
  { category: "THREAD_TYPE", code: "POLYESTER", labelAr: "خيط بوليستر", labelEn: "Polyester" },
  { category: "THREAD_TYPE", code: "COTTON", labelAr: "خيط قطن", labelEn: "Cotton" },
  { category: "THREAD_TYPE", code: "METALLIC", labelAr: "خيط ميتاليك", labelEn: "Metallic" },
  { category: "THREAD_COLOR", code: "WHITE", labelAr: "أبيض", labelEn: "White" },
  { category: "THREAD_COLOR", code: "BLACK", labelAr: "أسود", labelEn: "Black" },
  { category: "THREAD_COLOR", code: "RED", labelAr: "أحمر", labelEn: "Red" },
  { category: "THREAD_COLOR", code: "NAVY", labelAr: "كحلي", labelEn: "Navy" },
  { category: "THREAD_COLOR", code: "GOLD", labelAr: "دهبي", labelEn: "Gold" },
  { category: "THREAD_COLOR", code: "SILVER", labelAr: "فضي", labelEn: "Silver" },
  { category: "VINYL_TYPE", code: "PUFF", labelAr: "بف", labelEn: "Puff" },
  { category: "VINYL_TYPE", code: "RUBBER", labelAr: "رابر", labelEn: "Rubber" },
  { category: "VINYL_TYPE", code: "GLOW", labelAr: "فسفوري (Glow)", labelEn: "Glow" },
  { category: "VINYL_TYPE", code: "REFLECTIVE", labelAr: "عاكس", labelEn: "Reflective" },
  { category: "VINYL_TYPE", code: "PU", labelAr: "PU", labelEn: "PU" },
  { category: "VINYL_TYPE", code: "PVC", labelAr: "PVC", labelEn: "PVC" },
  { category: "VINYL_COLOR", code: "WHITE", labelAr: "أبيض", labelEn: "White" },
  { category: "VINYL_COLOR", code: "BLACK", labelAr: "أسود", labelEn: "Black" },
  { category: "VINYL_COLOR", code: "RED", labelAr: "أحمر", labelEn: "Red" },
  { category: "VINYL_COLOR", code: "GOLD", labelAr: "دهبي", labelEn: "Gold" },
  { category: "VINYL_COLOR", code: "SILVER", labelAr: "فضي", labelEn: "Silver" },
  { category: "DTF_PASS", code: "PASS_4", labelAr: "4 Pass", labelEn: "4 Pass" },
  { category: "DTF_PASS", code: "PASS_6_80", labelAr: "6 Pass 80%", labelEn: "6 Pass 80%" },
  { category: "DTF_PASS", code: "PASS_6_100", labelAr: "6 Pass 100%", labelEn: "6 Pass 100%" },
  { category: "SILK_INK", code: "WATER_BASE", labelAr: "ووتر بيز", labelEn: "Water Base" },
  { category: "SILK_INK", code: "PLASTISOL", labelAr: "بلاستيزول", labelEn: "Plastisol" },
  { category: "SILK_EFFECT", code: "REGULAR", labelAr: "عادي", labelEn: "Regular" },
  { category: "SILK_EFFECT", code: "PUFF", labelAr: "بف", labelEn: "Puff" },
  { category: "SILK_EFFECT", code: "RUBBER", labelAr: "رابر", labelEn: "Rubber" },
  { category: "SUBLIMATION_OPTION", code: "ALL_OVER", labelAr: "طباعة كاملة (All over)", labelEn: "All over" },
  { category: "SUBLIMATION_OPTION", code: "PARTIAL", labelAr: "طباعة جزئية", labelEn: "Partial" },
  { category: "PRODUCT_TYPE", code: "TSHIRT", labelAr: "تيشيرت", labelEn: "T-shirt" },
  { category: "PRODUCT_TYPE", code: "HOODIE", labelAr: "هودي", labelEn: "Hoodie" },
  { category: "PRODUCT_TYPE", code: "JACKET", labelAr: "جاكيت", labelEn: "Jacket" },
  { category: "PRODUCT_TYPE", code: "BASEBALL_JACKET", labelAr: "جاكيت بيسبول", labelEn: "Baseball Jacket" },
  { category: "PRODUCT_TYPE", code: "SWEATSHIRT", labelAr: "سويت شيرت", labelEn: "Sweatshirt" },
  { category: "PRODUCT_TYPE", code: "SWEATBAND", labelAr: "سويت باند", labelEn: "Sweatband" },
  { category: "FIT", code: "REGULAR", labelAr: "عادي (Regular)", labelEn: "Regular" },
  { category: "FIT", code: "OVERSIZE", labelAr: "أوفر سايز", labelEn: "Oversize" },
  { category: "FIT", code: "SLIM", labelAr: "سليم", labelEn: "Slim" },
  { category: "FABRIC_TYPE", code: "COTTON", labelAr: "قطن", labelEn: "Cotton" },
  { category: "FABRIC_TYPE", code: "MILTON", labelAr: "ميلتون", labelEn: "Milton" },
  { category: "FABRIC_TYPE", code: "POLYESTER", labelAr: "بوليستر", labelEn: "Polyester" },
  { category: "FABRIC_TYPE", code: "LYCRA", labelAr: "ليكرا", labelEn: "Lycra" },
  { category: "FABRIC_COLOR", code: "WHITE", labelAr: "أبيض", labelEn: "White" },
  { category: "FABRIC_COLOR", code: "BLACK", labelAr: "أسود", labelEn: "Black" },
  { category: "FABRIC_COLOR", code: "NAVY", labelAr: "كحلي", labelEn: "Navy" },
  { category: "FABRIC_COLOR", code: "GRAY", labelAr: "رمادي", labelEn: "Gray" },
  { category: "PLACEMENT", code: "LEFT_CHEST", labelAr: "صدر شمال", labelEn: "Left Chest" },
  { category: "PLACEMENT", code: "RIGHT_CHEST", labelAr: "صدر يمين", labelEn: "Right Chest" },
  { category: "PLACEMENT", code: "RIGHT_SLEEVE", labelAr: "كم يمين", labelEn: "Right Sleeve" },
  { category: "PLACEMENT", code: "LEFT_SLEEVE", labelAr: "كم شمال", labelEn: "Left Sleeve" },
  { category: "PLACEMENT", code: "CENTER_CHEST", labelAr: "نص الصدر", labelEn: "Center Chest" },
  { category: "PLACEMENT", code: "UPPER_BACK", labelAr: "ضهر فوق", labelEn: "Upper Back" },
  { category: "PLACEMENT", code: "LOWER_BACK", labelAr: "ضهر تحت", labelEn: "Lower Back" },
  { category: "PLACEMENT", code: "CENTER_BACK", labelAr: "نص الضهر", labelEn: "Center Back" },
  { category: "SIZE", code: "XS", labelAr: "XS", labelEn: "XS" },
  { category: "SIZE", code: "S", labelAr: "S", labelEn: "S" },
  { category: "SIZE", code: "M", labelAr: "M", labelEn: "M" },
  { category: "SIZE", code: "L", labelAr: "L", labelEn: "L" },
  { category: "SIZE", code: "XL", labelAr: "XL", labelEn: "XL" },
  { category: "SIZE", code: "XXL", labelAr: "XXL", labelEn: "XXL" },
];

/**
 * Choices the requirements document lists that the first seed lacked (Silk
 * thread, Blue / Green vinyl, Boxy fit). Added by migration
 * 20261230090000_spec_option_additions, skipped when the owner already added
 * the same choice (same code or same normalized label).
 */
export const SPEC_OPTION_ADDITIONS: { category: OptionCategory; code: string; labelAr: string; labelEn: string }[] = [
  { category: "THREAD_TYPE", code: "SILK", labelAr: "خيط حرير", labelEn: "Silk" },
  { category: "VINYL_COLOR", code: "BLUE", labelAr: "أزرق", labelEn: "Blue" },
  { category: "VINYL_COLOR", code: "GREEN", labelAr: "أخضر", labelEn: "Green" },
  { category: "FIT", code: "BOXY", labelAr: "بوكسي فيت", labelEn: "Boxy Fit" },
];
