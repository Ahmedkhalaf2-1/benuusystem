"use client";

import { useActionState, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { newRequestId } from "@/lib/request-id";
import { createProductAction, updateProductAction } from "@/app/(app)/inventory/actions";
import { Field, FormMessage } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AVAILABILITY, AVAILABILITY_LABELS, CLASSIFICATION_LABELS, CLASSIFICATIONS, MATERIAL_KIND_LABELS, MATERIAL_KINDS } from "@/lib/inventory/config";
import { SALE_UNITS } from "@/lib/orders/work-kinds";
import { inputClass } from "./action-form";

export type ProductFormValues = {
  id?: string;
  name: string;
  classification: string;
  category: string | null;
  unit: string;
  availability: string;
  sizes: string[];
  minStock: string | null;
  defaultSupplierId: string | null;
  materialKind: string | null;
  notes: string | null;
  isActive: boolean;
  warehouseId?: string | null;
  departmentId?: string | null;
  variant?: string | null;
};

type Ref = { id: string; name: string };

/** Add / edit an inventory product (the one product catalog). */
export function ProductForm({
  initial,
  sizeOptions,
  suppliers,
  warehouses = [],
  departments = [],
  defaultWarehouseId,
  canAddSize = false,
}: {
  initial?: ProductFormValues;
  sizeOptions: string[];
  suppliers: Ref[];
  warehouses?: (Ref & { departmentId: string | null })[];
  departments?: Ref[];
  defaultWarehouseId?: string;
  canAddSize?: boolean;
}) {
  const [state, action, pending] = useActionState(initial?.id ? updateProductAction : createProductAction, null);
  const [requestId] = useState(newRequestId);
  const [sizes, setSizes] = useState(sizeOptions);
  const [newSize, setNewSize] = useState("");
  const [sizeError, setSizeError] = useState<string>();
  async function addSize() {
    const label = newSize.trim();
    if (!label) return;
    setSizeError(undefined);
    try {
      const res = await fetch("/api/options", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ category: "SIZE", labelAr: label }) });
      const body = (await res.json()) as { ok: boolean; data?: { option: { labelAr: string } }; error?: { message: string; fieldErrors?: Record<string, string[]> } };
      if (!body.ok || !body.data) return setSizeError(body.error?.fieldErrors?.labelAr?.[0] ?? body.error?.message ?? "مقدرناش نضيف المقاس");
      const added = body.data.option.labelAr;
      setSizes((l) => (l.includes(added) ? l : [...l, added]));
      setNewSize("");
    } catch {
      setSizeError("مفيش اتصال — حاول تاني");
    }
  }
  const startWarehouse = initial?.warehouseId ?? defaultWarehouseId ?? warehouses[0]?.id ?? "";
  const fe = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const v = initial ?? { name: "", classification: "RAW_MATERIAL", category: null, unit: "PIECE", availability: "STOCK", sizes: [], minStock: null, defaultSupplierId: null, materialKind: null, notes: null, isActive: true };
  return (
    <form action={action} className="space-y-4 rounded-2xl border border-line bg-surface p-4 sm:p-5">
      {initial?.id && <input type="hidden" name="productId" value={initial.id} />}
      {!initial?.id && <input type="hidden" name="idempotencyKey" value={requestId} />}
      {warehouses.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="المخزن" htmlFor="warehouseId" error={fe.warehouseId?.[0]}>
            <select id="warehouseId" name="warehouseId" defaultValue={startWarehouse} className={inputClass}>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="القسم" htmlFor="departmentId" optional hint="فاضي = قسم المخزن" error={fe.departmentId?.[0]}>
            <select id="departmentId" name="departmentId" defaultValue={initial?.departmentId ?? ""} className={inputClass}>
              <option value="">—</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="اللون أو النوع" htmlFor="variant" optional error={fe.variant?.[0]}>
            <Input id="variant" name="variant" defaultValue={initial?.variant ?? ""} maxLength={60} placeholder="مثال: كحلي" />
          </Field>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="اسم المنتج" htmlFor="name" error={fe.name?.[0]}>
          <Input id="name" name="name" defaultValue={v.name} required maxLength={80} />
        </Field>
        <Field label="الفئة" htmlFor="category" optional hint="مثال: خامات طباعة، ملابس، جرابات / كوفرات">
          <Input id="category" name="category" defaultValue={v.category ?? ""} maxLength={60} />
        </Field>
        <Field label="التصنيف" htmlFor="classification" error={fe.classification?.[0]}>
          <select id="classification" name="classification" defaultValue={v.classification} className={inputClass}>
            {CLASSIFICATIONS.map((c) => (
              <option key={c} value={c}>
                {CLASSIFICATION_LABELS[c]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="الوحدة" htmlFor="unit" error={fe.unit?.[0]} hint="متر/كيلو/لتر بكسور — القطعة والرول بأرقام صحيحة">
          <select id="unit" name="unit" defaultValue={v.unit} className={inputClass}>
            {SALE_UNITS.map((u) => (
              <option key={u.code} value={u.code}>
                {u.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="طريقة التوفير" htmlFor="availability" error={fe.availability?.[0]}>
          <select id="availability" name="availability" defaultValue={v.availability} className={inputClass}>
            {AVAILABILITY.map((a) => (
              <option key={a} value={a}>
                {AVAILABILITY_LABELS[a]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="الحد الأدنى للمخزون" htmlFor="minStock" optional error={fe.minStock?.[0]}>
          <Input id="minStock" name="minStock" defaultValue={v.minStock ?? ""} inputMode="decimal" dir="ltr" className="text-left" />
        </Field>
        <Field label="المورد المعتاد" htmlFor="defaultSupplierId" optional error={fe.defaultSupplierId?.[0]}>
          <select id="defaultSupplierId" name="defaultSupplierId" defaultValue={v.defaultSupplierId ?? ""} className={inputClass}>
            <option value="">—</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="خامة ورق طباعة" htmlFor="materialKind" optional hint="للخامات اللي بتطبع عليها أوردرات الورق ومتابعة DTF" error={fe.materialKind?.[0]}>
          <select id="materialKind" name="materialKind" defaultValue={v.materialKind ?? ""} className={inputClass}>
            <option value="">لا</option>
            {MATERIAL_KINDS.map((k) => (
              <option key={k} value={k}>
                {MATERIAL_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <fieldset data-error={fe.sizes ? "true" : undefined}>
        <legend className="mb-2 text-sm font-semibold">المقاسات <span className="text-xs font-normal text-muted-foreground">(لو المنتج بيتخزن بالمقاس)</span></legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {sizes.map((s) => (
            <label key={s} className="flex items-center gap-2 text-sm" dir="ltr">
              <input type="checkbox" name="sizes" value={s} defaultChecked={v.sizes.includes(s)} className="size-4" />
              {s}
            </label>
          ))}
        </div>
        {canAddSize && (
          <div className="mt-2 flex items-center gap-2">
            <Input value={newSize} onChange={(e) => setNewSize(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void addSize())} placeholder="مقاس جديد (مثال: 3XL)" aria-label="مقاس جديد" className="h-10 max-w-48" dir="ltr" />
            <button type="button" onClick={() => void addSize()} className="inline-flex h-10 items-center gap-1 rounded-xl bg-well px-3 text-sm font-semibold" aria-label="إضافة مقاس">
              <Plus className="size-4" aria-hidden="true" />
              مقاس
            </button>
          </div>
        )}
        {sizeError && <p className="mt-1 text-sm text-destructive">{sizeError}</p>}
        {fe.sizes && <p className="mt-1 text-sm text-destructive">{fe.sizes[0]}</p>}
      </fieldset>
      {!initial?.id && warehouses.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="الكمية الافتتاحية" htmlFor="openingQuantity" optional hint="بتتسجل حركة «رصيد افتتاحي» (منتج من غير مقاسات)" error={fe.openingQuantity?.[0]}>
            <Input id="openingQuantity" name="openingQuantity" inputMode="decimal" dir="ltr" className="text-left" />
          </Field>
          <Field label="تكلفة الوحدة الافتتاحية" htmlFor="openingUnitCost" optional error={fe.openingUnitCost?.[0]}>
            <Input id="openingUnitCost" name="openingUnitCost" inputMode="decimal" dir="ltr" className="text-left" />
          </Field>
        </div>
      )}
      <Field label="ملاحظات" htmlFor="notes" optional>
        <Input id="notes" name="notes" defaultValue={v.notes ?? ""} maxLength={500} />
      </Field>
      {initial?.id && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="isActive" value="yes" defaultChecked={v.isActive} className="size-4" />
          {/* Sent only when the box is unticked (FormData.get returns the first value). */}
          <input type="hidden" name="isActive" value="no" />
          نشط (بيظهر في الأوردرات)
        </label>
      )}
      <Button type="submit" disabled={pending}>
        {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
        {initial?.id ? "حفظ" : "إضافة المنتج"}
      </Button>
      {state && "ok" in state && state.ok && <p className="text-sm font-semibold text-success-ink">اتحفظ ✓</p>}
      <FormMessage message={state && !state.ok && !state.fieldErrors ? state.message : undefined} />
    </form>
  );
}
