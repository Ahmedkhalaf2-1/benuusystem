import { paymentAccountSchema } from "./utils";
import { z } from "zod";
import type { PrintOperation } from "@/generated/prisma/enums";
import { MAX_CENTS, parseMoney, type Cents } from "@/lib/money";
import { isValidDateString, todayDateString } from "@/lib/dates";
import { normalizeDigits, parseWholeNumber } from "@/lib/numbers";
import { MAX_SIZES_PER_GROUP, normalizeSizeLabel } from "@/lib/orders/sizes";
import { checkLinear, isFractionalUnit, isWorkKind, linearLineCents, metersToMm, OTHER_VARIANT, SALE_UNITS, WORK_KIND_CONFIG, type LinearCheck, type WorkKind } from "@/lib/orders/work-kinds";
import { formatQuantity, parseQuantity, usageTotalCents } from "@/lib/finance/usage";
import {
  MAX_CUSTOM_PLACEMENTS,
  PAYMENT_METHODS,
  PLACEMENTS,
  PRINT_OPERATIONS,
  QUANTITY_UNITS,
} from "@/lib/orders/labels";
import { customerNameSchema, phoneSchema } from "./customer";
import { isServiceType, SERVICE_CONFIG, type ServiceConfig, type ServiceType } from "@/lib/orders/services";

/** Shared by the order form (client, for instant errors) and the server. */

/** Safety limit on line items («بنود») per order. */
export const MAX_ORDER_GROUPS = 30;
export const MAX_PRESSES_PER_UNIT = 100;
/** Safety limit on designs per item. */
export const MAX_DESIGNS_PER_ITEM = 12;
/** "order": one agreed total (legacy). "items": total = Σ quantity × unit price, computed here. */
export const ORDER_PRICING = ["order", "items"] as const;
export type OrderPricingMode = (typeof ORDER_PRICING)[number];
export const MAX_ORDER_QUANTITY = 1_000_000;

const requiredText = (max: number, required: string) =>
  z
    .string({ error: required })
    .trim()
    .min(1, required)
    .max(max, "النص طويل جدًا");

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, "النص طويل جدًا")
    .optional()
    .transform((value) => (value ? value : undefined));

const quantitySchema = (required: string) =>
  z
    .union([z.string(), z.number()], { error: required })
    .transform((value, ctx) => {
      const n = parseWholeNumber(value);
      if (n === null || n <= 0) {
        ctx.addIssue({ code: "custom", message: required });
        return z.NEVER;
      }
      if (n > MAX_ORDER_QUANTITY) {
        ctx.addIssue({ code: "custom", message: "الكمية كبيرة جدًا" });
        return z.NEVER;
      }
      return n;
    });

/** Money typed by a person ("40,000", "٤٠٠٠٠") → piasters. */
export const moneySchema = (options: {
  required: string;
  allowZero?: boolean;
}) =>
  z.string({ error: options.required }).transform((value, ctx): Cents => {
    const trimmed = value.trim();
    if (trimmed === "" && options.allowZero) return 0n;
    const cents = parseMoney(trimmed);
    if (cents === null) {
      ctx.addIssue({
        code: "custom",
        message:
          trimmed === ""
            ? options.required
            : "اكتب المبلغ بالأرقام بس، مثال: 40000",
      });
      return z.NEVER;
    }
    if (cents > MAX_CENTS) {
      ctx.addIssue({ code: "custom", message: "المبلغ كبير جدًا" });
      return z.NEVER;
    }
    if (cents === 0n && !options.allowZero) {
      ctx.addIssue({ code: "custom", message: options.required });
      return z.NEVER;
    }
    return cents;
  });

export const dateStringSchema = (required: string) =>
  z.string({ error: required }).trim().refine(isValidDateString, required);

export const RECEIVED_DATE_FUTURE_MESSAGE = "تاريخ الاستلام مينفعش يكون في المستقبل";

const customerChoiceSchema = z.discriminatedUnion(
  "mode",
  [
    z.object({
      mode: z.literal("existing"),
      id: z.uuid("اختار العميل من القائمة"),
    }),
    z.object({
      mode: z.literal("new"),
      name: customerNameSchema,
      phone: phoneSchema,
    }),
  ],
  { error: "اختار العميل أو اكتب اسم عميل جديد" },
);

/** One size of a group: label + pieces. `id` keeps an existing size's identity on edit. */
const sizeSchema = z.object({
  id: z.uuid().optional(),
  label: z
    .string({ error: "اكتب المقاس" })
    .transform((v) => normalizeSizeLabel(v))
    .refine((v) => v.length > 0, "اكتب المقاس")
    .refine((v) => v.length <= 24, "اسم المقاس طويل جدًا"),
  quantity: z.union([z.string(), z.number()]).transform((v, ctx) => {
    const n = parseWholeNumber(v);
    if (n === null || n <= 0) {
      ctx.addIssue({ code: "custom", message: "اكتب العدد" });
      return z.NEVER;
    }
    return n;
  }),
});

/**
 * One design on an item's pieces («رسمة»): a single operation at one or more
 * placements. `quantity` = pieces that get it (empty = every piece of the
 * item); it is work, never extra physical pieces.
 */
const designSchema = z.object({
  /** Existing design id when editing (keeps its production records attached). */
  id: z.uuid().optional(),
  name: optionalText(120),
  operation: z
    .enum(PRINT_OPERATIONS as [string, ...string[]], {
      error: "اختار نوع الشغل",
    })
    .transform((o) => o as PrintOperation),
  placements: z
    .array(z.enum(PLACEMENTS))
    .max(PLACEMENTS.length)
    .default([])
    .transform((list) => [...new Set(list)]),
  customPlacements: z
    .array(z.string().trim().max(40, "اسم المكان طويل جدًا"))
    .default([])
    .transform((list) => [...new Set(list.filter(Boolean))])
    .refine(
      (list) => list.length <= MAX_CUSTOM_PLACEMENTS,
      `أقصى ${MAX_CUSTOM_PLACEMENTS} أماكن إضافية`,
    ),
  quantity: z.union([z.string(), z.number()]).optional(),
  pressesPerUnit: z.union([z.string(), z.number()]).optional(),
  notes: optionalText(500),
});

/** One placement of a service item: a PLACEMENT option + optional pieces (empty = every piece). */
const placementSchema = z.object({
  optionId: z.uuid("اختار مكان الشغل"),
  quantity: z.union([z.string(), z.number()]).optional(),
  notes: optionalText(300),
});

/**
 * Paper printing: the inventory material (product) the item is printed on, and
 * — when stock doesn't cover the billed meters — the supplier and price per
 * unit to buy the shortfall (a purchase request, not a payable until received).
 */
const paperMaterialSchema = z.object({
  productId: z.uuid("اختار خامة الورق من المخزن"),
  supplier: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("existing"), id: z.uuid("اختار المورد") }),
      z.object({ mode: z.literal("new"), name: z.string().trim().min(1, "اكتب اسم المورد").max(120), phone: z.string().trim().max(30).optional().default("") }),
    ])
    .optional(),
  unitCost: z.string().optional().transform((v) => (v && v.trim() ? v.trim() : undefined)),
});

/** «المواصفات»: field key → option id(s), number or text (checked against the service config). */
const specInputSchema = z
  .record(z.string().max(40), z.union([z.string().max(300), z.number(), z.array(z.string().max(80)).max(30)]))
  .default({});

const groupObject = z.object({
  /** Existing group id when editing — kept so records pointing at the group stay valid. */
  id: z.uuid().optional(),
  /** Ignored (taken from the order) when there is only one group. */
  quantity: z.union([z.string(), z.number()]).optional(),
  material: optionalText(80),
  operations: z
    .array(z.enum(PRINT_OPERATIONS as [string, ...string[]]))
    .max(PRINT_OPERATIONS.length)
    .default([])
    .transform((ops) => [...new Set(ops)] as PrintOperation[]),
  /** "بدون طباعة أو تطريز" chosen explicitly. */
  plain: z.boolean().default(false),
  notes: optionalText(500),
  /** Size breakdown (only used when the order has sizes switched on). */
  sizes: z
    .array(sizeSchema)
    .max(MAX_SIZES_PER_GROUP, "عدد المقاسات كبير جدًا")
    .default([]),
  /** «اسم البند / الرسمة» — required with item pricing. */
  name: optionalText(120),
  /** Selling price per unit as typed — required with item pricing. */
  unitPrice: z.string().optional(),
  /** Planned presses per piece (optional, capacity planning; items without designs). */
  pressesPerUnit: z.union([z.string(), z.number()]).optional(),
  /**
   * «القسم» that does this item (one per item). Optional in the contract for
   * older callers: when missing, the server keeps the item's current
   * department or applies the documented suggestion rule.
   */
  departmentId: z.uuid("اختار القسم").optional(),
  /** «نوع الشغل» (src/lib/orders/work-kinds.ts); empty = garment / ready-made item. */
  workKind: z.string().optional().transform((v) => (v ? v : undefined)),
  /** Material / method of this line (a code from the work kind's options, or OTHER). */
  variant: z.string().trim().max(40).optional().transform((v) => (v ? v : undefined)),
  variantText: optionalText(120),
  threadColor: optionalText(60),
  saleUnit: z.string().optional().transform((v) => (v ? v : undefined)),
  /**
   * Linear-meter items (DTF / vinyl): the file length in METERS (up to 3
   * decimals). Copies = the item quantity; the unit price is per linear meter.
   * Older width / per-row / roll fields are not accepted (a cm length is never
   * read as meters).
   */
  fileLengthM: z.union([z.string(), z.number()]).optional(),
  /** Designs on this item's pieces. When present, the item's operations are theirs. */
  designs: z
    .array(designSchema)
    .max(MAX_DESIGNS_PER_ITEM, `أقصى عدد رسومات للبند ${MAX_DESIGNS_PER_ITEM}`)
    .default([]),
  // ── Multi-department invoice items (src/lib/orders/services.ts) ──
  /** «نوع الخدمة». Present = a service item (department + dynamic specifications). */
  serviceType: z.string().max(40).optional().transform((v) => (v ? v : undefined)),
  spec: specInputSchema,
  placements: z.array(placementSchema).max(20, "أقصى 20 مكان").default([]),
  /** Design archive files used by this item. */
  designAssetIds: z
    .array(z.uuid())
    .max(20, "أقصى 20 تصميم للبند")
    .default([])
    .transform((list) => [...new Set(list)]),
  /** Point of sale: the product record sold. */
  productPresetId: z.uuid("اختار المنتج").optional(),
  paperMaterial: paperMaterialSchema.optional(),
  /**
   * A stable key the form gives each UNSAVED item (never its position), so
   * other items of the same submission can reference it.
   */
  clientKey: z.string().trim().max(60).regex(/^[A-Za-z0-9_-]+$/).optional().transform((v) => (v ? v : undefined)),
  /**
   * Decoration items: the manufacturing item of the SAME order whose garments
   * this item works on — its database id (saved item) or its clientKey
   * (unsaved item). Empty = customer-supplied / independent garments. Never
   * a position: removing or reordering items can't silently relink it.
   */
  appliesTo: z.string().trim().max(60).optional().transform((v) => (v ? v : undefined)),
});

/** A service item takes its pricing rules (linear meter / measured) from its configured work kind, never from the browser. */
const groupSchema = groupObject.transform((g) => {
  if (!g.serviceType) return g;
  const cfg = isServiceType(g.serviceType) ? SERVICE_CONFIG[g.serviceType] : null;
  return { ...g, workKind: cfg?.workKind, variant: undefined, variantText: undefined, threadColor: undefined, plain: false, operations: [] as PrintOperation[] };
});

export const MAX_ORDER_CODE = 40;
/** «كود الأوردر»: letters, digits and - _ / . (stored upper-case). */
export function normalizeOrderCode(value: string): string {
  return normalizeDigits(value).trim().replace(/\s+/g, "-").toUpperCase();
}
const orderCodeSchema = z
  .string()
  .max(60, "الكود طويل جدًا")
  .optional()
  .transform((v) => (v && v.trim() ? normalizeOrderCode(v) : undefined))
  .refine((v) => v === undefined || (v.length <= MAX_ORDER_CODE && /^[\p{L}\p{N}\-_/.]+$/u.test(v)), "الكود حروف وأرقام بس (ومسموح - _ / .)");

/** Fields shared by "new order" and "edit order". */
const orderCoreShape = {
  customer: customerChoiceSchema,
  title: requiredText(150, "اكتب اسم الأوردر"),
  productType: requiredText(80, "اكتب نوع المنتج"),
  /** Optional: stored as "" (shown as «—») when not given. */
  material: z
    .string()
    .trim()
    .max(80, "النص طويل جدًا")
    .optional()
    .transform((value) => value ?? ""),
  pricing: z.enum(ORDER_PRICING).default("order"),
  /** Optional: when missing it is the sum of the items' quantities. */
  quantity: quantitySchema("اكتب الكمية المطلوبة").optional(),
  unit: z
    .enum(QUANTITY_UNITS as [string, ...string[]])
    .transform((u) => u as (typeof QUANTITY_UNITS)[number]),
  groups: z
    .array(groupSchema)
    .min(1, "ضيف بند واحد على الأقل")
    .max(MAX_ORDER_GROUPS, `أقصى عدد بنود ${MAX_ORDER_GROUPS}`),
  /** "المقاسات": when on, every group lists sizes that add up to its quantity. */
  sizesEnabled: z.boolean().default(false),
  /** Order-total pricing only; ignored (computed) with item pricing. */
  totalPrice: moneySchema({ required: "اكتب إجمالي سعر الأوردر" }).optional(),
  receivedDate: dateStringSchema("اختار تاريخ استلام الأوردر"),
  deliveryDate: dateStringSchema("اختار موعد التسليم"),
  notes: optionalText(2000),
  /** «كود الأوردر» (optional, unique). */
  code: orderCodeSchema,
  /** Order-level attachments (design archive files). */
  attachmentIds: z
    .array(z.uuid())
    .max(20, "أقصى 20 مرفق")
    .default([])
    .transform((list) => [...new Set(list)]),
};

type CoreParsed = {
  pricing: OrderPricingMode;
  quantity?: number;
  totalPrice?: Cents;
  material: string;
  receivedDate: string;
  deliveryDate: string;
  sizesEnabled: boolean;
  groups: z.infer<typeof groupSchema>[];
};

type GroupIn = z.infer<typeof groupSchema>;

function kindOf(group: GroupIn): WorkKind | null {
  return isWorkKind(group.workKind) ? group.workKind : null;
}

/** Linear-meter measurement of an item (null when the item isn't priced by linear meter). */
function linearOf(group: GroupIn, copies: number | null): LinearCheck | null {
  const kind = kindOf(group);
  if (!kind || WORK_KIND_CONFIG[kind].pricing !== "LINEAR_METER") return null;
  return checkLinear({ fileLengthMm: metersToMm(group.fileLengthM) ?? 0, copies: copies ?? 0 });
}

/**
 * Raw materials sold in a fractional unit (kg, liter, meter…): the quantity is
 * a decimal (up to 3 places) and the line is one lot to deliver.
 * undefined = not a measured line; null = invalid quantity.
 */
function measuredOf(group: GroupIn): bigint | null | undefined {
  if (kindOf(group) !== "RAW_MATERIALS" || !isFractionalUnit(group.saleUnit)) return undefined;
  const milli = parseQuantity(group.quantity ?? null);
  return milli !== null && milli > 0n ? milli : null;
}

const LINEAR_FIELD: Record<string, string> = { fileLengthMm: "fileLengthM", copies: "quantity" };

/** An item's quantity: its own, or the order's when it is the only item and has none. */
function groupQuantity(data: CoreParsed, group: CoreParsed["groups"][number]): number | null {
  // A measured line (e.g. 2.75 kg) is one lot physically; its decimal quantity prices it.
  const measured = measuredOf(group);
  if (measured !== undefined) return measured === null ? null : 1;
  // A single item with an order-level quantity takes that quantity (original rule).
  if (data.groups.length === 1 && data.quantity !== undefined) return data.quantity;
  return parseWholeNumber(group.quantity ?? null);
}

/** Unit price as typed → piasters; undefined when empty, null when not a number. */
function unitPriceOf(raw: string | undefined): Cents | null | undefined {
  const text = raw?.trim() ?? "";
  if (text === "") return undefined;
  const cents = parseMoney(text);
  return cents === null || cents > MAX_CENTS ? null : cents;
}

/** Presses per piece → number (0 allowed: no heat press); undefined when empty, null when invalid. */
function pressesOf(
  raw: string | number | undefined,
): number | null | undefined {
  if (raw === undefined || String(raw).trim() === "") return undefined;
  const n = parseWholeNumber(raw);
  return n === null || n < 0 || n > MAX_PRESSES_PER_UNIT ? null : n;
}

/** A design's pieces: its own number, or every piece of the item when empty. */
function designQuantity(
  raw: string | number | undefined,
  itemQuantity: number | null,
): number | null {
  if (raw === undefined || String(raw).trim() === "") return itemQuantity;
  return parseWholeNumber(raw);
}

/**
 * Item pricing: Σ quantity × unit price in exact piasters. Null when any item
 * is missing a quantity or a valid price (the form shows those errors).
 */
export function computeItemsTotal(
  data: Pick<CoreParsed, "groups" | "quantity">,
): Cents | null {
  let total = 0n;
  for (const group of data.groups) {
    const qty = groupQuantity(data as CoreParsed, group);
    const price = unitPriceOf(group.unitPrice);
    if (qty === null || price === null || price === undefined) return null;
    const linear = linearOf(group, qty);
    if (linear && !linear.ok) return null;
    const measured = measuredOf(group);
    total += linear ? linearLineCents(linear.billableLengthMm, price) : measured ? usageTotalCents(measured, price) : BigInt(qty) * price;
  }
  return total;
}

/** Cross-field rules: item quantities and prices, work type per item, dates. */
function checkOrderRules(data: CoreParsed, ctx: z.RefinementCtx) {
  if (data.deliveryDate < data.receivedDate) {
    ctx.addIssue({
      code: "custom",
      path: ["deliveryDate"],
      message: "موعد التسليم لازم يكون بعد تاريخ الاستلام",
    });
  }

  const multiple = data.groups.length > 1;
  const perItem = data.pricing === "items";
  const keys = data.groups.map((g) => g.clientKey).filter(Boolean);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["groups"], message: "في بندين بنفس المفتاح — افتح الصفحة من جديد" });
  let sum = 0;
  let allQuantities = true;
  data.groups.forEach((group, index) => {
    const qtyForDesigns = groupQuantity(data, group);
    const kind = kindOf(group);
    if (group.serviceType) {
      checkServiceItem(group, index, data, ctx);
    } else if (group.workKind && !kind) {
      ctx.addIssue({ code: "custom", path: ["groups", index, "workKind"], message: "نوع الشغل مش معروف" });
    }
    if (group.serviceType) {
      // checked by checkServiceItem
    } else if (group.placements.length > 0 || group.designAssetIds.length > 0 || group.paperMaterial || group.productPresetId || group.appliesTo || Object.keys(group.spec).length > 0) {
      ctx.addIssue({ code: "custom", path: ["groups", index, "serviceType"], message: "اختار القسم ونوع الخدمة للبند ده" });
    } else if (kind) {
      checkWorkKind(kind, group, index, data, ctx);
    } else if (group.designs.length > 0) {
      if (group.plain)
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "operations"],
          message: "البند ده عليه رسومات — شيل «بدون طباعة» أو امسح الرسومات",
        });
      group.designs.forEach((design, d) => {
        const q = designQuantity(design.quantity, qtyForDesigns);
        if (q === null || q <= 0) {
          ctx.addIssue({
            code: "custom",
            path: ["groups", index, "designs", d, "quantity"],
            message: "اكتب عدد القطع اللي عليها الرسمة",
          });
        } else if (qtyForDesigns !== null && q > qtyForDesigns) {
          ctx.addIssue({
            code: "custom",
            path: ["groups", index, "designs", d, "quantity"],
            message: `أكتر من كمية البند (${qtyForDesigns})`,
          });
        }
        if (pressesOf(design.pressesPerUnit) === null) {
          ctx.addIssue({
            code: "custom",
            path: ["groups", index, "designs", d, "pressesPerUnit"],
            message: `عدد الكبسات من 0 لـ ${MAX_PRESSES_PER_UNIT}`,
          });
        }
      });
    } else if (kind) {
      // checked by checkWorkKind
    } else if (group.plain && group.operations.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["groups", index, "operations"],
        message: "اختار طباعة/تطريز أو «بدون»، مش الاتنين",
      });
    } else if (!group.plain && group.operations.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["groups", index, "operations"],
        message: "اختار نوع الشغل: DTF أو سلك سكرين أو تطريز أو بدون",
      });
    }
    const qty = groupQuantity(data, group);
    if (qty === null || qty <= 0) {
      allQuantities = false;
      // A measured line's own message (decimals) is added by checkWorkKind.
      if ((multiple || data.quantity === undefined) && measuredOf(group) !== null)
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "quantity"],
          message: "اكتب كمية البند",
        });
    } else if (qty > MAX_ORDER_QUANTITY) {
      ctx.addIssue({
        code: "custom",
        path: ["groups", index, "quantity"],
        message: "الكمية كبيرة جدًا",
      });
    } else {
      sum += qty;
    }
    if (pressesOf(group.pressesPerUnit) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["groups", index, "pressesPerUnit"],
        message: `عدد الكبسات من 0 لـ ${MAX_PRESSES_PER_UNIT}`,
      });
    }
    if (perItem) {
      if (!group.name && !group.serviceType)
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "name"],
          message: "اكتب اسم البند / الرسمة",
        });
      const price = unitPriceOf(group.unitPrice);
      if (price === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "unitPrice"],
          message: "اكتب سعر القطعة",
        });
      else if (price === null)
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "unitPrice"],
          message: "اكتب السعر بالأرقام بس، مثال: 25",
        });
    }
  });

  if (data.sizesEnabled) {
    data.groups.forEach((group, index) => {
      if (group.serviceType) return; // service items: their own size rule (checkServiceItem)
      if (kindOf(group)) return; // work-kind items have no size breakdown
      const groupQty = groupQuantity(data, group);
      const seen = new Set<string>();
      for (const size of group.sizes) {
        if (seen.has(size.label)) {
          ctx.addIssue({
            code: "custom",
            path: ["groups", index, "sizes"],
            message: `المقاس ${size.label} متكرر`,
          });
          return;
        }
        seen.add(size.label);
      }
      const sizeSum = group.sizes.reduce((s, x) => s + x.quantity, 0);
      if (group.sizes.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "sizes"],
          message:
            "اكتب كمية كل مقاس (أو اقفل «المقاسات» لو الأوردر من غير مقاسات)",
        });
      } else if (groupQty !== null && groupQty > 0 && sizeSum !== groupQty) {
        ctx.addIssue({
          code: "custom",
          path: ["groups", index, "sizes"],
          message:
            sizeSum < groupQty
              ? `لسه ${groupQty - sizeSum} قطعة محتاجة توزيع على المقاسات`
              : `المقاسات زيادة ${sizeSum - groupQty} قطعة عن كمية البند`,
        });
      }
    });
  }

  if (
    data.quantity !== undefined &&
    multiple &&
    allQuantities &&
    sum !== data.quantity
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["groups"],
      message: `مجموع كميات البنود (${sum}) لازم يساوي الكمية المطلوبة (${data.quantity})`,
    });
  }

  if (perItem) {
    const total = computeItemsTotal(data);
    if (total !== null && total <= 0n)
      ctx.addIssue({
        code: "custom",
        path: ["totalPrice"],
        message: "إجمالي الأوردر لازم يكون أكبر من صفر",
      });
    if (total !== null && total > MAX_CENTS)
      ctx.addIssue({
        code: "custom",
        path: ["totalPrice"],
        message: "إجمالي الأوردر كبير جدًا",
      });
  } else if (data.totalPrice === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["totalPrice"],
      message: "اكتب إجمالي سعر الأوردر",
    });
  }
}

/** Per-work-kind rules, all from WORK_KIND_CONFIG. */
function checkWorkKind(kind: WorkKind, group: GroupIn, index: number, data: CoreParsed, ctx: z.RefinementCtx) {
  const cfg = WORK_KIND_CONFIG[kind];
  const at = (field: string, message: string) => ctx.addIssue({ code: "custom", path: ["groups", index, field], message });
  // The production step (if any) comes from the config, never from the browser.
  if (group.designs.length > 0) at("workKind", `${cfg.label} من غير رسومات`);
  if (cfg.variants) {
    const codes = cfg.variants.options.map((o) => o.code);
    if (!group.variant || !codes.includes(group.variant)) at("variant", `اختار ${cfg.variants.title}`);
    else if (group.variant === OTHER_VARIANT && !group.variantText) at("variantText", "اكتب النوع");
  } else if (group.variant) {
    at("variant", "النوع ده مالوش اختيارات");
  }
  if (cfg.materialName) {
    if (!group.name) at("name", "اكتب اسم الخامة");
    if (!group.saleUnit || !SALE_UNITS.some((u) => u.code === group.saleUnit)) at("saleUnit", "اختار الوحدة");
    else if (measuredOf(group) === null) at("quantity", "اكتب الكمية (لحد 3 أرقام عشرية، مثال: 2.75)");
  }
  if (cfg.pricing === "LINEAR_METER") {
    if (data.pricing !== "items") at("unitPrice", "ورق DTF والفينيل بيتسعّروا بالمتر الطولي — لازم تسعير بالبند");
    const linear = linearOf(group, groupQuantity(data, group));
    if (linear && !linear.ok) at(LINEAR_FIELD[linear.field] ?? linear.field, linear.message);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Placement pieces → number; undefined when empty (every piece), null when invalid. */
function placementQuantityOf(raw: string | number | undefined): number | null | undefined {
  if (raw === undefined || String(raw).trim() === "") return undefined;
  const n = parseWholeNumber(raw);
  return n === null || n <= 0 ? null : n;
}

/** Price per unit of a paper shortfall purchase → piasters (null when invalid). */
function unitCostOf(raw: string | undefined): Cents | null {
  const cents = parseMoney((raw ?? "").trim());
  return cents === null || cents <= 0n || cents > MAX_CENTS ? null : cents;
}

/**
 * Structural rules of a multi-department service item, all from
 * SERVICE_CONFIG (shared by the form and the server). Whether option ids
 * exist, are active, belong to the right category / parent, and whether
 * products, suppliers and designs exist is checked by the server against the
 * database (src/server/services/order-items-service.ts).
 */
function checkServiceItem(group: GroupIn, index: number, data: CoreParsed, ctx: z.RefinementCtx) {
  const at = (field: string, message: string) => ctx.addIssue({ code: "custom", path: ["groups", index, field], message });
  if (!isServiceType(group.serviceType)) return at("serviceType", "اختار نوع الخدمة");
  const cfg: ServiceConfig = SERVICE_CONFIG[group.serviceType as ServiceType];
  if (data.pricing !== "items") at("unitPrice", "بنود الأقسام بتتسعّر بالبند");
  if (group.designs.length > 0) at("designs", "استخدم أرشيف التصميمات للبند ده");

  const known = new Set(cfg.fields.map((f) => f.key));
  for (const key of Object.keys(group.spec)) if (!known.has(key)) at(`spec.${key}`, "خانة مش معروفة للخدمة دي");
  for (const field of cfg.fields) {
    const raw = group.spec[field.key];
    const path = `spec.${field.key}`;
    const empty = raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0);
    if (empty) {
      if (field.required) at(path, field.type === "text" || field.type === "number" ? `اكتب ${field.label}` : `اختار ${field.label}`);
      continue;
    }
    if (field.type === "option") {
      if (typeof raw !== "string" || !UUID_RE.test(raw)) at(path, `اختار ${field.label}`);
    } else if (field.type === "options") {
      const list = Array.isArray(raw) ? raw : [raw];
      if (list.some((v) => typeof v !== "string" || !UUID_RE.test(v))) at(path, `اختار ${field.label}`);
      else if (new Set(list).size !== list.length) at(path, "في اختيار متكرر");
      else if (field.max && list.length > field.max) at(path, `أقصى ${field.max}`);
    } else if (field.type === "number") {
      const n = parseWholeNumber(Array.isArray(raw) ? undefined : raw);
      if (n === null || n < field.min || n > field.max) at(path, `${field.label} من ${field.min} لـ ${field.max}`);
    } else if (typeof raw !== "string" || raw.trim().length > field.max) {
      at(path, "النص طويل جدًا");
    }
  }

  const qty = groupQuantity(data, group);
  if (!cfg.placements && group.placements.length > 0) at("placements", "مكان الشغل مش بيتحدد للنوع ده");
  const seenPlacement = new Set<string>();
  group.placements.forEach((p, i) => {
    if (seenPlacement.has(p.optionId)) at(`placements.${i}.optionId`, "المكان ده متكرر");
    seenPlacement.add(p.optionId);
    const q = placementQuantityOf(p.quantity);
    if (q === null) at(`placements.${i}.quantity`, "اكتب عدد القطع");
    else if (q !== undefined && qty !== null && q > qty) at(`placements.${i}.quantity`, `أكتر من كمية البند (${qty})`);
  });

  if (!cfg.sizes && group.sizes.length > 0) at("sizes", "النوع ده من غير مقاسات");
  if (cfg.sizes && group.sizes.length > 0) {
    const seen = new Set<string>();
    for (const size of group.sizes) {
      if (seen.has(size.label)) return at("sizes", `المقاس ${size.label} متكرر`);
      seen.add(size.label);
    }
    const sum = group.sizes.reduce((s, x) => s + x.quantity, 0);
    if (qty !== null && qty > 0 && sum !== qty) at("sizes", sum < qty ? `لسه ${qty - sum} قطعة محتاجة توزيع على المقاسات` : `المقاسات زيادة ${sum - qty} قطعة عن كمية البند`);
  }

  if (!cfg.designs && group.designAssetIds.length > 0) at("designAssetIds", "النوع ده من غير تصميمات");
  if (group.saleUnit && !cfg.units.includes(group.saleUnit)) at("saleUnit", "اختار الوحدة");
  if (cfg.productRef && !group.productPresetId) at("productPresetId", "اختار المنتج");
  if (!cfg.productRef && group.productPresetId) at("productPresetId", "النوع ده مش منتج جاهز");
  if (cfg.materialName) {
    if (!group.name) at("name", "اكتب اسم الخامة");
  }
  if (cfg.pricing === "MEASURED") {
    if (!group.saleUnit) at("saleUnit", "اختار الوحدة");
    else if (isFractionalUnit(group.saleUnit) && measuredOf(group) === null) at("quantity", "اكتب الكمية (لحد 3 أرقام عشرية، مثال: 2.75)");
  }
  if (cfg.pricing === "LINEAR_METER") {
    const linear = linearOf(group, qty);
    if (linear && !linear.ok) at(LINEAR_FIELD[linear.field] ?? linear.field, linear.message);
  }
  if (cfg.material) {
    if (!group.paperMaterial) at("paperMaterial.productId", "اختار خامة الورق من المخزن");
    else if (group.paperMaterial.unitCost !== undefined && unitCostOf(group.paperMaterial.unitCost) === null) at("paperMaterial.unitCost", "اكتب سعر المتر بالأرقام");
  } else if (group.paperMaterial) {
    at("paperMaterial.productId", "الخامة بتتحدد لورق الطباعة بس");
  }
  if (group.appliesTo !== undefined) {
    if (!cfg.placements) at("appliesTo", "الربط بقطع بند تصنيع للتطريز والطباعة بس");
    else {
      const src = data.groups.find((x) => x !== group && ((x.id && x.id === group.appliesTo) || (x.clientKey && x.clientKey === group.appliesTo)));
      // A removed / unknown target is an error to resolve — never relinked to another item.
      if (!src) at("appliesTo", "بند التصنيع المربوط مش موجود في الأوردر — اختار بند تصنيع أو «قطع العميل»");
      else if (src.serviceType !== "GARMENT") at("appliesTo", "الربط بيكون ببند تصنيع بس");
      else {
        const srcQty = groupQuantity(data, src);
        if (qty !== null && srcQty !== null && qty > srcQty) at("quantity", `أكتر من قطع بند التصنيع (${srcQty})`);
        if (group.sizes.length > 0) {
          for (const size of group.sizes) {
            const from = src.sizes.find((x) => x.label === size.label);
            if (!from) at("sizes", `المقاس ${size.label} مش في بند التصنيع`);
            else if (size.quantity > from.quantity) at("sizes", `المقاس ${size.label} أكتر من بند التصنيع (${from.quantity})`);
          }
        }
      }
    }
  }
}

/**
 * Normalizes items (quantities filled in, material defaults to the order's)
 * and computes the authoritative order quantity and total. With item pricing
 * the total is always Σ quantity × unit price — a total sent by the browser
 * is ignored.
 */
function normalizeOrder(data: CoreParsed) {
  const perItem = data.pricing === "items";
  const groups = data.groups.map((group) => {
    const quantity = groupQuantity(data, group)!;
    const designs = group.designs.map((design) => ({
      id: design.id,
      name: design.name ?? null,
      operation: design.operation,
      placements: design.placements,
      customPlacements: design.customPlacements,
      // Work on the item's pieces — never added to the physical quantity.
      quantity: designQuantity(design.quantity, quantity)!,
      pressesPerUnit: pressesOf(design.pressesPerUnit) ?? null,
      notes: design.notes ?? null,
    }));
    const kind = kindOf(group);
    const linear = linearOf(group, quantity);
    const measured = measuredOf(group);
    const service = isServiceType(group.serviceType) ? SERVICE_CONFIG[group.serviceType] : null;
    const productionOp = service ? service.operation : kind ? (WORK_KIND_CONFIG[kind].production?.(group.variant ?? null) ?? null) : null;
    // With designs, the item's required operations are exactly its designs' operations.
    const operations =
      designs.length > 0
        ? PRINT_OPERATIONS.filter((op) =>
            designs.some((d) => d.operation === op),
          )
        : service || kind
          ? productionOp
            ? [productionOp]
            : []
          : group.plain
            ? []
            : group.operations;
    return {
      id: group.id,
      quantity,
      material: group.material ?? data.material,
      operations: operations as PrintOperation[],
      designs,
      notes: group.notes,
      // Sizes switched off → no breakdown is stored, whatever the form still holds.
      // Service items: their own optional breakdown (when the service has sizes).
      sizes: service ? (service.sizes ? group.sizes : []) : data.sizesEnabled && !kind ? group.sizes : [],
      workKind: kind,
      variant: kind ? (group.variant ?? null) : null,
      variantText: kind ? (group.variantText ?? null) : null,
      threadColor: !service && kind && WORK_KIND_CONFIG[kind].threadColor ? (group.threadColor ?? null) : null,
      saleUnit: service ? (group.saleUnit ?? service.units[0]!) : kind && WORK_KIND_CONFIG[kind].materialName ? (group.saleUnit ?? null) : null,
      pricingBasis: (linear ? "LINEAR_METER" : measured ? "MEASURED" : "UNIT") as "LINEAR_METER" | "UNIT" | "MEASURED",
      measuredQuantity: measured ? formatQuantity(measured) : null,
      linear: linear && linear.ok
        ? {
            fileLengthMm: metersToMm(group.fileLengthM)!,
            billableLengthMm: linear.billableLengthMm,
            // Removed from the sale: never stored for new lines.
            fileWidthMm: null,
            copiesPerRow: null,
            rollWidthMm: null,
          }
        : null,
      name: group.name ?? (service ? service.label : null),
      unitPrice: perItem ? (unitPriceOf(group.unitPrice) as Cents) : null,
      /** Service items: resolved against the database by the order service. */
      serviceType: service ? service.key : null,
      spec: service ? group.spec : {},
      placements: service
        ? group.placements.map((p) => ({ optionId: p.optionId, quantity: placementQuantityOf(p.quantity) ?? null, notes: p.notes ?? null }))
        : [],
      designAssetIds: group.designAssetIds,
      productPresetId: service?.productRef ? (group.productPresetId ?? null) : null,
      paperMaterial:
        service?.material && group.paperMaterial
          ? { productId: group.paperMaterial.productId, supplier: group.paperMaterial.supplier ?? null, unitCost: group.paperMaterial.unitCost ? unitCostOf(group.paperMaterial.unitCost) : null }
          : null,
      clientKey: group.clientKey ?? null,
      appliesTo: service?.placements ? (group.appliesTo ?? null) : null,
      /** Resolved (checked / suggested) by the order service. */
      departmentId: group.departmentId ?? null,
      pressesPerUnit:
        designs.length > 0 ? null : (pressesOf(group.pressesPerUnit) ?? null),
    };
  });
  const quantity = groups.reduce((s, g) => s + g.quantity, 0);
  const totalPrice = perItem
    ? groups.reduce((s, g) => s + (g.linear ? linearLineCents(g.linear.billableLengthMm, g.unitPrice!) : g.measuredQuantity ? usageTotalCents(parseQuantity(g.measuredQuantity)!, g.unitPrice!) : BigInt(g.quantity) * g.unitPrice!), 0n)
    : data.totalPrice!;
  return { quantity, totalPrice, groups };
}

export const createOrderSchema = z
  .object({
    ...orderCoreShape,
    idempotencyKey: z.uuid(),
    advance: moneySchema({ required: "اكتب المقدم", allowZero: true }).default(
      0n,
    ),
    advanceMethod: z
      .enum(PAYMENT_METHODS as [string, ...string[]])
      .default("CASH"),
    /**
     * When the advance was actually paid — NOT the receipt date (a backdated
     * order's advance may have been paid on another day, and the date decides
     * the treasury rule). Never in the future. Missing (older clients) = today.
     */
    advancePaidAt: z
      .string()
      .trim()
      .optional()
      .transform((value) => (value ? value : undefined))
      .refine((value) => value === undefined || isValidDateString(value), "اختار تاريخ دفع المقدم")
      .refine(
        (value) => value === undefined || !isValidDateString(value) || value <= todayDateString(),
        "تاريخ دفع المقدم مينفعش يكون في المستقبل",
      ),
    /** Treasury account the advance went into (optional). */
    advanceAccountId: paymentAccountSchema,
  })
  .superRefine((data, ctx) => {
    checkOrderRules(data, ctx);
    // A new order is never received in the future (edits check this only when the date changes).
    if (isValidDateString(data.receivedDate) && data.receivedDate > todayDateString()) {
      ctx.addIssue({ code: "custom", path: ["receivedDate"], message: RECEIVED_DATE_FUTURE_MESSAGE });
    }
    const total =
      data.pricing === "items"
        ? computeItemsTotal(data)
        : (data.totalPrice ?? null);
    if (total !== null && data.advance > total) {
      ctx.addIssue({
        code: "custom",
        path: ["advance"],
        message: "المقدم أكبر من إجمالي سعر الأوردر",
      });
    }
  })
  .transform((data) => ({
    ...data,
    ...normalizeOrder(data),
    advanceMethod: data.advanceMethod as (typeof PAYMENT_METHODS)[number],
    advancePaidAt: data.advancePaidAt ?? todayDateString(),
  }));

export type CreateOrderInput = z.output<typeof createOrderSchema>;
export type CreateOrderPayload = z.input<typeof createOrderSchema>;

export const EDITABLE_STATUSES = ["NEW", "IN_PROGRESS", "CANCELLED"] as const;

export const updateOrderSchema = z
  .object({
    ...orderCoreShape,
    orderId: z.uuid(),
    status: z.enum(EDITABLE_STATUSES, { error: "اختار حالة الأوردر" }),
    /** The order's updatedAt when the edit form was opened (stale-edit protection). */
    expectedUpdatedAt: z.iso.datetime().optional(),
    /** «سبب التعديل» recorded with an invoice revision. */
    editReason: optionalText(300),
    /**
     * The order's costs are CLOSED: changing items / prices reopens them for
     * review. Only the owner (who may reopen costs) can, and must confirm it.
     */
    acknowledgeClosedCosts: z.boolean().default(false),
    /** Required when switching an order-total order to item pricing changes its total. */
    confirmPriceChange: z.boolean().default(false),
  })
  .superRefine((data, ctx) => checkOrderRules(data, ctx))
  .transform((data) => ({ ...data, ...normalizeOrder(data) }));

export type UpdateOrderInput = z.output<typeof updateOrderSchema>;
export type UpdateOrderPayload = z.input<typeof updateOrderSchema>;

export const recordPaymentSchema = z.object({
  orderId: z.uuid(),
  idempotencyKey: z.uuid(),
  amount: moneySchema({ required: "اكتب مبلغ الدفعة" }),
  paidAt: dateStringSchema("اختار تاريخ الدفعة").refine(
    (value) => value <= todayDateString(),
    "تاريخ الدفعة مينفعش يكون في المستقبل",
  ),
  method: z
    .enum(PAYMENT_METHODS as [string, ...string[]], {
      error: "اختار طريقة الدفع",
    })
    .transform((m) => m as (typeof PAYMENT_METHODS)[number]),
  notes: optionalText(500),
  accountId: paymentAccountSchema,
});

export type RecordPaymentInput = z.output<typeof recordPaymentSchema>;

export const voidPaymentSchema = z.object({
  paymentId: z.uuid(),
  reason: z
    .string({ error: "اكتب سبب الإلغاء" })
    .trim()
    .min(3, "اكتب سبب الإلغاء")
    .max(300, "السبب طويل جدًا"),
});
