"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { OkResult } from "@/app/(app)/inventory/actions";
import { toActionResult, type ActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import type { RecordDeliveryPayload, RecordReadyPayload, RecordStagePayload } from "@/lib/validations/production";
import {
  recordDeliveryBatch,
  recordProductionExcess,
  recordProductionBatch,
  type DeliveryBatchPayload,
  type ProductionBatchPayload,
  recordDelivery,
  recordReady,
  recordStageProgress,
  voidDelivery,
  voidReady,
  voidStageProgress,
} from "@/server/services/production-service";

const back = (orderId: unknown, saved: string) => `/orders/${String(orderId)}?saved=${saved}#production`;

export async function recordStageAction(payload: RecordStagePayload): Promise<ActionResult> {
  const user = await requireUser();
  const failure = await toActionResult(() => recordStageProgress(prisma, user, payload));
  if (failure) return failure;
  redirect(back(payload.orderId, payload.alsoReady ? "stage-ready" : "stage"));
}

export async function recordReadyAction(payload: RecordReadyPayload): Promise<ActionResult> {
  const user = await requireUser();
  const failure = await toActionResult(() => recordReady(prisma, user, payload));
  if (failure) return failure;
  redirect(back(payload.orderId, "ready"));
}

export async function recordDeliveryAction(payload: RecordDeliveryPayload): Promise<ActionResult> {
  const user = await requireUser();
  const failure = await toActionResult(() => recordDelivery(prisma, user, payload));
  if (failure) return failure;
  redirect(back(payload.orderId, "delivered"));
}

function voidAction(fn: typeof voidStageProgress) {
  return async (formData: FormData) => {
    const user = await requireUser();
    let orderId = "";
    const failure = await toActionResult(async () => {
      orderId = (await fn(prisma, user, { id: formData.get("id"), reason: formData.get("reason") })).orderId;
    });
    return { failure, orderId };
  };
}

export async function voidStageAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const { failure, orderId } = await voidAction(voidStageProgress)(formData);
  if (failure) return failure;
  redirect(back(orderId, "production-voided"));
}

export async function voidReadyAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const { failure, orderId } = await voidAction(voidReady)(formData);
  if (failure) return failure;
  redirect(back(orderId, "production-voided"));
}

export async function voidDeliveryAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const { failure, orderId } = await voidAction(voidDelivery)(formData);
  if (failure) return failure;
  redirect(back(orderId, "delivery-voided"));
}

export type BatchActionResult = ActionResult | { ok: true; rows: number; skipped: { label: string; reason: string }[]; created: boolean };

async function batch(run: () => Promise<{ rows: number; skipped: { label: string; reason: string }[]; created: boolean }>): Promise<BatchActionResult> {
  let out: BatchActionResult | null = null;
  const failure = await toActionResult(async () => {
    const r = await run();
    out = { ok: true, ...r };
  });
  return failure ?? out!;
}

/** «تسجيل إنتاج» for the whole order (full or partial, several items / placements at once). */
export async function recordProductionBatchAction(payload: ProductionBatchPayload): Promise<BatchActionResult> {
  const user = await requireUser();
  return batch(() => recordProductionBatch(prisma, user, payload));
}

/** «تسجيل تسليم» for the whole order (full or partial). */
export async function recordDeliveryBatchAction(payload: DeliveryBatchPayload, departmentId?: string): Promise<BatchActionResult> {
  const user = await requireUser();
  return batch(() => recordDeliveryBatch(prisma, user, payload, departmentId ? { departmentId } : undefined));
}

/** «إنتاج زيادة»: audited overproduction beyond the ordered quantity (production:correct). */
export async function recordExcessAction(_prev: OkResult | null, f: FormData): Promise<OkResult> {
  const user = await requireUser();
  const orderId = String(f.get("orderId") ?? "");
  const failure = await toActionResult(() =>
    recordProductionExcess(prisma, user, {
      idempotencyKey: f.get("idempotencyKey"),
      orderId,
      orderGroupId: f.get("orderGroupId"),
      placementId: f.get("placementId") || undefined,
      quantity: Number(f.get("quantity")),
      date: f.get("date"),
      reason: f.get("reason"),
    }),
  );
  if (failure) return failure;
  revalidatePath(`/orders/${orderId}`);
  return { ok: true };
}
