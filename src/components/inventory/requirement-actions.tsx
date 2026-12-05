"use client";

import { procurementAction } from "@/app/(app)/inventory/actions";
import { ActionForm, Inline, inputClass } from "./action-form";

/** «اطلب شراء» for one open requirement (the quantity still to procure is pre-filled). */
export function RequirementPurchase({ requirementId, productId, size, toProcure, suppliers, defaultSupplierId }: { requirementId: string; productId: string; size: string; toProcure: string; suppliers: { id: string; name: string }[]; defaultSupplierId: string | null }) {
  return (
    <ActionForm action={procurementAction} submitLabel="اطلب شراء" successText="الطلب اتعمل ✓">
      <input type="hidden" name="requirementId" value={requirementId} />
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="size" value={size} />
      <div className="grid gap-2 sm:grid-cols-3">
        <Inline label="المورد">
          <select name="supplierId" defaultValue={defaultSupplierId ?? ""} required className={inputClass}>
            <option value="">اختار</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Inline>
        <Inline label="الكمية">
          <input name="quantity" defaultValue={toProcure} inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
        </Inline>
        <Inline label="سعر الوحدة">
          <input name="unitCost" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
        </Inline>
      </div>
    </ActionForm>
  );
}
