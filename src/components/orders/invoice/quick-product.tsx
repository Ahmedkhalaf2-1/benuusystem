"use client";

import { useState, useTransition } from "react";
import { Loader2, Plus } from "lucide-react";
import { quickCreateProductAction } from "@/app/(app)/orders/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AVAILABILITY, AVAILABILITY_LABELS } from "@/lib/inventory/config";
import { SALE_UNIT_LABELS } from "@/lib/orders/work-kinds";
import type { ProductOption } from "@/server/services/product-preset-service";

const select = "h-11 w-full rounded-xl border border-input bg-surface px-3 text-base";

/**
 * «+ منتج جديد» (§3.7): adds an inventory product without leaving the order.
 * Stock (if any) is still received from the inventory screen.
 */
export function QuickProduct({ raw, units, sizes, onCreated, materialKind, label = "منتج جديد" }: { raw: boolean; units: string[]; sizes: string[]; onCreated: (p: ProductOption) => void; /** Paper printing material (ورق DTF / فينيل): created already marked as such. */ materialKind?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [unit, setUnit] = useState(units[0] ?? "PIECE");
  const [availability, setAvailability] = useState<string>("MADE_TO_ORDER");
  const [withSizes, setWithSizes] = useState(false);
  const [message, setMessage] = useState<string>();
  const [pending, start] = useTransition();

  if (!open)
    return (
      <button type="button" onClick={() => setOpen(true)} className="mt-2 inline-flex min-h-10 items-center gap-1 rounded-xl border border-dashed border-line px-3 text-sm font-semibold hover:bg-well">
        <Plus className="size-4" aria-hidden="true" /> {label}
      </button>
    );

  const save = () =>
    start(async () => {
      setMessage(undefined);
      const r = await quickCreateProductAction({ name, classification: raw ? "RAW_MATERIAL" : "PRODUCT_FOR_SALE", unit, availability, sizes: withSizes && !raw ? sizes : [], ...(materialKind ? { materialKind } : {}) });
      if ("product" in r) {
        onCreated(r.product);
        setOpen(false);
        setName("");
      } else setMessage(Object.values(r.fieldErrors ?? {})[0]?.[0] ?? r.message ?? "مقدرناش نضيف المنتج");
    });

  return (
    <div className="mt-2 space-y-2 rounded-2xl bg-well p-3" data-testid="quick-product">
      <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={materialKind ? "اسم الخامة (مثلاً ورق DTF 60 سم)" : "اسم المنتج"} aria-label="اسم المنتج الجديد" />
      <div className="grid grid-cols-2 gap-2">
        <select value={availability} onChange={(e) => setAvailability(e.target.value)} className={select} aria-label="طريقة التوفير">
          {AVAILABILITY.map((a) => (
            <option key={a} value={a}>
              {AVAILABILITY_LABELS[a]}
            </option>
          ))}
        </select>
        <select value={unit} onChange={(e) => setUnit(e.target.value)} disabled={units.length === 1} className={`${select} disabled:bg-muted`} aria-label="الوحدة">
          {units.map((u) => (
            <option key={u} value={u}>
              {SALE_UNIT_LABELS[u] ?? u}
            </option>
          ))}
        </select>
      </div>
      {!raw && sizes.length > 0 && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={withSizes} onChange={(e) => setWithSizes(e.target.checked)} className="size-4" />
          بمقاسات ({sizes.join("، ")})
        </label>
      )}
      {message && <p className="text-sm text-destructive">{message}</p>}
      <div className="flex gap-2">
        <Button type="button" onClick={save} disabled={pending || !name.trim()}>
          {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          ضيف المنتج
        </Button>
        <Button type="button" variant="outline" onClick={() => setOpen(false)}>
          إلغاء
        </Button>
      </div>
    </div>
  );
}
