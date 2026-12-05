import { describe, expect, it } from "vitest";
import { ROLE_TEMPLATE_CONFIG } from "@/lib/auth/role-templates";
import { decimalToMilli, formatStock, milliToString, parseUnitQuantity } from "@/lib/inventory/config";
import { SERVICE_TYPES } from "@/lib/orders/services";
import { WORKFLOW_DEFAULTS } from "@/lib/production/workflow-defaults";
import { cost4FromDecimal, cost4ToDecimal, lineCostCents } from "@/server/services/inventory-service";

describe("inventory quantities & costs (exact arithmetic)", () => {
  it("decimal units take up to 3 decimals; counted units whole numbers only", () => {
    expect(parseUnitQuantity("2.75", "METER")).toBe(2750n);
    expect(parseUnitQuantity("٢٫٥", "KG")).toBe(2500n);
    expect(parseUnitQuantity("1.2345", "LITER")).toBeNull();
    expect(parseUnitQuantity("3", "PIECE")).toBe(3000n);
    expect(parseUnitQuantity("3.5", "PIECE")).toBeNull();
    expect(parseUnitQuantity("0", "METER")).toBeNull();
    expect(parseUnitQuantity("-2", "METER")).toBeNull();
    expect(parseUnitQuantity("-2", "METER", { signed: true })).toBe(-2000n);
    expect(milliToString(-1500n)).toBe("-1.5");
    expect(decimalToMilli("-30.000")).toBe(-30000n);
    expect(formatStock(1234500n, "METER")).toBe("1,234.5 متر");
  });

  it("costs: 4-decimal unit costs, half-up to the piaster", () => {
    expect(cost4FromDecimal("12.3456")).toBe(123456n);
    expect(cost4ToDecimal(150000n)).toBe("15.0000");
    expect(lineCostCents(-30000n, 120000n)).toBe(36000n); // 30 × 12.00 = 360.00
    expect(lineCostCents(10500n, 350000n)).toBe(36750n); // 10.5 × 35 = 367.50
    expect(lineCostCents(1n, 50000n)).toBe(1n); // 0.001 × 5 = 0.005 EGP = 0.5 piaster → 1 (half-up)
    expect(lineCostCents(1n, 5000n)).toBe(0n); // 0.0005 EGP = 0.05 piaster → 0
  });
});

describe("production workflow defaults", () => {
  it("has a template for every service with the required stages in order", () => {
    expect(Object.keys(WORKFLOW_DEFAULTS).sort()).toEqual([...SERVICE_TYPES].sort());
    const codes = (s: keyof typeof WORKFLOW_DEFAULTS) => WORKFLOW_DEFAULTS[s].stages.filter((x) => x.active !== false).map((x) => x.code);
    expect(codes("GARMENT")).toEqual(["FABRIC_PURCHASING", "PATTERN_SELECTION", "MEASUREMENTS", "CUTTING", "TRANSFER"]);
    expect(codes("EMBROIDERY")).toEqual(["THREAD_PREP", "FILM_PREP", "WORK_PREP", "PRODUCTION_STARTED", "PRODUCTION_COMPLETED"]);
    expect(codes("DTF")).toEqual(["DESIGN_PREP", "FILE_PREP", "PAPER_PRINTING", "CUTTING", "HEAT_PRESS_PREP", "PRESSING", "PRODUCTION_REGISTRATION"]);
    expect(codes("SILKSCREEN")).toEqual(["FILM_PREP", "INK_TYPE", "INK_COLOR", "SCREEN_PREP", "PRODUCTION_STARTED", "PRODUCTION_COMPLETED", "PRODUCTION_REGISTRATION"]);
    expect(codes("VINYL")).toEqual(["MATERIAL_PREP", "VINYL_TYPE", "COLOR", "DESIGN_PREP", "CUTTING", "APPLICATION", "PRODUCTION_REGISTRATION"]);
    expect(codes("DTF_PAPER")).toContain("CONSUMPTION");
    // Transfer only for garments going to decoration; optional extra garment stages offered inactive.
    expect(WORKFLOW_DEFAULTS.GARMENT.stages.find((s) => s.code === "TRANSFER")!.onlyWithDependents).toBe(true);
    expect(WORKFLOW_DEFAULTS.GARMENT.stages.filter((s) => s.active === false).map((s) => s.code)).toEqual(["SEWING", "FINISHING", "QUALITY", "FINAL_PREP"]);
    // POS uses a fulfilment flow, not manufacturing stages.
    expect(codes("READY_PRODUCT")).toEqual(["PREPARE", "PACKED"]);
  });

  it("role templates never grant inventory costs to floor roles", () => {
    for (const t of ["TECHNICIAN", "DEPARTMENT_MANAGER", "SALES", "MANAGER"] as const) expect(ROLE_TEMPLATE_CONFIG[t].permissions).not.toContain("inventory:view-costs");
    expect(ROLE_TEMPLATE_CONFIG.TECHNICIAN.permissions).toEqual([]);
  });
});
