"use client";

import { procurementAction, stockAction } from "@/app/(app)/inventory/actions";
import { todayDateString } from "@/lib/dates";
import { ActionForm, Inline, inputClass } from "./action-form";

type Props = {
  productId: string;
  unitLabel: string;
  sizes: string[];
  suppliers: { id: string; name: string }[];
  openPurchases: { id: string; label: string }[];
  can: { receive: boolean; adjust: boolean; procure: boolean; opening: boolean };
};

function SizeSelect({ sizes }: { sizes: string[] }) {
  if (sizes.length === 0) return <input type="hidden" name="size" value="" />;
  return (
    <Inline label="المقاس">
      <select name="size" className={inputClass} required>
        {sizes.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    </Inline>
  );
}

/**
 * Stock actions of one product, each a separate small form (progressive:
 * opened one at a time). Every action is a ledger movement with who / when /
 * why — balances are never typed directly.
 */
export function StockActions({ productId, unitLabel, sizes, suppliers, openPurchases, can }: Props) {
  const qty = (label = `الكمية (${unitLabel})`) => (
    <Inline label={label}>
      <input name="quantity" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
    </Inline>
  );
  const date = (
    <Inline label="التاريخ">
      <input type="date" name="date" defaultValue={todayDateString()} max={todayDateString()} className={inputClass} />
    </Inline>
  );
  const section = (title: string, body: React.ReactNode, open = false) => (
    <details className="rounded-2xl border border-line bg-surface" open={open}>
      <summary className="flex min-h-12 cursor-pointer list-none items-center px-4 font-semibold [&::-webkit-details-marker]:hidden">{title}</summary>
      <div className="px-4 pb-4">{body}</div>
    </details>
  );
  return (
    <div className="space-y-2" data-testid="stock-actions">
      {can.receive &&
        section(
          "استلام مشتريات",
          <ActionForm action={stockAction} submitLabel="استلام">
            <input type="hidden" name="kind" value="receive" />
            <input type="hidden" name="productId" value={productId} />
            <Inline label="على طلب شراء" hint="أو سيبه فاضي واختار المورد والسعر (شراء مباشر)">
              <select name="procurementId" className={inputClass}>
                <option value="">شراء مباشر</option>
                {openPurchases.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Inline>
            <SizeSelect sizes={sizes} />
            <div className="grid gap-3 sm:grid-cols-2">
              <Inline label="المورد (شراء مباشر)">
                <select name="supplierId" className={inputClass}>
                  <option value="">—</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </Inline>
              <Inline label="سعر الوحدة (شراء مباشر)">
                <input name="unitCost" inputMode="decimal" dir="ltr" className={`${inputClass} text-left`} />
              </Inline>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {qty()}
              {date}
            </div>
          </ActionForm>,
        )}
      {can.procure &&
        section(
          "طلب شراء من مورد",
          <ActionForm action={procurementAction} submitLabel="عمل الطلب" successText="الطلب اتعمل ✓">
            <input type="hidden" name="productId" value={productId} />
            <SizeSelect sizes={sizes} />
            <Inline label="المورد">
              <select name="supplierId" className={inputClass} required>
                <option value="">اختار</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Inline>
            <div className="grid gap-3 sm:grid-cols-2">
              {qty()}
              <Inline label="سعر الوحدة">
                <input name="unitCost" inputMode="decimal" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
            </div>
          </ActionForm>,
        )}
      {can.opening &&
        section(
          "رصيد افتتاحي",
          <ActionForm action={stockAction} submitLabel="تسجيل الرصيد" confirm="الرصيد الافتتاحي بيتسجل مرة واحدة للمقاس. متأكد من الكمية؟">
            <input type="hidden" name="kind" value="opening" />
            <input type="hidden" name="productId" value={productId} />
            <SizeSelect sizes={sizes} />
            <div className="grid gap-3 sm:grid-cols-2">
              {qty("الكمية اللي اتعدّت")}
              <Inline label="تكلفة الوحدة" hint="لو مش معروفة سيبها فاضية">
                <input name="unitCost" inputMode="decimal" dir="ltr" className={`${inputClass} text-left`} />
              </Inline>
            </div>
          </ActionForm>,
        )}
      {can.adjust &&
        section(
          "تسوية جرد",
          <ActionForm action={stockAction} submitLabel="تسجيل التسوية" confirm="التسوية بتغيّر الرصيد ومتسجلة باسمك. متأكد؟">
            <input type="hidden" name="kind" value="adjust" />
            <input type="hidden" name="productId" value={productId} />
            <SizeSelect sizes={sizes} />
            {qty("الفرق (+ زيادة / - عجز)")}
            <Inline label="السبب">
              <input name="reason" required minLength={3} maxLength={300} className={inputClass} />
            </Inline>
          </ActionForm>,
        )}
      {can.adjust &&
        section(
          "مرتجع",
          <ActionForm action={stockAction} submitLabel="تسجيل المرتجع">
            <input type="hidden" name="kind" value="return" />
            <input type="hidden" name="productId" value={productId} />
            <Inline label="النوع">
              <select name="direction" className={inputClass}>
                <option value="FROM_CUSTOMER">من عميل (يرجع للمخزن)</option>
                <option value="TO_SUPPLIER">للمورد (يطلع من المخزن)</option>
              </select>
            </Inline>
            <Inline label="طلب الشراء (مرتجع للمورد)">
              <select name="procurementId" className={inputClass}>
                <option value="">—</option>
                {openPurchases.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Inline>
            <SizeSelect sizes={sizes} />
            {qty()}
            <Inline label="السبب">
              <input name="reason" required minLength={3} maxLength={300} className={inputClass} />
            </Inline>
          </ActionForm>,
        )}
    </div>
  );
}
