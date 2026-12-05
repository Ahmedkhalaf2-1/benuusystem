"use client";

import { cancelProcurementAction, stockAction } from "@/app/(app)/inventory/actions";
import { todayDateString } from "@/lib/dates";
import { ActionForm, Inline, inputClass } from "./action-form";

export function ReceivePurchase({ procurementId, productId, remaining }: { procurementId: string; productId: string; remaining: string }) {
  return (
    <ActionForm action={stockAction} submitLabel="استلام" successText="اتستلم ✓">
      <input type="hidden" name="kind" value="receive" />
      <input type="hidden" name="procurementId" value={procurementId} />
      <input type="hidden" name="productId" value={productId} />
      <div className="grid gap-2 sm:grid-cols-2">
        <Inline label="الكمية المستلمة">
          <input name="quantity" defaultValue={remaining} inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
        </Inline>
        <Inline label="التاريخ">
          <input type="date" name="date" defaultValue={todayDateString()} max={todayDateString()} className={inputClass} />
        </Inline>
      </div>
    </ActionForm>
  );
}

export function CancelPurchase({ procurementId }: { procurementId: string }) {
  return (
    <ActionForm action={cancelProcurementAction} submitLabel="إلغاء الباقي" variant="destructive" confirm="الكمية اللي اتستلمت هتفضل مستلمة ومستحقة للمورد. تلغي الباقي؟">
      <input type="hidden" name="procurementId" value={procurementId} />
      <input name="reason" required minLength={3} placeholder="السبب" aria-label="سبب الإلغاء" className={inputClass} />
    </ActionForm>
  );
}
