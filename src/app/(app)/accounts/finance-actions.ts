"use server";

import { revalidatePath } from "next/cache";
import { toActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import type { OkResult } from "@/app/(app)/inventory/actions";
import { confirmNotDuplicate, setSharedCostAllocation } from "@/server/services/cost-closing-service";
import { collectCustomerPayment, recordCustomerCredit, voidCustomerCredit, voidCustomerReceipt } from "@/server/services/customer-account-service";
import { backfillInventoryCosts } from "@/server/services/inventory-cost-posting";
import { allocateExpense, saveBudgetLine, setAllocationPolicy } from "@/server/services/management-accounting-service";
import { closePeriod, reopenPeriod } from "@/server/services/profitability-service";
import { paySupplier, applySupplierCredit, voidSupplierPayment } from "@/server/services/supplier-account-service";

/** Phase 3 financial actions. Every service re-checks permissions, locks and period closes. */

async function run(work: () => Promise<unknown>, paths: string[]): Promise<OkResult> {
  const failure = await toActionResult(work);
  if (failure) return failure;
  for (const p of paths) revalidatePath(p);
  return { ok: true };
}

const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v : undefined;
};

/** Collects "<prefix><id>" amount fields into [{id, amount}] (empty / zero skipped). */
function amounts(f: FormData, prefix: string) {
  const out: { id: string; amount: string }[] = [];
  for (const [k, v] of f.entries()) {
    if (!k.startsWith(prefix) || typeof v !== "string") continue;
    const amount = v.trim();
    if (amount === "" || /^0+([.,]0+)?$/.test(amount)) continue;
    out.push({ id: k.slice(prefix.length), amount });
  }
  return out;
}

// ─── Customers ───

export async function collectPaymentAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const customerId = str(f, "customerId") ?? "";
  return run(
    () =>
      collectCustomerPayment(prisma, user, {
        customerId,
        idempotencyKey: str(f, "idempotencyKey"),
        amount: str(f, "amount"),
        paidAt: str(f, "paidAt"),
        method: str(f, "method"),
        accountId: str(f, "accountId"),
        reference: str(f, "reference"),
        attachmentId: str(f, "attachmentId"),
        notes: str(f, "notes"),
        allocations: amounts(f, "alloc_").map((a) => ({ orderId: a.id, amount: a.amount })),
        keepRemainderAsCredit: f.get("keepRemainderAsCredit") === "on",
      }),
    [`/customers/${customerId}`, `/customers/${customerId}/account`],
  );
}

export async function customerCreditAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const customerId = str(f, "customerId") ?? "";
  return run(
    () =>
      recordCustomerCredit(prisma, user, {
        customerId,
        idempotencyKey: str(f, "idempotencyKey"),
        action: str(f, "action"),
        orderId: str(f, "orderId"),
        amount: str(f, "amount"),
        date: str(f, "date"),
        method: str(f, "method") || undefined,
        accountId: str(f, "accountId"),
        reference: str(f, "reference"),
        attachmentId: str(f, "attachmentId"),
        reason: str(f, "reason"),
      }),
    [`/customers/${customerId}/account`],
  );
}

export async function voidReceiptAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => voidCustomerReceipt(prisma, user, { id: str(f, "id"), reason: str(f, "reason") }), [`/customers/${str(f, "customerId")}/account`]);
}

export async function voidCustomerCreditAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => voidCustomerCredit(prisma, user, { id: str(f, "id"), reason: str(f, "reason") }), [`/customers/${str(f, "customerId")}/account`]);
}

// ─── Suppliers ───

export async function paySupplierAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const supplierId = str(f, "supplierId") ?? "";
  return run(
    () =>
      paySupplier(prisma, user, {
        supplierId,
        idempotencyKey: str(f, "idempotencyKey"),
        amount: str(f, "amount"),
        paidAt: str(f, "paidAt"),
        method: str(f, "method"),
        accountId: str(f, "accountId"),
        reference: str(f, "reference"),
        attachmentId: str(f, "attachmentId"),
        notes: str(f, "notes"),
        // No allocation typed («دفع دفعة») → the service allocates oldest first.
        allocations: (() => {
          const list = amounts(f, "alloc_").map((a) => {
            const [kind, id] = a.id.split(":");
            return { target: { kind, id }, amount: a.amount };
          });
          return list.length > 0 ? list : undefined;
        })(),
      }),
    [`/suppliers/${supplierId}`, `/suppliers/${supplierId}/account`, "/suppliers", "/treasury"],
  );
}

export async function supplierCreditAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const supplierId = str(f, "supplierId") ?? "";
  const ref = (k: string) => {
    const v = str(f, k);
    if (!v) return undefined;
    const [kind, id] = v.split(":");
    return { kind, id };
  };
  return run(
    () =>
      applySupplierCredit(prisma, user, {
        supplierId,
        idempotencyKey: str(f, "idempotencyKey"),
        kind: str(f, "kind"),
        source: ref("source"),
        target: ref("target"),
        amount: str(f, "amount"),
        date: str(f, "date"),
        method: str(f, "method") || undefined,
        accountId: str(f, "accountId"),
        reference: str(f, "reference"),
        reason: str(f, "reason"),
      }),
    [`/suppliers/${supplierId}/account`],
  );
}

export async function voidSupplierPaymentAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => voidSupplierPayment(prisma, user, { id: str(f, "id"), reason: str(f, "reason") }), [`/suppliers/${str(f, "supplierId")}/account`]);
}

// ─── Costs ───

export async function allocateSharedCostAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const manual = Object.fromEntries(amounts(f, "share_").map((a) => [a.id, a.amount]));
  return run(() => setSharedCostAllocation(prisma, user, { costId: str(f, "costId"), method: str(f, "method"), manual }), [`/costs/orders/${str(f, "orderId")}`]);
}

export async function confirmNotDuplicateAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => confirmNotDuplicate(prisma, user, { costId: str(f, "costId"), reason: str(f, "reason") }), [`/costs/orders/${str(f, "orderId")}`]);
}

export async function backfillInventoryCostsAction(): Promise<OkResult> {
  const user = await requireUser();
  return run(() => backfillInventoryCosts(prisma, user), ["/accounts/close"]);
}

// ─── Expenses, allocation, budget ───

export async function allocateExpenseAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const percents = Object.fromEntries(amounts(f, "pct_").map((a) => [a.id, a.amount]));
  const manual = Object.fromEntries(amounts(f, "manual_").map((a) => [a.id, a.amount]));
  return run(() => allocateExpense(prisma, user, { expenseId: str(f, "expenseId"), method: str(f, "method"), percents: Object.keys(percents).length ? percents : undefined, manual }), ["/accounts/departments"]);
}

export async function allocationPolicyAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const percents = Object.fromEntries(amounts(f, "pct_").map((a) => [a.id, a.amount]));
  return run(() => setAllocationPolicy(prisma, user, { method: str(f, "method"), percents }), ["/accounts/departments"]);
}

export async function budgetLineAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(
    () => saveBudgetLine(prisma, user, { month: str(f, "month"), categoryId: str(f, "categoryId"), departmentId: str(f, "departmentId"), description: str(f, "description") ?? "", amount: str(f, "amount") ?? "", notes: str(f, "notes") }),
    ["/accounts/budget"],
  );
}

// ─── Period close ───

export async function closePeriodAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => closePeriod(prisma, user, { month: str(f, "month"), expectedVersion: Number(str(f, "expectedVersion") ?? "0"), acceptProvisional: f.get("acceptProvisional") === "on", reason: str(f, "reason") }), ["/accounts/close", "/accounts/monthly"]);
}

export async function reopenPeriodAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => reopenPeriod(prisma, user, { month: str(f, "month"), expectedVersion: Number(str(f, "expectedVersion") ?? "0"), reason: str(f, "reason") }), ["/accounts/close", "/accounts/monthly"]);
}
