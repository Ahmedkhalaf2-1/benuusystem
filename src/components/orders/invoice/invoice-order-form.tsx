"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { CalendarDays, FileText, Loader2, Pencil, Plus, ReceiptText, Trash2, User, Wallet } from "lucide-react";
import { createOrderAction, updateOrderAction } from "@/app/(app)/orders/actions";
import { Field, FormMessage, Textarea } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AccountField, defaultAccountId } from "@/components/treasury/account-field";
import type { PaymentMethod } from "@/generated/prisma/enums";
import { formatDateAr, isValidDateString, todayDateString } from "@/lib/dates";
import { formatMoney, parseMoney, toCents } from "@/lib/money";
import type { OptionView } from "@/lib/options/categories";
import { ORDER_STATUS_LABELS, PAYMENT_METHOD_LABELS, PAYMENT_METHODS } from "@/lib/orders/labels";
import { DEPARTMENT_KIND_LABELS, SERVICE_CONFIG, type DepartmentKind } from "@/lib/orders/services";
import { SALE_UNIT_LABELS } from "@/lib/orders/work-kinds";
import type { AssignableStaff, OrderAccessValue } from "@/lib/orders/visibility";
import { newRequestId } from "@/lib/request-id";
import type { AccountOption } from "@/lib/treasury/labels";
import { cn } from "@/lib/utils";
import { createOrderSchema } from "@/lib/validations/order";
import { CustomerPicker } from "../customer-picker";
import { OrderVisibilityPicker } from "../order-visibility-picker";
import { chip, MoneyInput } from "../order-form-parts";
import { DesignPicker, type PickedDesign } from "./design-picker";
import { groupPayload, itemRef, removeItem as removeDraftItem, invoicePreviewTotal, itemLinePreview, newItemDraft, toCreatePayload, toUpdatePayload, type InvoiceDraft, type ItemDraft } from "./draft";
import { ItemBuilder, type BuilderContext } from "./item-builder";
import type { ProductOption } from "@/server/services/product-preset-service";
import { MoneyText } from "@/components/ds/money-text";

type Common = {
  initial: InvoiceDraft;
  options: OptionView[];
  products: ProductOption[];
  activeKinds: DepartmentKind[];
  canAddOptions: boolean;
  /** «+ منتج جديد» on point-of-sale items (inventory:manage). */
  canAddProducts?: boolean;
  /** Designs already linked (edit) — metadata for thumbnails. */
  knownDesigns?: PickedDesign[];
  access?: { staff: AssignableStaff[]; initial: OrderAccessValue; version?: number };
};

type Props =
  | (Common & { mode: "create"; accounts: AccountOption[]; treasuryCutover: string | null })
  | (Common & { mode: "edit"; orderId: string; orderLabel: string; version: string; paid: string; originalTotal: string; canEditPrice: boolean; canCancel: boolean; canRefund?: boolean; refundAccounts?: AccountOption[] });

function Card({ title, icon: Icon, children, aside }: { title: string; icon: typeof User; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="space-y-4 rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2.5 font-display text-[1.1rem] font-semibold">
          <span className="flex size-9 items-center justify-center rounded-xl bg-violet-soft text-violet">
            <Icon className="size-[1.1rem]" aria-hidden="true" />
          </span>
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** "groups.2.spec.pass" → item 2, field "spec.pass". */
function splitErrors(fieldErrors: Record<string, string[] | string>) {
  const order: Record<string, string> = {};
  const items: Record<number, Record<string, string>> = {};
  for (const [key, value] of Object.entries(fieldErrors)) {
    const msg = Array.isArray(value) ? value[0] : value;
    if (!msg) continue;
    const m = /^groups\.(\d+)\.?(.*)$/.exec(key);
    if (m) (items[Number(m[1])] ??= {})[m[2] || "_item"] = msg;
    else order[key] = msg;
  }
  return { order, items };
}

/**
 * «أوردر جديد» / «تعديل الفاتورة» for multi-department orders: one customer,
 * one order, one consolidated invoice, any number of items from the five
 * departments. Items are configured one at a time (the others are kept);
 * totals shown here are a preview — the server computes the real ones.
 */
export function InvoiceOrderForm(props: Props) {
  const [draft, setDraft] = useState<InvoiceDraft>(props.initial);
  const [options, setOptions] = useState<OptionView[]>(props.options);
  const [products, setProducts] = useState<ProductOption[]>(props.products);
  const [designs, setDesigns] = useState<Record<string, PickedDesign>>(() => Object.fromEntries((props.knownDesigns ?? []).map((d) => [d.id, d])));
  const [editing, setEditing] = useState<{ index: number; item: ItemDraft } | null>(props.initial.items.length === 0 ? { index: 0, item: newItemDraft() } : null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [itemErrors, setItemErrors] = useState<Record<number, Record<string, string>>>({});
  const [message, setMessage] = useState<string>();
  const [pending, startTransition] = useTransition();
  const [requestId] = useState(newRequestId);
  const [access, setAccess] = useState<OrderAccessValue | null>(props.access?.initial ?? null);
  const accounts = props.mode === "create" ? props.accounts : [];
  const [advanceAccountId, setAdvanceAccountId] = useState(() => defaultAccountId(accounts));
  const [confirmPrice, setConfirmPrice] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [scrollToError, setScrollToError] = useState(0);

  useEffect(() => {
    if (!scrollToError) return;
    formRef.current?.querySelector('[aria-invalid="true"], [data-error="true"], [role="alert"]')?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [scrollToError]);

  const set = <K extends keyof InvoiceDraft>(key: K, value: InvoiceDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => (e[key] ? { ...e, [key]: "" } : e));
  };
  const onDesigns = useCallback((list: PickedDesign[]) => setDesigns((m) => ({ ...m, ...Object.fromEntries(list.map((d) => [d.id, d])) })), []);
  const customerId = draft.customer?.mode === "existing" ? draft.customer.id : undefined;
  const ctx: BuilderContext = {
    options,
    products,
    activeKinds: props.activeKinds,
    garmentItems: draft.items
      .map((it, i) => ({ ref: itemRef(it), position: i + 1, label: it.name || (it.serviceType ? SERVICE_CONFIG[it.serviceType].label : ""), serviceType: it.serviceType }))
      .filter((x) => x.serviceType === "GARMENT" && x.ref !== (editing ? itemRef(editing.item) : "")),
    canAddOptions: props.canAddOptions,
    canAddProducts: props.canAddProducts ?? false,
    onProductCreated: (p) => setProducts((list) => (list.some((x) => x.id === p.id) ? list : [...list, p])),
    customerId,
    designs,
    onDesigns,
    onOptionCreated: (o) => setOptions((list) => (list.some((x) => x.id === o.id) ? list : [...list, o])),
  };

  const total = useMemo(() => invoicePreviewTotal(draft.items), [draft.items]);
  const paidBefore = props.mode === "edit" ? toCents(props.paid) : 0n;
  const originalTotal = props.mode === "edit" ? toCents(props.originalTotal) : null;
  const totalChanged = originalTotal !== null && total !== null && total !== originalTotal;
  // Phase 3: a reduced (or cancelled) invoice below what was collected needs an explicit decision for the difference.
  const [excess, setExcess] = useState<{ kind: "REFUND" | "CREDIT" | ""; accountId: string; reason: string }>({ kind: "", accountId: "", reason: "" });
  const newDue = draft.status === "CANCELLED" ? 0n : (total ?? 0n);
  const excessAmount = props.mode === "edit" && paidBefore > newDue ? paidBefore - newDue : 0n;
  const advanceCents = parseMoney(draft.advance.trim()) ?? 0n;
  const cutover = props.mode === "create" ? props.treasuryCutover : null;
  const advanceBeforeTreasury = cutover !== null && isValidDateString(draft.advancePaidAt) && draft.advancePaidAt < cutover;

  /** Checks one item with the SAME shared rules the server uses (structure only). */
  function checkItem(item: ItemDraft, index: number): Record<string, string> {
    // Validated within the whole invoice (references to other items resolve), errors of THIS item only.
    const items = [...draft.items];
    items[index] = item;
    const parsed = createOrderSchema.safeParse({
      customer: { mode: "new", name: "x", phone: "" },
      title: "x",
      productType: "x",
      pricing: "items",
      unit: "PIECE",
      groups: items.map(groupPayload),
      receivedDate: todayDateString(),
      deliveryDate: todayDateString(),
      idempotencyKey: requestId,
    });
    if (parsed.success) return {};
    const out: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const [g, i, ...rest] = issue.path.map(String);
      if (g === "groups" && i === String(index) && rest.length > 0) out[rest.join(".")] ??= issue.message;
    }
    return out;
  }

  function saveItem() {
    if (!editing) return;
    const found = checkItem(editing.item, editing.index);
    if (editing.item.appliesToMissing) found.appliesTo = "بند التصنيع المربوط اتشال — اختار بند تاني أو «قطع العميل»";
    if (Object.keys(found).length > 0) {
      setItemErrors((e) => ({ ...e, [editing.index]: found }));
      setScrollToError((n) => n + 1);
      return;
    }
    setDraft((d) => {
      const items = [...d.items];
      items[editing.index] = editing.item;
      return { ...d, items };
    });
    setItemErrors((e) => ({ ...e, [editing.index]: {} }));
    setEditing(null);
  }

  function removeItem(index: number) {
    const item = draft.items[index];
    if (item?.id && !window.confirm("متأكد إنك عايز تشيل البند ده من الفاتورة؟ (لو عليه إنتاج أو تسليم السيرفر هيرفض)")) return;
    setDraft((d) => ({ ...d, items: removeDraftItem(d.items, index) }));
    setItemErrors({});
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    setMessage(undefined);
    if (editing) {
      setMessage("احفظ البند اللي بتعدّله الأول (أو إلغيه).");
      setScrollToError((n) => n + 1);
      return;
    }
    if (draft.items.length === 0) {
      setMessage("ضيف بند واحد على الأقل.");
      return;
    }
    if (draft.items.some((it) => it.appliesToMissing)) {
      setMessage("في بند مربوط ببند تصنيع اتشال — عدّله واختار بند تاني.");
      setScrollToError((n) => n + 1);
      return;
    }
    if (props.mode === "edit" && totalChanged && !confirmPrice) {
      setErrors((e) => ({ ...e, confirmPriceChange: "أكّد تعديل إجمالي الفاتورة" }));
      setScrollToError((n) => n + 1);
      return;
    }
    const accessPayload =
      props.access && access
        ? { visibility: access.visibility, userIds: access.visibility === "SELECTED_STAFF" ? access.userIds : [], ...(props.access.version !== undefined ? { expectedVersion: props.access.version } : {}) }
        : undefined;
    startTransition(async () => {
      const result =
        props.mode === "create"
          ? await createOrderAction(toCreatePayload(draft, requestId, advanceBeforeTreasury ? "" : advanceAccountId), accessPayload)
          : await updateOrderAction(
              {
                ...toUpdatePayload(draft, props.orderId, props.version, confirmPrice),
                ...(excessAmount > 0n && excess.kind ? { excessResolution: { kind: excess.kind, accountId: excess.accountId, reason: excess.reason } } : {}),
              } as Parameters<typeof updateOrderAction>[0],
              accessPayload,
            );
      if (result && !result.ok) {
        const split = splitErrors(result.fieldErrors ?? {});
        setErrors(split.order);
        setItemErrors(split.items);
        setMessage(result.message);
        setScrollToError((n) => n + 1);
      }
    });
  }

  const statuses = props.mode === "edit" ? (["NEW", "IN_PROGRESS", ...(props.canCancel ? (["CANCELLED"] as const) : [])] as const) : [];

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="space-y-4">
      <h1 className="font-display text-2xl font-semibold">{props.mode === "create" ? "أوردر جديد" : `تعديل الفاتورة — ${props.orderLabel}`}</h1>

      <Card title="العميل" icon={User}>
        <CustomerPicker value={draft.customer} onChange={(c) => set("customer", c)} error={errors.customer ?? errors["customer.id"] ?? errors["customer.name"]} phoneError={errors["customer.phone"]} />
      </Card>

      <Card title="بيانات الأوردر" icon={CalendarDays}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="اسم الأوردر" htmlFor="title" error={errors.title}>
            <Input id="title" value={draft.title} maxLength={150} onChange={(e) => set("title", e.target.value)} aria-invalid={errors.title ? true : undefined} placeholder="مثال: يونيفورم شركة GHE" />
          </Field>
          <Field label="كود الأوردر" htmlFor="code" error={errors.code} optional hint="لو فاضي بيظهر برقم الأوردر">
            <Input id="code" dir="ltr" value={draft.code} maxLength={40} onChange={(e) => set("code", e.target.value)} className="text-left uppercase" aria-invalid={errors.code ? true : undefined} />
          </Field>
          <Field label="تاريخ الاستلام" htmlFor="receivedDate" error={errors.receivedDate} hint="ممكن تاريخ قديم (أوردر متسجل متأخر) — مش في المستقبل">
            <Input id="receivedDate" type="date" value={draft.receivedDate} max={todayDateString()} onChange={(e) => set("receivedDate", e.target.value)} aria-invalid={errors.receivedDate ? true : undefined} />
          </Field>
          <Field label="ميعاد التسليم المتوقع" htmlFor="deliveryDate" error={errors.deliveryDate}>
            <Input id="deliveryDate" type="date" value={draft.deliveryDate} min={draft.receivedDate} onChange={(e) => set("deliveryDate", e.target.value)} aria-invalid={errors.deliveryDate ? true : undefined} />
          </Field>
        </div>
        <Field label="ملاحظات" htmlFor="notes" optional>
          <Textarea id="notes" value={draft.notes} maxLength={2000} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <DesignPicker label="مرفقات الأوردر" kind="ATTACHMENT" value={draft.attachmentIds} known={designs} onKnown={onDesigns} onChange={(ids) => set("attachmentIds", ids)} customerId={customerId} error={errors.attachmentIds} />
      </Card>

      <Card title={`بنود الفاتورة (${draft.items.length})`} icon={ReceiptText}>
        {errors.groups && <p className="text-sm text-destructive" role="alert">{errors.groups}</p>}
        <ul className="space-y-3">
          {draft.items.map((item, index) => {
            if (editing?.index === index) return null;
            const cfg = item.serviceType ? SERVICE_CONFIG[item.serviceType] : null;
            const line = itemLinePreview(item);
            const errs = { ...(item.appliesToMissing ? { appliesTo: "بند التصنيع المربوط اتشال — عدّل البند واختار تاني" } : {}), ...(itemErrors[index] ?? {}) };
            const firstError = Object.values(errs)[0];
            return (
              <li key={item.key} className={cn("rounded-2xl border bg-surface p-3.5", firstError ? "border-destructive" : "border-line")} data-error={firstError ? "true" : undefined}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-violet">
                      {item.departmentKind ? DEPARTMENT_KIND_LABELS[item.departmentKind].ar : ""} · {cfg?.label}
                    </p>
                    <p className="truncate font-semibold">{item.name || cfg?.label}</p>
                    <p className="tabular text-sm text-graphite">
                      {cfg?.pricing === "LINEAR_METER" ? `${item.fileLengthM} م × ${item.quantity} كوبيه` : `${item.quantity} ${SALE_UNIT_LABELS[item.unit] ?? ""}`} × {item.unitPrice || "—"} = <span className="font-semibold text-ink">{line === null ? "—" : formatMoney(line)}</span>
                    </p>
                    {item.placements.length > 0 && <p className="text-xs text-graphite">{item.placements.map((p) => options.find((o) => o.id === p.optionId)?.labelAr ?? "").join("، ")}</p>}
                    {item.sizesOn && item.sizes.length > 0 && <p className="text-xs text-graphite" dir="ltr">{item.sizes.filter((s) => s.quantity).map((s) => `${s.label}:${s.quantity}`).join("  ")}</p>}
                    {firstError && <p className="mt-1 text-sm text-destructive" role="alert">{firstError}</p>}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button type="button" size="icon" variant="outline" onClick={() => !editing && setEditing({ index, item })} aria-label={`عدّل البند ${index + 1}`} disabled={Boolean(editing)}>
                      <Pencil className="size-4" aria-hidden="true" />
                    </Button>
                    <Button type="button" size="icon" variant="destructive" onClick={() => removeItem(index)} aria-label={`شيل البند ${index + 1}`} disabled={Boolean(editing)}>
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {editing && (
          <ItemBuilder
            item={editing.item}
            index={editing.index}
            existing={Boolean(editing.item.id)}
            errors={itemErrors[editing.index] ?? {}}
            ctx={ctx}
            onChange={(item) => setEditing({ ...editing, item })}
            onSave={saveItem}
            onCancel={() => {
              setEditing(null);
              setItemErrors((e) => ({ ...e, [editing.index]: {} }));
            }}
          />
        )}
        {!editing && (
          <Button type="button" variant="outline" className="w-full border-dashed" onClick={() => setEditing({ index: draft.items.length, item: newItemDraft() })}>
            <Plus className="size-5" aria-hidden="true" />
            إضافة بند
          </Button>
        )}
      </Card>

      {props.mode === "create" && (
        <Card title="المقدم" icon={Wallet}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="المقدم المدفوع" htmlFor="advance" error={errors.advance} optional>
              <MoneyInput id="advance" value={draft.advance} onChange={(v) => set("advance", v)} invalid={Boolean(errors.advance)} />
            </Field>
            {advanceCents > 0n && (
              <Field label="تاريخ الدفع" htmlFor="advancePaidAt" error={errors.advancePaidAt}>
                <Input id="advancePaidAt" type="date" value={draft.advancePaidAt} max={todayDateString()} onChange={(e) => set("advancePaidAt", e.target.value)} />
              </Field>
            )}
          </div>
          {advanceCents > 0n && (
            <>
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="طريقة الدفع">
                {PAYMENT_METHODS.map((m) => (
                  <button key={m} type="button" role="radio" aria-checked={draft.advanceMethod === m} onClick={() => set("advanceMethod", m as PaymentMethod)} className={chip(draft.advanceMethod === m)}>
                    {PAYMENT_METHOD_LABELS[m]}
                  </button>
                ))}
              </div>
              {advanceBeforeTreasury ? (
                <p className="rounded-2xl bg-well p-3 text-sm text-graphite">المقدم ده قبل بداية الخزنة ({formatDateAr(cutover!)}) — جوّه الرصيد الافتتاحي، فهيتسجل من غير حساب.</p>
              ) : (
                <AccountField accounts={accounts} value={advanceAccountId} onChange={setAdvanceAccountId} direction="in" error={errors.advanceAccountId} />
              )}
            </>
          )}
        </Card>
      )}

      {props.mode === "edit" && (
        <Card title="حالة الأوردر وسبب التعديل" icon={FileText}>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="حالة الأوردر">
            {statuses.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={draft.status === s} onClick={() => set("status", s)} className={chip(draft.status === s)}>
                {ORDER_STATUS_LABELS[s]}
              </button>
            ))}
          </div>
          {errors.status && <p className="text-sm text-destructive">{errors.status}</p>}
          <Field label="سبب التعديل" htmlFor="editReason" optional hint="بيتسجل مع النسخة القديمة والجديدة من الفاتورة">
            <Input id="editReason" value={draft.editReason} maxLength={300} onChange={(e) => set("editReason", e.target.value)} />
          </Field>
          <p className="text-sm text-graphite">المدفوع لحد دلوقتي: <span className="font-semibold text-ink">{formatMoney(paidBefore)}</span> — إجمالي الفاتورة مينفعش يقل عنه إلا بقرار صريح للفرق.</p>
          {excessAmount > 0n && (
            <div className="space-y-3 rounded-xl border border-warning bg-warning-soft p-3" data-testid="excess-resolution" data-error={Object.keys(errors).some((k) => k.startsWith("excessResolution")) ? "true" : undefined}>
              <p className="text-sm font-semibold">
                العميل دفع {formatMoney(excessAmount)} زيادة عن الفاتورة الجديدة. القرار ده بيتسجل كحركة منفصلة (الدفعات الأصلية مبتتلمسش):
              </p>
              {props.canRefund ? (
                <>
                  <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="قرار الفرق">
                    {([["REFUND", "يرجع للعميل (فلوس خارجة)"], ["CREDIT", "يتسجل رصيد دائن للعميل"]] as const).map(([k, label]) => (
                      <button key={k} type="button" role="radio" aria-checked={excess.kind === k} onClick={() => setExcess((e) => ({ ...e, kind: k }))} className={chip(excess.kind === k)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  {excess.kind === "REFUND" && (props.refundAccounts?.length ?? 0) > 0 && (
                    <Field label="من حساب" htmlFor="excessAccount">
                      <select id="excessAccount" className="h-11 w-full rounded-xl border border-line bg-surface px-3" value={excess.accountId} onChange={(e) => setExcess((x) => ({ ...x, accountId: e.target.value }))}>
                        <option value="">اختار الحساب</option>
                        {props.refundAccounts!.map((a) => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </select>
                    </Field>
                  )}
                  <Field label="سبب تخفيض الفاتورة" htmlFor="excessReason">
                    <Input id="excessReason" value={excess.reason} maxLength={500} onChange={(e) => setExcess((x) => ({ ...x, reason: e.target.value }))} />
                  </Field>
                  {(errors["excessResolution.reason"] || errors["excessResolution.kind"] || errors.accountId) && <p className="text-sm text-destructive">{errors["excessResolution.reason"] ?? errors["excessResolution.kind"] ?? errors.accountId}</p>}
                </>
              ) : (
                <p className="text-sm text-destructive">ده محتاج صلاحية «يرجّع فلوس لعميل / يعمل رصيد دائن».</p>
              )}
            </div>
          )}
        </Card>
      )}

      {props.access && access && (
        <Card title="ظهور الأوردر للعمال" icon={User}>
          <OrderVisibilityPicker staff={props.access.staff} value={access} onChange={setAccess} error={errors.access} />
        </Card>
      )}

      {/* Sticky total + submit */}
      {/* Same placement as the existing order form: above the mobile bottom navigation. */}
      <div className="sticky bottom-[calc(6.5rem+env(safe-area-inset-bottom))] z-20 rounded-2xl border border-line bg-surface/95 p-3 shadow-lg backdrop-blur lg:bottom-4">
        <div className="flex flex-col gap-2">
          {props.mode === "edit" && totalChanged && (
            <label className="flex items-start gap-2 rounded-xl bg-warning-soft p-2.5 text-sm" data-error={errors.confirmPriceChange ? "true" : undefined}>
              <input type="checkbox" className="mt-0.5 size-5" checked={confirmPrice} onChange={(e) => setConfirmPrice(e.target.checked)} />
              <span>
                أكّد تعديل الإجمالي من <b>{formatMoney(originalTotal!)}</b> لـ <b>{formatMoney(total!)}</b>
                {!props.canEditPrice && <span className="block text-destructive">تعديل الأسعار محتاج صلاحية «تعديل الفاتورة».</span>}
              </span>
            </label>
          )}
          <FormMessage message={message} />
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs text-graphite">إجمالي الفاتورة (السيرفر بيحسبه)</p>
              <p className="tabular font-display text-xl font-semibold"><MoneyText>{total === null ? "—" : formatMoney(total)}</MoneyText></p>
            </div>
            <Button type="submit" size="lg" disabled={pending} className="min-w-40">
              {pending && <Loader2 className="size-5 animate-spin" aria-hidden="true" />}
              {props.mode === "create" ? "سجّل الأوردر" : "حفظ التعديل"}
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}
