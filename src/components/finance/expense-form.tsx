"use client";

import { hueSubmit, STICKY_SUBMIT } from "@/components/ds/primitives";
import { useState, useTransition } from "react";
import { Loader2 } from "lucide-react";
import { recordExpenseAction } from "@/app/(app)/finance/actions";
import { Field, FormMessage, Textarea } from "@/components/forms/field";
import { Input } from "@/components/ui/input";
import type { ExpenseCategory, PaymentMethod } from "@/generated/prisma/enums";
import { EXPENSE_CATEGORIES, EXPENSE_CATEGORY_LABELS, type PayStatus } from "@/lib/finance/labels";
import { newRequestId } from "@/lib/request-id";
import { recordExpenseSchema } from "@/lib/validations/finance";
import { ChoiceCards } from "./choice-cards";
import { AttachmentInput } from "./attachment-input";
import { MoneyField } from "./money-field";
import { PayNowFields } from "./pay-now-fields";
import { defaultAccountId } from "@/components/treasury/account-field";
import type { AccountOption } from "@/lib/treasury/labels";

/** "سجل مصروف" — category, amount, date, paid or not. Nothing else required. */
export function ExpenseForm({
  today,
  initialCategory,
  accounts = [],
  categories = [],
  departments = [],
  canCreateCategory = false,
}: {
  today: string;
  initialCategory?: ExpenseCategory;
  accounts?: AccountOption[];
  /** Phase 3: configurable categories, owning departments, inline category creation. */
  categories?: { id: string; name: string; kind: string }[];
  departments?: { id: string; name: string }[];
  canCreateCategory?: boolean;
}) {
  const [categoryOptionId, setCategoryOptionId] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [isCapital, setIsCapital] = useState(false);
  const [attachmentId, setAttachmentId] = useState<string | null>(null);
  const [requestId] = useState(newRequestId);
  const [category, setCategory] = useState<ExpenseCategory | "">(initialCategory ?? "");
  const [amount, setAmount] = useState("");
  const [expenseDate, setExpenseDate] = useState(today);
  const [payStatus, setPayStatus] = useState<PayStatus | "">("");
  const [paidNow, setPaidNow] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("CASH");
  const [accountId, setAccountId] = useState(() => defaultAccountId(accounts));
  const [description, setDescription] = useState("");
  const [isFixed, setIsFixed] = useState(initialCategory === "RENT" || initialCategory === "SALARIES");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string>();
  const [pending, startTransition] = useTransition();

  function show(fieldErrors: Record<string, string[]>, summary?: string) {
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(fieldErrors)) if (v[0]) flat[k] ??= v[0];
    setErrors(flat);
    setMessage(summary);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    const payload = {
      idempotencyKey: requestId,
      category: category as ExpenseCategory,
      amount,
      expenseDate,
      payStatus: payStatus as PayStatus,
      paidNow,
      method,
      ...(payStatus === "FULL" || payStatus === "PARTIAL" ? { accountId } : {}),
      description,
      isFixed,
      ...(categoryOptionId ? { categoryOptionId } : {}),
      ...(newCategory.trim() ? { newCategory: newCategory.trim() } : {}),
      ...(departmentId ? { departmentId } : {}),
      isCapital,
      ...(attachmentId ? { attachmentId } : {}),
    };
    const check = recordExpenseSchema.safeParse(payload);
    if (!check.success) {
      const fe: Record<string, string[]> = {};
      for (const issue of check.error.issues) (fe[issue.path.join(".") || "_form"] ??= []).push(issue.message);
      show(fe, "في بيانات ناقصة. راجع الخانات اللي باللون الأحمر.");
      return;
    }
    setMessage(undefined);
    startTransition(async () => {
      const result = await recordExpenseAction(payload);
      if (result && !result.ok) show(result.fieldErrors ?? {}, result.message);
    });
  }

  const clear = (key: string) => setErrors((e) => (e[key] ? { ...e, [key]: "" } : e));

  return (
    <form onSubmit={submit} noValidate className="space-y-5 rounded-2xl bg-surface border border-line p-4 sm:p-5">
      <ChoiceCards
        label="نوع المصروف"
        options={EXPENSE_CATEGORIES.map((c) => ({ value: c, label: EXPENSE_CATEGORY_LABELS[c] }))}
        value={category}
        onChange={(c) => {
          setCategory(c);
          clear("category");
        }}
        error={errors.category}
      />
      <Field label="المبلغ" htmlFor="amount" error={errors.amount}>
        <MoneyField
          id="amount"
          value={amount}
          onChange={(v) => {
            setAmount(v);
            clear("amount");
          }}
          invalid={!!errors.amount}
          placeholder="مثال: 2000"
        />
      </Field>
      <PayNowFields
        amount={amount}
        payStatus={payStatus}
        paidNow={paidNow}
        method={method}
        accounts={accounts}
        accountId={accountId}
        errors={errors}
        onChange={(p) => {
          if (p.payStatus !== undefined) {
            setPayStatus(p.payStatus);
            clear("payStatus");
          }
          if (p.paidNow !== undefined) {
            setPaidNow(p.paidNow);
            clear("paidNow");
          }
          if (p.method !== undefined) setMethod(p.method);
          if (p.accountId !== undefined) {
            setAccountId(p.accountId);
            clear("accountId");
          }
        }}
      />
      <Field label="التاريخ" htmlFor="expenseDate" error={errors.expenseDate}>
        <Input id="expenseDate" type="date" value={expenseDate} max={today} onChange={(e) => setExpenseDate(e.target.value)} aria-invalid={errors.expenseDate ? true : undefined} />
      </Field>
      <label className="flex items-start gap-2 rounded-xl bg-well p-3 text-sm">
        <input type="checkbox" checked={isFixed} onChange={(e) => setIsFixed(e.target.checked)} className="mt-1 size-4" data-testid="expense-is-fixed" />
        <span>
          <span className="font-semibold">مصروف ثابت</span> (إيجار، مرتبات، إنترنت… بيتكرر كل شهر)
          <span className="block text-xs text-graphite">بيظهر لوحده في تقرير الشهر. يوميات العمال متتسجلش هنا — بتتحسب من صفحة العمال.</span>
        </span>
      </label>
      {categories.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="بند المصروف (تفصيلي)" htmlFor="categoryOptionId" optional hint="لتقارير الموازنة والتوزيع">
            <select id="categoryOptionId" className="h-11 w-full rounded-xl border border-line bg-surface px-3" value={categoryOptionId} onChange={(e) => setCategoryOptionId(e.target.value)}>
              <option value="">—</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </Field>
          {canCreateCategory && !categoryOptionId && (
            <Field label="أو بند جديد" htmlFor="newCategory" optional error={errors.newCategory}>
              <Input id="newCategory" value={newCategory} maxLength={80} onChange={(e) => setNewCategory(e.target.value)} placeholder="مثال: صيانة مكابس" />
            </Field>
          )}
        </div>
      )}
      {departments.length > 0 && (
        <Field label="المصروف ده تبع" htmlFor="departmentId" error={errors.departmentId} hint="مصروف عام بيتوزع على الأقسام بطريقة واضحة من «ربحية الأقسام»">
          <select id="departmentId" className="h-11 w-full rounded-xl border border-line bg-surface px-3" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            <option value="">مصروف عام (الشركة)</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
        </Field>
      )}
      <label className="flex items-start gap-2 rounded-xl bg-well p-3 text-sm">
        <input type="checkbox" checked={isCapital} onChange={(e) => setIsCapital(e.target.checked)} className="mt-1 size-4" data-testid="expense-is-capital" />
        <span>
          <span className="font-semibold">شراء معدات / أصول</span>
          <span className="block text-xs text-graphite">بيتسجل ويتدفع عادي، بس مش بيتخصم من ربح الشهر لحد ما المحاسب يحدد طريقة الإهلاك.</span>
        </span>
      </label>
      <AttachmentInput kind="EXPENSE_RECEIPT" label="صورة الفاتورة / الإيصال" onUploaded={setAttachmentId} />
      <Field label="وصف أو ملاحظات" htmlFor="description" optional>
        <Textarea id="description" value={description} onChange={(e) => setDescription(e.target.value)} className="min-h-20" placeholder="مثال: فاتورة كهرباء شهر نوفمبر" />
      </Field>
      <FormMessage message={message} />
      <div className={STICKY_SUBMIT}>
        <button type="submit" className={hueSubmit("amber")} disabled={pending}>
        {pending ? (
          <>
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            جارٍ الحفظ…
          </>
        ) : (
          "حفظ المصروف"
        )}
      </button>
      </div>
    </form>
  );
}
