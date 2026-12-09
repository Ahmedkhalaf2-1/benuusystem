import { Lock, Unlock } from "lucide-react";
import { closeItemAction, itemAdjustmentAction, itemMaterialAction, reopenItemAction } from "@/app/(app)/costs/item-actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { COST_CATEGORIES, COST_CATEGORY_LABELS } from "@/lib/finance/labels";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatMoneyString } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { OrderItemCosts } from "@/server/services/item-cost-service";
import { MoneyText } from "@/components/ds/money-text";

type Ref = { id: string; name: string };

const OVERALL = { CLOSED: ["مقفولة بالكامل", "bg-success-soft text-success-ink"], PARTIAL: ["مقفولة جزئيًا", "bg-warning-soft text-warning-ink"], OPEN: ["مفتوحة", "bg-well text-ink"] } as const;

/**
 * «تكاليف البنود»: one card per invoice item — materials (quantity, unit, unit
 * cost, total), labour, direct expenses, total cost, selling price, gross
 * profit and margin — each closed on its own. Extra costs after closing are
 * audited adjustments.
 */
export function ItemCosts({
  data,
  draftsWithoutSupplier,
  suppliers,
  products,
  canClose,
  canConsume,
  showProfit,
  today,
}: {
  data: OrderItemCosts;
  draftsWithoutSupplier: Record<string, { id: string; label: string }[]>;
  suppliers: Ref[];
  products: (Ref & { unit: string })[];
  canClose: boolean;
  canConsume: boolean;
  showProfit: boolean;
  today: string;
}) {
  const [label, tone] = OVERALL[data.overall];
  const hidden = (g: string) => (
    <>
      <input type="hidden" name="orderId" value={data.order.id} />
      <input type="hidden" name="orderGroupId" value={g} />
    </>
  );
  return (
    <section aria-labelledby="item-costs-h" className="space-y-3" data-testid="item-costs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="item-costs-h" className="font-display text-lg font-semibold">
          تكاليف البنود
        </h2>
        <span className={cn("rounded-full px-3 py-1 text-sm font-semibold", tone)} data-testid="overall-cost-status">
          {label} — {data.totals.closedItems} من {data.totals.items} بند
        </span>
      </div>
      {showProfit && (
        <dl className="grid grid-cols-2 gap-2 rounded-2xl border border-line bg-surface p-3 text-center text-sm sm:grid-cols-4">
          {[
            ["البيع", data.totals.price],
            ["التكلفة", data.totals.cost],
            ["مجمل الربح", data.totals.grossProfit],
            ["الهامش", data.totals.margin === null ? "—" : `${data.totals.margin}%`],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="text-xs text-graphite">{k}</dt>
              <dd className="tabular font-display font-semibold"><MoneyText>{k === "الهامش" ? v : formatMoneyString(v!)}</MoneyText></dd>
            </div>
          ))}
        </dl>
      )}
      {data.items.map((i) => (
        <article key={i.id} className={cn("space-y-3 rounded-2xl border bg-surface p-4", i.closed ? "border-success/40" : "border-line")} data-testid="item-cost-card">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-display font-semibold">{i.label}</h3>
              <p className="text-xs text-graphite">
                {i.department ?? "من غير قسم"} · الكمية {i.quantity}
              </p>
            </div>
            <span className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold", i.closed ? "bg-success-soft text-success-ink" : "bg-warning-soft text-warning-ink")}>
              {i.closed ? <Lock className="size-3.5" aria-hidden="true" /> : <Unlock className="size-3.5" aria-hidden="true" />}
              {i.closed ? (i.zeroConfirmed ? "مقفولة (تكلفة صفر)" : "مقفولة") : "مفتوحة"}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[30rem] text-sm">
              <thead className="text-xs text-graphite">
                <tr className="[&>th]:px-2 [&>th]:py-1 [&>th]:text-start">
                  <th>الخامة</th>
                  <th>الكمية</th>
                  <th>سعر الوحدة</th>
                  <th>الإجمالي</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {i.materials.map((m) => (
                  <tr key={m.costId} className="[&>td]:px-2 [&>td]:py-1.5">
                    <td>
                      {m.name}
                      {m.fromInventory && <span className="ms-1 text-xs text-violet">(من المخزن)</span>}
                      {m.draft && <span className="ms-1 text-xs text-warning-ink">(مسودة)</span>}
                    </td>
                    <td className="tabular">{m.quantity && m.unit ? formatStock(decimalToMilli(m.quantity), m.unit) : "—"}</td>
                    <td className="tabular">{m.unitCost ? formatMoneyString(m.unitCost) : "—"}</td>
                    <td className="tabular">{formatMoneyString(m.total)}</td>
                  </tr>
                ))}
                {i.materials.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-2 py-1.5 text-graphite">
                      مفيش خامات متسجلة
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
            {[
              ["الخامات", i.materialTotal],
              ["العمالة", i.labor],
              ["مصاريف مباشرة", i.directExpenses],
              ["تكاليف بعد القفل", i.adjustments],
              ["إجمالي تكلفة البند", i.totalCost],
              ...(showProfit ? [["سعر البيع", i.price], ["مجمل الربح", i.grossProfit]] : []),
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-2">
                <dt className="text-graphite">{k}</dt>
                <dd className="tabular font-semibold">{v === null || v === undefined ? "—" : formatMoneyString(v)}</dd>
              </div>
            ))}
            {showProfit && (
              <div className="flex justify-between gap-2">
                <dt className="text-graphite">الهامش</dt>
                <dd className="tabular font-semibold">{i.margin === null ? "—" : `${i.margin}%`}</dd>
              </div>
            )}
          </dl>

          {!i.closed && canConsume && (
            <details className="rounded-xl bg-well p-3">
              <summary className="cursor-pointer text-sm font-semibold">تسجيل خامة مستهلكة</summary>
              <ActionForm action={itemMaterialAction} submitLabel="تسجيل الخامة" className="mt-2">
                {hidden(i.id)}
                <div className="grid gap-2 sm:grid-cols-2">
                  <Inline label="الخامة">
                    <select name="productId" required className={inputClass}>
                      <option value="">—</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </Inline>
                  <Inline label="الكمية المستهلكة">
                    <input name="quantity" inputMode="decimal" required className={inputClass} dir="ltr" />
                  </Inline>
                  <Inline label="مصدرها">
                    <select name="source" className={inputClass}>
                      <option value="stock">من المخزن (اتشترت قبل كده)</option>
                      <option value="supplier">من مورد مباشرة (متشترتش قبل كده)</option>
                    </select>
                  </Inline>
                  <Inline label="المورد (لو من مورد)">
                    <select name="supplierId" className={inputClass}>
                      <option value="">—</option>
                      {suppliers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </Inline>
                  <Inline label="سعر الوحدة (لو من مورد)">
                    <input name="unitCost" inputMode="decimal" className={inputClass} dir="ltr" />
                  </Inline>
                  <Inline label="التاريخ">
                    <input name="date" type="date" max={today} defaultValue={today} className={inputClass} />
                  </Inline>
                </div>
                <p className="text-xs text-graphite">من المخزن: بتتخصم بمتوسط التكلفة. من مورد: بيتسجل شراء على المورد واستهلاكه في نفس اللحظة — من غير رصيد وهمي.</p>
              </ActionForm>
            </details>
          )}

          {canClose && !i.closed && (
            <ActionForm action={closeItemAction} submitLabel="قفل تكاليف البند" successText="اتقفل ✓">
              {hidden(i.id)}
              {(draftsWithoutSupplier[i.id] ?? []).map((d) => (
                <Inline key={d.id} label={`مورد «${d.label}»`}>
                  <select name={`supplier:${d.id}`} required className={inputClass}>
                    <option value="">—</option>
                    <option value="none">من غير مورد</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </Inline>
              ))}
              {i.totalCost === "0.00" && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="confirmZero" value="yes" className="size-4" />
                  أأكد إن تكلفة البند ده فعلًا صفر
                </label>
              )}
            </ActionForm>
          )}

          {canClose && i.closed && (
            <div className="grid gap-2 sm:grid-cols-2">
              <details className="rounded-xl bg-well p-3">
                <summary className="cursor-pointer text-sm font-semibold">تكلفة إضافية بعد القفل</summary>
                <ActionForm action={itemAdjustmentAction} submitLabel="إضافة التكلفة" className="mt-2">
                  {hidden(i.id)}
                  <Inline label="الوصف">
                    <input name="description" required maxLength={200} className={inputClass} placeholder="مثال: نقل" />
                  </Inline>
                  <Inline label="المبلغ">
                    <input name="amount" inputMode="decimal" required className={inputClass} dir="ltr" />
                  </Inline>
                  <Inline label="النوع">
                    <select name="category" defaultValue="TRANSPORT" className={inputClass}>
                      {COST_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {COST_CATEGORY_LABELS[c]}
                        </option>
                      ))}
                    </select>
                  </Inline>
                  <Inline label="المورد (لو عليه)">
                    <select name="supplierId" className={inputClass}>
                      <option value="">—</option>
                      {suppliers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </Inline>
                  <Inline label="التاريخ">
                    <input name="date" type="date" max={today} defaultValue={today} className={inputClass} />
                  </Inline>
                </ActionForm>
              </details>
              <details className="rounded-xl bg-well p-3">
                <summary className="cursor-pointer text-sm font-semibold">فتح تكاليف البند للمراجعة</summary>
                <ActionForm action={reopenItemAction} submitLabel="فتح" variant="outline" className="mt-2">
                  {hidden(i.id)}
                  <Inline label="السبب">
                    <input name="reason" required minLength={3} maxLength={300} className={inputClass} />
                  </Inline>
                </ActionForm>
              </details>
            </div>
          )}
        </article>
      ))}
      {data.shared.total !== "0.00" && <p className="text-sm text-graphite">تكاليف على الأوردر كله (مش على بند): {formatMoneyString(data.shared.total)}{data.shared.drafts > 0 && ` — فيها ${data.shared.drafts} مسودة بتتقفل من «قفل التكاليف» تحت`}</p>}
    </section>
  );
}
