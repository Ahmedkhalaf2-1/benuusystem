"use client";

import { stockAction } from "@/app/(app)/inventory/actions";
import { ActionForm, inputClass } from "./action-form";

/** «إلغاء حركة»: an exact opposite movement with a reason (never deletes the original). */
export function ReverseMovement({ movementId }: { movementId: string }) {
  return (
    <details>
      <summary className="cursor-pointer text-xs font-semibold text-red">إلغاء الحركة</summary>
      <ActionForm action={stockAction} submitLabel="إلغاء الحركة" variant="destructive" confirm="هيتسجل حركة عكسية بنفس الكمية. متأكد؟" className="mt-2">
        <input type="hidden" name="kind" value="reverse" />
        <input type="hidden" name="movementId" value={movementId} />
        <input name="reason" required minLength={3} maxLength={300} placeholder="السبب" aria-label="سبب الإلغاء" className={inputClass} />
      </ActionForm>
    </details>
  );
}
