"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { Loader2, ShoppingCart } from "lucide-react";
import { registerPurchaseAction } from "@/app/(app)/inventory/actions";
import { Field, FormMessage } from "@/components/forms/field";
import { Input } from "@/components/ui/input";
import { unitLabel } from "@/lib/inventory/config";
import { formatMoney, parseMoney } from "@/lib/money";
import { normalizeDigits } from "@/lib/numbers";
import { newRequestId } from "@/lib/request-id";
import { cn } from "@/lib/utils";
import { inputClass } from "./action-form";
import { MoneyText } from "@/components/ds/money-text";

type Product = { id: string; name: string; unit: string; sizes: string[]; departmentId: string | null; defaultSupplierId: string | null; variant: string | null };
type Ref = { id: string; name: string };

const METHODS = [
  { value: "CASH", label: "كاش" },
  { value: "INSTAPAY", label: "إنستاباي" },
  { value: "VODAFONE_CASH", label: "فودافون كاش" },
  { value: "BANK_TRANSFER", label: "تحويل بنكي" },
] as const;

/**
 * «تسجيل شراء»: product or raw material, department, quantity × unit price =
 * total (calculated), date, supplier, notes and how it was paid. One submit =
 * stock in + purchase history + payable or treasury payment (server, one transaction).
 */
export function PurchaseForm({ products, departments, suppliers, accounts, today, initialProductId, canAddProduct }: { products: Product[]; departments: Ref[]; suppliers: Ref[]; accounts: Ref[]; today: string; initialProductId?: string; canAddProduct: boolean }) {
  const [requestId, setRequestId] = useState(newRequestId);
  const [productId, setProductId] = useState(initialProductId && products.some((p) => p.id === initialProductId) ? initialProductId : "");
  const product = products.find((p) => p.id === productId);
  const [departmentId, setDepartmentId] = useState(product?.departmentId ?? "");
  const [size, setSize] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [date, setDate] = useState(today);
  const [supplierId, setSupplierId] = useState(product?.defaultSupplierId ?? "");
  const [payment, setPayment] = useState<"CREDIT" | "PAID">("CREDIT");
  const [method, setMethod] = useState<(typeof METHODS)[number]["value"]>("CASH");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [notes, setNotes] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [pending, start] = useTransition();

  const total = useMemo(() => {
    const q = Number(normalizeDigits(quantity));
    const c = parseMoney(normalizeDigits(unitCost).trim());
    if (!Number.isFinite(q) || q <= 0 || c === null) return null;
    return BigInt(Math.round(q * 1000)) * c / 1000n;
  }, [quantity, unitCost]);

  function pick(id: string) {
    setProductId(id);
    const p = products.find((x) => x.id === id);
    if (p?.departmentId) setDepartmentId(p.departmentId);
    if (p?.defaultSupplierId) setSupplierId(p.defaultSupplierId);
    setSize("");
    setErrors({});
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    setMessage(undefined);
    setSaved(undefined);
    start(async () => {
      const r = await registerPurchaseAction({ idempotencyKey: requestId, productId, size, departmentId, quantity, unitCost, date, supplierId, notes, payment, ...(payment === "PAID" ? { method, accountId } : {}) });
      if (!r.ok) {
        const fe: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.fieldErrors ?? {})) if (v[0]) fe[k] = v[0];
        setErrors(fe);
        setMessage(Object.keys(fe).length ? undefined : r.message);
        return;
      }
      setSaved(`اتسجل الشراء — الإجمالي ${formatMoney(BigInt(Math.round(Number(r.total) * 100)))}. المخزن زاد ${quantity} ${product ? unitLabel(product.unit) : ""}.`);
      setRequestId(newRequestId());
      setQuantity("");
      setNotes("");
    });
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4 rounded-2xl border border-line bg-surface p-4 sm:p-5" data-testid="purchase-form">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="المنتج أو الخامة" htmlFor="productId" error={errors.productId}>
          <select id="productId" value={productId} onChange={(e) => pick(e.target.value)} className={inputClass}>
            <option value="">— اختار —</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.variant ? ` (${p.variant})` : ""}
              </option>
            ))}
          </select>
          {canAddProduct && (
            <Link href="/inventory/new" className="mt-1 inline-block text-xs font-semibold text-violet">
              + منتج جديد في المخزن
            </Link>
          )}
        </Field>
        <Field label="القسم" htmlFor="departmentId" error={errors.departmentId}>
          <select id="departmentId" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} className={inputClass}>
            <option value="">— اختار —</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </Field>
        {product && product.sizes.length > 0 && (
          <Field label="المقاس" htmlFor="size" error={errors.size}>
            <select id="size" value={size} onChange={(e) => setSize(e.target.value)} className={inputClass} dir="ltr">
              <option value="">—</option>
              {product.sizes.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="الكمية المشتراة" htmlFor="quantity" error={errors.quantity}>
          <div className="flex items-center gap-2">
            <Input id="quantity" value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="decimal" dir="ltr" className="text-left" />
            <span className="shrink-0 text-sm text-graphite" data-testid="purchase-unit">
              {product ? unitLabel(product.unit) : "الوحدة"}
            </span>
          </div>
        </Field>
        <Field label="سعر الوحدة" htmlFor="unitCost" error={errors.unitCost}>
          <Input id="unitCost" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} inputMode="decimal" dir="ltr" className="text-left" />
        </Field>
        <div className="flex flex-col justify-end rounded-xl bg-well px-4 py-2.5">
          <span className="text-xs text-graphite">الإجمالي (محسوب)</span>
          <span className="tabular font-display text-xl font-semibold" data-testid="purchase-total">
            <MoneyText>{total === null ? "—" : formatMoney(total)}</MoneyText>
          </span>
        </div>
        <Field label="تاريخ الشراء" htmlFor="date" error={errors.date}>
          <Input id="date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="المورد" htmlFor="supplierId" optional={payment === "PAID"} error={errors.supplierId}>
          <select id="supplierId" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className={inputClass}>
            <option value="">— من غير مورد —</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <fieldset>
        <legend className="mb-2 text-sm font-semibold">الدفع</legend>
        <div role="radiogroup" className="grid grid-cols-2 gap-2">
          {(
            [
              ["CREDIT", "آجل (على المورد)"],
              ["PAID", "اتدفع دلوقتي"],
            ] as const
          ).map(([v, l]) => (
            <button key={v} type="button" role="radio" aria-checked={payment === v} onClick={() => setPayment(v)} className={cn("min-h-12 rounded-2xl px-3 text-sm font-semibold", payment === v ? "bg-violet-soft text-violet ring-2 ring-violet" : "bg-well ring-1 ring-hairline")}>
              {l}
            </button>
          ))}
        </div>
        {payment === "PAID" && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label="طريقة الدفع" htmlFor="method">
              <select id="method" value={method} onChange={(e) => setMethod(e.target.value as typeof method)} className={inputClass}>
                {METHODS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </Field>
            {accounts.length > 0 && (
              <Field label="خرجت من حساب" htmlFor="accountId" error={errors.accountId}>
                <select id="accountId" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </div>
        )}
      </fieldset>

      <Field label="ملاحظات" htmlFor="notes" optional>
        <Input id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
      </Field>
      <FormMessage message={message} />
      {saved && (
        <p className="rounded-xl bg-green-soft px-3 py-2 text-sm font-semibold text-green-ink" role="status" data-testid="purchase-saved">
          {saved}
        </p>
      )}
      <button type="submit" disabled={pending} className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-brand-solid font-display font-semibold text-white disabled:opacity-50">
        {pending ? <Loader2 className="size-5 animate-spin" aria-hidden="true" /> : <ShoppingCart className="size-5" aria-hidden="true" />}
        حفظ الشراء
      </button>
    </form>
  );
}
