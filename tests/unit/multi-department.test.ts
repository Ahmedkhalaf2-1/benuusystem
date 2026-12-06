import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PERMISSIONS, STAFF_GRANTABLE, effectiveStaffPermissions } from "@/lib/auth/permissions";
import { PERMISSION_INFO } from "@/lib/auth/permission-catalog";
import { ROLE_TEMPLATE_CONFIG, ROLE_TEMPLATES, templatesForRole } from "@/lib/auth/role-templates";
import { todayDateString } from "@/lib/dates";
import { normalizeOptionLabel, OPTION_CATEGORIES, OPTION_CATEGORY_CONFIG, SEED_OPTIONS, SPEC_OPTION_ADDITIONS } from "@/lib/options/categories";
import { legacyServiceType, SERVICE_CONFIG, SERVICE_TYPES, serviceSummary, specLines } from "@/lib/orders/services";
import { SALE_UNITS } from "@/lib/orders/work-kinds";
import { createOrderSchema, normalizeOrderCode } from "@/lib/validations/order";
import { invoicePreviewTotal, itemLinePreview, newItemDraft } from "@/components/orders/invoice/draft";
import { sniffFileType } from "@/server/storage/file-storage";

const TODAY = todayDateString();
const id = () => randomUUID();
const base = { idempotencyKey: id(), customer: { mode: "new" as const, name: "GHE", phone: "" }, title: "x", productType: "x", pricing: "items" as const, unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31" };
const issues = (groups: unknown[]) => {
  const r = createOrderSchema.safeParse({ ...base, groups });
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

describe("service catalog (five departments)", () => {
  it("covers the five operational departments and every service is consistent", () => {
    const kinds = new Set(SERVICE_TYPES.map((s) => SERVICE_CONFIG[s].department));
    expect([...kinds].sort()).toEqual(["EMBROIDERY", "MANUFACTURING", "PAPER_PRINTING", "POINT_OF_SALE", "PRINTING"]);
    for (const s of SERVICE_TYPES) {
      const cfg = SERVICE_CONFIG[s];
      expect(cfg.units.length).toBeGreaterThan(0);
      for (const u of cfg.units) expect(SALE_UNITS.some((x) => x.code === u)).toBe(true);
      for (const f of cfg.fields) if (f.type === "option" || f.type === "options") expect(OPTION_CATEGORIES).toContain(f.category);
    }
    // Placement never applies to paper or material / product sales.
    for (const s of ["DTF_PAPER", "VINYL_PAPER", "RAW_MATERIAL", "READY_PRODUCT", "GARMENT"] as const) expect(SERVICE_CONFIG[s].placements).toBe(false);
    // Embroidery & printing never need a supplier at order time; paper always does.
    for (const s of ["EMBROIDERY", "DTF", "VINYL", "SILKSCREEN", "SUBLIMATION"] as const) expect(SERVICE_CONFIG[s].material).toBeUndefined();
    expect([SERVICE_CONFIG.DTF_PAPER.material, SERVICE_CONFIG.VINYL_PAPER.material]).toEqual(["DTF_PAPER", "VINYL_PAPER"]);
    // Point-of-sale lines always reference an inventory product.
    expect(SERVICE_CONFIG.READY_PRODUCT.productRef && SERVICE_CONFIG.RAW_MATERIAL.productRef).toBe(true);
    // Printing methods requested: vinyl, DTF, sublimation, silkscreen.
    expect(SERVICE_TYPES.filter((s) => SERVICE_CONFIG[s].department === "PRINTING")).toEqual(expect.arrayContaining(["VINYL", "DTF", "SUBLIMATION", "SILKSCREEN"]));
  });

  it("seeds the requested choices (passes, vinyl types, silkscreen, products, placements, sizes)", () => {
    const labels = (c: string) => SEED_OPTIONS.filter((o) => o.category === c).map((o) => o.labelEn);
    expect(labels("DTF_PASS")).toEqual(["4 Pass", "6 Pass 80%", "6 Pass 100%"]);
    expect(labels("VINYL_TYPE")).toEqual(["Puff", "Rubber", "Glow", "Reflective", "PU", "PVC"]);
    expect(labels("SILK_INK")).toEqual(["Water Base", "Plastisol"]);
    expect(labels("SILK_EFFECT")).toEqual(["Regular", "Puff", "Rubber"]);
    expect(labels("PRODUCT_TYPE")).toEqual(["T-shirt", "Hoodie", "Jacket", "Baseball Jacket", "Sweatshirt", "Sweatband"]);
    expect(labels("PLACEMENT")).toEqual(["Left Chest", "Right Chest", "Right Sleeve", "Left Sleeve", "Center Chest", "Upper Back", "Lower Back", "Center Back"]);
    expect(labels("SIZE")).toEqual(["XS", "S", "M", "L", "XL", "XXL"]);
    // No duplicate seeds (same category + normalized label) and stable unique codes.
    const keys = SEED_OPTIONS.map((o) => `${o.category}|${normalizeOptionLabel(o.labelAr)}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(SEED_OPTIONS.map((o) => `${o.category}|${o.code}`)).size).toBe(SEED_OPTIONS.length);
    for (const c of OPTION_CATEGORIES) if (OPTION_CATEGORY_CONFIG[c].parentCategory) expect(OPTION_CATEGORIES).toContain(OPTION_CATEGORY_CONFIG[c].parentCategory);
  });

  it("requirements document: Silk thread, Blue / Green vinyl, Boxy fit, «+» on DTF pass, colour asked first, images on every item", () => {
    const all = [...SEED_OPTIONS, ...SPEC_OPTION_ADDITIONS];
    const en = (c: string) => all.filter((o) => o.category === c).map((o) => o.labelEn);
    expect(en("THREAD_TYPE")).toEqual(expect.arrayContaining(["Silk", "Cotton"]));
    expect(en("VINYL_COLOR")).toEqual(expect.arrayContaining(["Red", "Black", "Blue", "Green"]));
    expect(en("FIT")).toEqual(expect.arrayContaining(["Oversize", "Boxy Fit"]));
    const keys = all.map((o) => `${o.category}|${normalizeOptionLabel(o.labelAr)}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(all.map((o) => `${o.category}|${o.code}`)).size).toBe(all.length);
    for (const c of OPTION_CATEGORIES) expect(OPTION_CATEGORY_CONFIG[c].inlineAdd).toBe(true);
    expect(SERVICE_CONFIG.EMBROIDERY.fields[0]).toMatchObject({ category: "THREAD_COLOR" });
    for (const s of SERVICE_TYPES) expect(SERVICE_CONFIG[s].designs).toBe(true);
  });

  it("normalizes option labels for duplicate detection only", () => {
    expect(normalizeOptionLabel("  أبيض ")).toBe(normalizeOptionLabel("ابيض"));
    expect(normalizeOptionLabel("PUFF")).toBe(normalizeOptionLabel("puff"));
    expect(normalizeOptionLabel("خيط   بوليستر")).toBe("خيط بوليستر");
    expect(normalizeOptionLabel("٦ باس")).toBe("6 باس");
    expect(normalizeOptionLabel("مكرونة")).toBe(normalizeOptionLabel("مكرونه"));
    expect(normalizeOptionLabel("أحمر")).not.toBe(normalizeOptionLabel("أخضر"));
  });

  it("derives the work type of older items only when unambiguous", () => {
    expect(legacyServiceType({ workKind: "PRINT_FOR_OTHERS", variant: "DTF", operations: ["DTF"] })).toBe("DTF");
    expect(legacyServiceType({ workKind: "PRINT_FOR_OTHERS", variant: "OTHER", operations: ["OTHER_PRINT"] })).toBeNull();
    expect(legacyServiceType({ workKind: "DTF_PAPER", variant: "WHITE_80", operations: [] })).toBe("DTF_PAPER");
    expect(legacyServiceType({ workKind: "HEAT_PRESS_FOR_OTHERS", variant: null, operations: [] })).toBe("HEAT_PRESS");
    expect(legacyServiceType({ workKind: null, variant: null, operations: ["SCREEN_PRINT"] })).toBe("SILKSCREEN");
    expect(legacyServiceType({ workKind: null, variant: null, operations: ["DTF", "EMBROIDERY"] })).toBeNull();
    expect(legacyServiceType({ workKind: null, variant: null, operations: [] })).toBeNull();
  });

  it("renders stored specifications from their snapshots (labels as saved)", () => {
    const specs = { v: 1, service: "SILKSCREEN", fields: { ink: { type: "option", value: { id: id(), code: "PLASTISOL", label: "بلاستيزول", labelEn: "Plastisol" } }, colorsCount: { type: "number", value: 3 }, effects: { type: "options", values: [{ id: id(), code: "PUFF", label: "بف", labelEn: "Puff" }] } } };
    expect(specLines(specs)).toEqual([
      { label: "نوع الحبر", value: "بلاستيزول" },
      { label: "عدد الألوان", value: "3" },
      { label: "تأثير الطباعة", value: "بف" },
    ]);
    expect(serviceSummary(specs)).toBe("طباعة سلك سكرين · نوع الحبر: بلاستيزول · عدد الألوان: 3 · تأثير الطباعة: بف");
    expect(specLines(null)).toEqual([]);
    expect(specLines({ v: 2 })).toEqual([]);
  });
});

describe("dynamic item validation (shared by the form and the server)", () => {
  it("GHE: 100×500 + 100×20 + 100×50 = 57,000.00 in exact piasters", () => {
    const groups = [
      { serviceType: "GARMENT", quantity: "100", unitPrice: "500", spec: { productType: id(), fit: id(), fabricType: id(), fabricColor: id() } },
      { serviceType: "EMBROIDERY", quantity: "100", unitPrice: "20", spec: { threadTypes: [id()], threadColors: [id()] } },
      { serviceType: "DTF", quantity: "100", unitPrice: "50", spec: { pass: id() } },
    ];
    const parsed = createOrderSchema.parse({ ...base, groups });
    expect(parsed.totalPrice).toBe(5_700_000n);
    expect(parsed.groups.map((g) => g.unitPrice)).toEqual([50_000n, 2_000n, 5_000n]);
    expect(parsed.groups.map((g) => g.operations)).toEqual([["MANUFACTURING"], ["EMBROIDERY"], ["DTF"]]);
    // The form preview follows the same rule.
    const drafts = groups.map((g) => newItemDraft({ serviceType: g.serviceType as never, quantity: g.quantity, unitPrice: g.unitPrice, unit: "PIECE" }));
    expect(invoicePreviewTotal(drafts)).toBe(5_700_000n);
  });

  it("only asks what the chosen service needs", () => {
    expect(issues([{ serviceType: "DTF", quantity: "10", unitPrice: "5", spec: {} }])).toContain("groups.0.spec.pass");
    expect(issues([{ serviceType: "SUBLIMATION", quantity: "10", unitPrice: "5", spec: {} }])).toEqual([]);
    expect(issues([{ serviceType: "SILKSCREEN", quantity: "10", unitPrice: "5", spec: { ink: id(), effects: [id()] } }])).toContain("groups.0.spec.colorsCount");
    expect(issues([{ serviceType: "DTF", quantity: "10", unitPrice: "5", spec: { pass: "not-an-id" } }])).toContain("groups.0.spec.pass");
    expect(issues([{ serviceType: "DTF", quantity: "10", unitPrice: "5", spec: { pass: id(), fabricType: id() } }])).toContain("groups.0.spec.fabricType");
    const dup = id();
    expect(issues([{ serviceType: "EMBROIDERY", quantity: "10", unitPrice: "5", spec: { threadTypes: [id()], threadColors: [dup, dup] } }])).toContain("groups.0.spec.threadColors");
    // Service items are priced per item, and need a price.
    expect(createOrderSchema.safeParse({ ...base, pricing: "order", totalPrice: "100", groups: [{ serviceType: "DTF", quantity: "1", spec: { pass: id() } }] }).success).toBe(false);
    expect(issues([{ serviceType: "DTF", quantity: "10", spec: { pass: id() } }])).toContain("groups.0.unitPrice");
    // Older items can't carry service-only data.
    expect(issues([{ operations: ["DTF"], placements: [{ optionId: id() }], unitPrice: "1", name: "x", quantity: "1" }])).toContain("groups.0.serviceType");
  });

  it("sizes reconcile with the item quantity; placements only where they apply", () => {
    const dtf = (extra: object) => [{ serviceType: "DTF", quantity: "10", unitPrice: "5", spec: { pass: id() }, ...extra }];
    expect(issues(dtf({ sizes: [{ label: "M", quantity: "4" }, { label: "L", quantity: "5" }] }))).toContain("groups.0.sizes");
    expect(issues(dtf({ sizes: [{ label: "M", quantity: "5" }, { label: "L", quantity: "5" }] }))).toEqual([]);
    const p = id();
    expect(issues(dtf({ placements: [{ optionId: p }, { optionId: p }] }))).toContain("groups.0.placements.1.optionId");
    expect(issues(dtf({ placements: [{ optionId: p, quantity: "11" }] }))).toContain("groups.0.placements.0.quantity");
    expect(issues([{ serviceType: "RAW_MATERIAL", name: "حبر", saleUnit: "KG", quantity: "1.5", unitPrice: "5", placements: [{ optionId: p }] }])).toContain("groups.0.placements");
    expect(issues([{ serviceType: "RAW_MATERIAL", name: "حبر", saleUnit: "KG", quantity: "1.5", unitPrice: "5", sizes: [{ label: "M", quantity: "1" }] }])).toContain("groups.0.sizes");
    expect(issues([{ serviceType: "DTF_PAPER", quantity: "2", unitPrice: "5", fileLengthM: "1", spec: { pass: id() }, upfrontCost: { supplierId: id(), amount: "10" }, placements: [{ optionId: p }] }])).toContain("groups.0.placements");
  });

  it("paper printing: linear meters (length × copies × price) and the inventory material is required", () => {
    const paper = { serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5", spec: { pass: id() } };
    expect(issues([paper])).toContain("groups.0.paperMaterial.productId");
    const supplier = id();
    const parsed = createOrderSchema.parse({ ...base, groups: [{ ...paper, paperMaterial: { productId: id(), supplier: { mode: "existing", id: supplier }, unitCost: "35.50" } }] });
    expect(parsed.totalPrice).toBe(72_000n);
    expect(parsed.groups[0]).toMatchObject({ pricingBasis: "LINEAR_METER", workKind: "DTF_PAPER", linear: { fileLengthMm: 1500, billableLengthMm: 6000 }, paperMaterial: { unitCost: 3_550n, supplier: { mode: "existing", id: supplier } } });
    expect(itemLinePreview(newItemDraft({ serviceType: "DTF_PAPER", quantity: "4", unitPrice: "120", fileLengthM: "1.5" }))).toBe(72_000n);
    // The browser can't switch a paper line to unit pricing.
    expect(createOrderSchema.parse({ ...base, groups: [{ ...paper, workKind: "", paperMaterial: { productId: id() } }] }).groups[0]!.pricingBasis).toBe("LINEAR_METER");
    // A material on a non-paper item is refused.
    expect(issues([{ serviceType: "DTF", quantity: "1", unitPrice: "1", spec: { pass: id() }, paperMaterial: { productId: id() } }])).toContain("groups.0.paperMaterial.productId");
  });

  it("order codes are normalized and limited to safe characters", () => {
    expect(normalizeOrderCode(" ghe 2026 ")).toBe("GHE-2026");
    expect(createOrderSchema.parse({ ...base, code: "ghe/12", groups: [{ serviceType: "DTF", quantity: "1", unitPrice: "1", spec: { pass: id() } }] }).code).toBe("GHE/12");
    expect(createOrderSchema.safeParse({ ...base, code: "<script>", groups: [{ serviceType: "DTF", quantity: "1", unitPrice: "1", spec: { pass: id() } }] }).success).toBe(false);
  });
});

describe("design archive file checks", () => {
  it("accepts images and PDF by their bytes, never SVG/HTML", () => {
    expect(sniffFileType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))?.mime).toBe("image/png");
    expect(sniffFileType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.mime).toBe("image/jpeg");
    expect(sniffFileType(new TextEncoder().encode("RIFF1234WEBPVP8 "))?.mime).toBe("image/webp");
    expect(sniffFileType(new TextEncoder().encode("%PDF-1.7"))?.mime).toBe("application/pdf");
    expect(sniffFileType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffFileType(new TextEncoder().encode("<html><script>"))).toBeNull();
    expect(sniffFileType(new Uint8Array([]))).toBeNull();
  });
});

describe("role templates & new permissions", () => {
  it("templates only use grantable permissions and never grant owner-only money or department access", () => {
    for (const t of ROLE_TEMPLATES) {
      const cfg = ROLE_TEMPLATE_CONFIG[t];
      for (const p of cfg.permissions) expect(STAFF_GRANTABLE).toContain(p);
      // Every dependency is included, so the template works as saved.
      expect(effectiveStaffPermissions(cfg.permissions).length).toBe(cfg.permissions.length);
      expect(cfg.permissions).not.toContain("invoices:edit");
    }
    expect(ROLE_TEMPLATE_CONFIG.TECHNICIAN.permissions).toEqual([]);
    expect(ROLE_TEMPLATE_CONFIG.DEPARTMENT_MANAGER.permissions).not.toContain("orders:view-prices");
    expect(ROLE_TEMPLATE_CONFIG.MANAGER.permissions).not.toContain("finance:view-summary");
    expect(templatesForRole("PARTNER").map((t) => t.key)).toEqual(["PARTNER"]);
    expect(templatesForRole("STAFF").map((t) => t.key)).toEqual(["MANAGER", "DEPARTMENT_MANAGER", "TECHNICIAN", "ACCOUNTANT", "SALES"]);
    for (const p of ["options:add", "options:manage", "invoices:edit", "designs:manage"] as const) {
      expect(PERMISSIONS).toContain(p);
      expect(PERMISSION_INFO[p]).toBeDefined();
    }
    // invoices:edit only works together with editing and prices.
    expect(effectiveStaffPermissions(["invoices:edit"])).toEqual([]);
    expect(effectiveStaffPermissions(["orders:view", "orders:view-prices", "orders:edit", "invoices:edit"])).toContain("invoices:edit");
  });
});
