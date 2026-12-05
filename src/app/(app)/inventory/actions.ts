"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { toActionResult, type ActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import {
  cancelProcurement,
  consumeMaterial,
  createProcurement,
  createProduct,
  receivePurchase,
  recordAdjustment,
  recordOpeningBalance,
  recordReturn,
  reverseMovement,
  updateProduct,
} from "@/server/services/inventory-service";
import { recordHandover, recordPlacementHandover, recordShortage } from "@/server/services/production-flow-service";
import { changeStage, saveTemplate } from "@/server/services/workflow-service";

/** Inventory & production actions. Every service re-checks permissions and scope. */

export type OkResult = ActionResult | { ok: true };

async function run(work: () => Promise<unknown>, paths: string[]): Promise<OkResult> {
  const failure = await toActionResult(work);
  if (failure) return failure;
  for (const p of paths) revalidatePath(p);
  return { ok: true };
}

function productPayload(f: FormData) {
  return {
    name: f.get("name"),
    classification: f.get("classification"),
    category: f.get("category"),
    unit: f.get("unit"),
    availability: f.get("availability"),
    sizes: f.getAll("sizes").map(String),
    minStock: f.get("minStock"),
    defaultSupplierId: f.get("defaultSupplierId") || null,
    materialKind: f.get("materialKind") || null,
    notes: f.get("notes"),
    isActive: f.get("isActive") !== "no",
  };
}

export async function createProductAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  let id = "";
  const failure = await toActionResult(async () => {
    id = (await createProduct(prisma, user, productPayload(f))).productId;
  });
  if (failure) return failure;
  redirect(`/inventory/${id}?saved=created`);
}

export async function updateProductAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const id = String(f.get("productId") ?? "");
  return run(() => updateProduct(prisma, user, id, productPayload(f)), [`/inventory/${id}`, "/inventory"]);
}

/** One form for the stock actions of a product page (kind decides the service). */
export async function stockAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const kind = String(f.get("kind") ?? "");
  const productId = String(f.get("productId") ?? "");
  const common = { idempotencyKey: f.get("idempotencyKey"), productId, size: f.get("size") ?? "", quantity: f.get("quantity"), date: f.get("date") || undefined, notes: f.get("notes") || undefined };
  const paths = [`/inventory/${productId}`, "/inventory", "/inventory/movements", "/inventory/requirements", "/inventory/purchases"];
  switch (kind) {
    case "opening":
      return run(() => recordOpeningBalance(prisma, user, { ...common, unitCost: f.get("unitCost") || undefined }), paths);
    case "adjust":
      return run(() => recordAdjustment(prisma, user, { ...common, reason: f.get("reason") }), paths);
    case "return":
      return run(() => recordReturn(prisma, user, { ...common, direction: f.get("direction"), procurementId: f.get("procurementId") || undefined, reason: f.get("reason") }), paths);
    case "receive":
      return run(() => receivePurchase(prisma, user, { ...common, procurementId: f.get("procurementId") || undefined, supplierId: f.get("supplierId") || undefined, unitCost: f.get("unitCost") || undefined }), paths);
    case "reverse":
      return run(() => reverseMovement(prisma, user, { idempotencyKey: f.get("idempotencyKey"), movementId: f.get("movementId"), reason: f.get("reason") }), paths);
    default:
      return { ok: false, message: "العملية مش معروفة" };
  }
}

export async function procurementAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(
    () => createProcurement(prisma, user, { idempotencyKey: f.get("idempotencyKey"), productId: f.get("productId"), size: f.get("size") ?? "", supplierId: f.get("supplierId"), requirementId: f.get("requirementId") || undefined, quantity: f.get("quantity"), unitCost: f.get("unitCost"), notes: f.get("notes") || undefined }),
    ["/inventory/requirements", "/inventory/purchases"],
  );
}

export async function cancelProcurementAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  return run(() => cancelProcurement(prisma, user, { procurementId: f.get("procurementId"), reason: f.get("reason") }), ["/inventory/purchases", "/inventory/requirements"]);
}

/** «تسجيل خامة» on an order item (order page, or a department view with `departmentId`). */
export async function consumeAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  const departmentId = String(f.get("departmentId") ?? "");
  return run(
    () => consumeMaterial(prisma, user, { idempotencyKey: f.get("idempotencyKey"), orderGroupId: f.get("orderGroupId"), productId: f.get("productId"), size: f.get("size") ?? "", quantity: f.get("quantity"), date: f.get("date") || undefined, notes: f.get("notes") || undefined }, departmentId ? { departmentId } : undefined),
    [`/orders/${orderId}`, ...(departmentId ? [`/departments/${departmentId}/orders/${orderId}`] : [])],
  );
}

export async function stageAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  const departmentId = String(f.get("departmentId") ?? "");
  return run(
    () =>
      changeStage(
        prisma,
        user,
        { stageId: f.get("stageId"), action: f.get("action"), expectedVersion: Number(f.get("expectedVersion")), notes: f.get("notes") || undefined, attachmentIds: f.getAll("attachmentIds").map(String).filter(Boolean) },
        departmentId ? { departmentId } : undefined,
      ),
    [`/orders/${orderId}`, ...(departmentId ? [`/departments/${departmentId}/orders/${orderId}`] : [])],
  );
}

export async function handoverAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  const departmentId = String(f.get("departmentId") ?? "");
  return run(
    () => recordHandover(prisma, user, { idempotencyKey: f.get("idempotencyKey"), dependentGroupId: f.get("dependentGroupId"), sourceSizeId: f.get("sourceSizeId") || undefined, quantity: f.get("quantity"), date: f.get("date") || undefined, notes: f.get("notes") || undefined }, departmentId ? { departmentId } : undefined),
    [`/orders/${orderId}`, ...(departmentId ? [`/departments/${departmentId}/orders/${orderId}`] : [])],
  );
}

export async function shortageAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  return run(
    () => recordShortage(prisma, user, { orderGroupId: f.get("orderGroupId"), orderGroupSizeId: f.get("orderGroupSizeId") || undefined, placementId: f.get("placementId") || undefined, quantity: f.get("quantity"), reason: f.get("reason") }),
    [`/orders/${orderId}`],
  );
}

export async function saveTemplateAction(payload: unknown): Promise<OkResult> {
  const user = await requireUser();
  return run(() => saveTemplate(prisma, user, payload), ["/settings/workflows"]);
}

/** «تسليم شغل مكان» (internal placement delivery — never a customer delivery). */
export async function placementHandoverAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  const departmentId = String(f.get("departmentId") ?? "");
  return run(
    () =>
      recordPlacementHandover(
        prisma,
        user,
        { idempotencyKey: f.get("idempotencyKey"), orderGroupId: f.get("orderGroupId"), placementId: f.get("placementId"), orderGroupSizeId: f.get("orderGroupSizeId") || undefined, quantity: f.get("quantity"), date: f.get("date") || undefined, notes: f.get("notes") || undefined },
        departmentId ? { departmentId } : undefined,
      ),
    [`/orders/${orderId}`, ...(departmentId ? [`/departments/${departmentId}/orders/${orderId}`] : [])],
  );
}
