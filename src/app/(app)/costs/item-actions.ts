"use server";

import { revalidatePath } from "next/cache";
import type { OkResult } from "@/app/(app)/inventory/actions";
import { toActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { consumeMaterial } from "@/server/services/inventory-service";
import { addItemCostAdjustment, closeItemCosts, consumeUnpurchasedMaterial, reopenItemCosts } from "@/server/services/item-cost-service";

/** Item-level cost closing actions (every service re-checks permission, access and period locks). */
async function run(orderId: string, work: () => Promise<unknown>): Promise<OkResult> {
  const failure = await toActionResult(work);
  if (failure) return failure;
  revalidatePath(`/costs/orders/${orderId}`);
  revalidatePath("/costs");
  return { ok: true };
}

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function closeItemAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const suppliers: Record<string, string> = {};
  for (const [k, v] of f.entries()) if (k.startsWith("supplier:") && typeof v === "string" && v) suppliers[k.slice(9)] = v;
  return run(str(f, "orderId"), () => closeItemCosts(prisma, user, { orderId: str(f, "orderId"), orderGroupId: str(f, "orderGroupId"), confirmZero: f.get("confirmZero") === "yes", suppliers }));
}

export async function reopenItemAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(str(f, "orderId"), () => reopenItemCosts(prisma, user, { orderId: str(f, "orderId"), orderGroupId: str(f, "orderGroupId"), reason: str(f, "reason") }));
}

export async function itemAdjustmentAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(str(f, "orderId"), () =>
    addItemCostAdjustment(prisma, user, { idempotencyKey: str(f, "idempotencyKey"), orderId: str(f, "orderId"), orderGroupId: str(f, "orderGroupId"), category: str(f, "category") || "OTHER", amount: str(f, "amount"), description: str(f, "description"), date: str(f, "date") || undefined, supplierId: str(f, "supplierId") || null }),
  );
}

/** Case A (material in stock) or Case B (bought straight for the job from a supplier). */
export async function itemMaterialAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const base = { idempotencyKey: str(f, "idempotencyKey"), orderGroupId: str(f, "orderGroupId"), productId: str(f, "productId"), quantity: str(f, "quantity"), date: str(f, "date") || undefined, notes: str(f, "notes") || undefined };
  return run(str(f, "orderId"), () =>
    f.get("source") === "supplier" ? consumeUnpurchasedMaterial(prisma, user, { ...base, unitCost: str(f, "unitCost"), supplierId: str(f, "supplierId") }) : consumeMaterial(prisma, user, base),
  );
}
