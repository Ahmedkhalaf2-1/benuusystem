import { formatQuantity, parseQuantity } from "@/lib/finance/usage";
import { normalizeDigits } from "@/lib/numbers";
import { isFractionalUnit, SALE_UNIT_LABELS, SALE_UNITS } from "@/lib/orders/work-kinds";

/** Inventory vocabulary shared by forms, services and reports. Safe for client and server. */

export const CLASSIFICATIONS = ["RAW_MATERIAL", "FINISHED_PRODUCT", "PRODUCT_FOR_SALE", "MADE_TO_ORDER"] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const CLASSIFICATION_LABELS: Record<Classification, string> = {
  RAW_MATERIAL: "خامة",
  FINISHED_PRODUCT: "منتج تام",
  PRODUCT_FOR_SALE: "منتج للبيع",
  MADE_TO_ORDER: "منتج حسب الطلب",
};

export const AVAILABILITY = ["STOCK", "MADE_TO_ORDER"] as const;
export type Availability = (typeof AVAILABILITY)[number];
export const AVAILABILITY_LABELS: Record<Availability, string> = {
  STOCK: "من المخزون (متاح)",
  MADE_TO_ORDER: "حسب الطلب (يتشرى عند الحاجة)",
};

export const MATERIAL_KINDS = ["DTF_PAPER", "VINYL_PAPER"] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number];
export const MATERIAL_KIND_LABELS: Record<MaterialKind, string> = { DTF_PAPER: "ورق DTF", VINYL_PAPER: "فينيل" };

export const MOVEMENT_TYPES = ["OPENING", "PURCHASE_RECEIPT", "CONSUMPTION", "POS_SALE", "PRODUCTION_RECEIPT", "RETURN", "ADJUSTMENT", "REVERSAL"] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];
export const MOVEMENT_LABELS: Record<MovementType, string> = {
  OPENING: "رصيد افتتاحي",
  PURCHASE_RECEIPT: "استلام مشتريات",
  CONSUMPTION: "استهلاك خامة",
  POS_SALE: "بيع / تسليم منتج",
  PRODUCTION_RECEIPT: "استلام من الإنتاج",
  RETURN: "مرتجع",
  ADJUSTMENT: "تسوية جرد",
  REVERSAL: "إلغاء حركة",
};

export function unitLabel(unit: string): string {
  return SALE_UNIT_LABELS[unit] ?? unit;
}

export function isKnownUnit(unit: string): boolean {
  return SALE_UNITS.some((u) => u.code === unit);
}

/**
 * A quantity typed for a unit → thousandths (bigint), or null when invalid:
 * decimal units (meter, kg, liter) take up to 3 decimals; counted units
 * (piece, roll, box…) whole numbers only. Zero/negative is null unless `signed`.
 */
export function parseUnitQuantity(raw: unknown, unit: string, opts: { signed?: boolean } = {}): bigint | null {
  if (raw === null || raw === undefined) return null;
  // Arabic / Persian digits and the Arabic decimal separator (٫) as typed on phones.
  let text = normalizeDigits(String(raw)).trim();
  let negative = false;
  if (opts.signed && /^[-−]/.test(text)) {
    negative = true;
    text = text.slice(1);
  }
  const milli = parseQuantity(text);
  if (milli === null || milli <= 0n) return null;
  if (!isFractionalUnit(unit) && milli % 1000n !== 0n) return null;
  return negative ? -milli : milli;
}

/** Thousandths → "2.75" / "-3" (for storage and display). */
export function milliToString(milli: bigint): string {
  return milli < 0n ? `-${formatQuantity(-milli)}` : formatQuantity(milli);
}

/** Decimal column value → thousandths. */
export function decimalToMilli(value: { toString(): string } | string | number | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  const text = String(value.toString()).trim();
  const negative = text.startsWith("-");
  const m = parseQuantity(negative ? text.slice(1) : text);
  if (m === null) return 0n;
  return negative ? -m : m;
}

/** "1,234.5 متر" */
export function formatStock(milli: bigint, unit: string): string {
  const s = milliToString(milli);
  const [whole = "0", frac] = s.replace("-", "").split(".");
  const grouped = new Intl.NumberFormat("en-US").format(Number(whole));
  return `${milli < 0n ? "-" : ""}${grouped}${frac ? `.${frac}` : ""} ${unitLabel(unit)}`;
}
