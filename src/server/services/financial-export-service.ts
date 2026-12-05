import { assertPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { EXPENSE_CATEGORY_LABELS } from "@/lib/finance/labels";
import type { Actor } from "./actor";
import { getCustomerStatement } from "./customer-account-service";
import { getBudgetMonth, getDepartmentProfitability } from "./management-accounting-service";
import { getMonthlyClosing } from "./profitability-service";
import { listOverdueReceivables } from "./receivables-alert-service";
import { getExpenseReport } from "./reports-service";
import { getSupplierStatement } from "./supplier-account-service";
import { getLedger } from "./treasury-service";

/**
 * Financial CSV exports (UTF-8 with BOM for Excel). Each needs `finance:export`
 * AND the permission of the report itself — checked by the same service the
 * page uses, so an export can never show a column the page would hide.
 */
export const EXPORTS = ["customer-statement", "supplier-statement", "department-profit", "treasury", "expenses", "order-profit", "overdue", "budget"] as const;
export type ExportKind = (typeof EXPORTS)[number];

function csv(header: string[], rows: (string | number | null | undefined)[][]): string {
  const esc = (v: string | number | null | undefined) => {
    const t = v === null || v === undefined ? "" : String(v);
    const safe = /^[=+\-@]/.test(t) && !/^-?\d/.test(t) ? `'${t}` : t; // no spreadsheet formulas
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return "﻿" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
}

export async function buildFinancialCsv(db: DbClient, actor: Actor, kind: string, p: Record<string, string | undefined>): Promise<{ name: string; body: string }> {
  assertPermission(actor, "finance:export");
  const from = p.from, to = p.to;
  switch (kind as ExportKind) {
    case "customer-statement": {
      const s = await getCustomerStatement(db, actor, p.id ?? "", { from, to });
      if (!s) throw new AppError("NOT_FOUND");
      return {
        name: "customer-statement",
        body: csv(["رقم الأوردر", "الأوردر", "تاريخ الاستلام", "الحالة", "الفاتورة الأصلية", "الفاتورة الحالية", "المحصّل", "المتبقي", "زيادة محتاجة قرار"], s.orders.map((o) => [o.number, o.title, o.receivedDate, o.status, o.originalTotal, o.invoice, o.collected, o.outstanding, o.excess])),
      };
    }
    case "supplier-statement": {
      const s = await getSupplierStatement(db, actor, p.id ?? "", { from, to });
      if (!s) throw new AppError("NOT_FOUND");
      return {
        name: "supplier-statement",
        body: csv(["التاريخ", "النوع", "البيان", "رقم الأوردر", "الكمية", "الوحدة", "سعر الوحدة", "المستحق", "المدفوع", "الباقي", "رصيد دائن"], s.obligations.map((o) => [o.date, o.kind === "purchase" ? "مشتريات مخزن" : "تكلفة أوردر", o.label, o.orderNumber, o.quantity, o.unit, o.unitCost, o.amount, o.paid, o.remaining, o.credit])),
      };
    }
    case "department-profit": {
      if (!from || !to) throw new AppError("VALIDATION_ERROR", "اختار الفترة");
      const r = await getDepartmentProfitability(db, actor, { from, to });
      const rows = r.departments.map((d) => [d.name, d.invoicedRevenue, d.revenue, d.directCosts, d.grossProfit, d.margin, d.directExpenses, d.fixedCosts, d.allocatedExpenses, d.netResult]);
      rows.push(["غير موزع", "", r.unallocated.revenue, `${r.unallocated.directCosts} + عمالة ${r.unallocated.labor}`, "", "", r.unallocated.generalExpenses, r.unallocated.fixedCosts, "", ""]);
      rows.push(["إجمالي الشركة", "", r.company.revenue, r.company.directCosts, r.company.grossProfit, "", r.company.operatingExpenses, r.company.fixedCosts, "", r.company.netResult]);
      return { name: "department-profit", body: csv(["القسم", "المفوتر", "الإيراد المعترف به", "التكاليف المباشرة", "مجمل الربح", "هامش %", "مصاريف القسم", "تكاليف ثابتة", "مصاريف عامة موزعة", "صافي النتيجة"], rows) };
    }
    case "treasury": {
      if (!from || !to) throw new AppError("VALIDATION_ERROR", "اختار الفترة");
      const l = await getLedger(db, actor, { accountId: p.accountId ?? null, from, to });
      return { name: "treasury", body: csv(["التاريخ", "الحساب", "البيان", "داخل", "خارج", "الرصيد"], l.rows.map((r) => [r.date, r.accountName, r.reference, r.moneyIn, r.moneyOut, r.balance])) };
    }
    case "expenses": {
      if (!from || !to) throw new AppError("VALIDATION_ERROR", "اختار الفترة");
      const r = await getExpenseReport(db, actor, { from, to });
      return { name: "expenses", body: csv(["البند", "المتسجل", "عدد", "اتدفع", "النسبة %"], r.categories.map((c) => [EXPENSE_CATEGORY_LABELS[c.category as keyof typeof EXPENSE_CATEGORY_LABELS] ?? c.category, c.incurred, c.count, c.paid, c.share])) };
    }
    case "order-profit": {
      const month = p.month ?? "";
      const m = await getMonthlyClosing(db, actor, { month, basis: "DELIVERY" });
      return {
        name: `order-profit-${month}`,
        body: csv(["رقم الأوردر", "العميل", "الإيراد", "التكاليف المباشرة", "مجمل الربح", "هامش %", "نهائي؟"], m.orders.map((o) => [o.number, o.customerName, o.revenue, o.directCosts, o.grossProfit, o.margin, o.provisional ? "مبدئي" : "نهائي"])),
      };
    }
    case "overdue": {
      const rows = await listOverdueReceivables(db, actor);
      return { name: "overdue", body: csv(["رقم الأوردر", "العميل", "تاريخ التسليم الكامل", "أيام التأخير", "الإجمالي", "المحصّل", "المتبقي"], rows.map((r) => [r.number, r.customerName, r.fullDeliveryDate, r.daysSinceDelivery, r.total, r.collected, r.remaining])) };
    }
    case "budget": {
      const b = await getBudgetMonth(db, actor, p.month ?? "");
      return { name: `budget-${b.month}`, body: csv(["البند", "القسم", "المخطط", "الفعلي", "اتدفع", "لسه متدفعش", "الفرق"], b.rows.map((r) => [r.category, r.departmentName ?? "عام", r.budget, r.actual, r.paid, r.unpaid, r.variance])) };
    }
    default:
      throw new AppError("NOT_FOUND");
  }
}

