"use client";

import { useRef, useState, useTransition } from "react";
import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { adjustCountLineAction, checkCountLineAction, closeCountAction } from "@/app/(app)/inventory/actions";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { cn } from "@/lib/utils";

type Line = {
  id: string;
  product: { id: string; name: string; variant: string | null };
  department: string | null;
  size: string;
  unit: string;
  recorded: string;
  counted: string | null;
  difference: string | null;
  checked: boolean;
  checkedBy: string | null;
  reason: string | null;
  notes: string | null;
  adjusted: boolean;
  postingDate?: string | null;
};

const fmt = (v: string, unit: string) => formatStock(decimalToMilli(v), unit);

/**
 * The count sheet: products awaiting inspection on top; ✓ moves a product to
 * «اتعد» and jumps to the next one. «عجز / زيادة» opens the reason. Approving a
 * difference posts ONE adjustment (the server refuses a second one).
 */
export function CountSheet({ count, canCount, canAdjust, today }: { count: { id: string; status: string; lines: Line[] }; canCount: boolean; canAdjust: boolean; today: string }) {
  /** Business date the approved adjustments are posted on (a closed month is refused by the server). */
  const [postingDate, setPostingDate] = useState(today);
  const [values, setValues] = useState<Record<string, string>>({});
  const [shortage, setShortage] = useState<string | null>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string>();
  const [, start] = useTransition();
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const pending = count.lines.filter((l) => !l.checked);
  const done = count.lines.filter((l) => l.checked);

  function check(line: Line) {
    const counted = values[line.id] ?? line.recorded;
    setBusy(line.id);
    start(async () => {
      const r = await checkCountLineAction({ countId: count.id, lineId: line.id, countedQuantity: counted, reason: reason[line.id], notes: notes[line.id] });
      setBusy(null);
      if (!r.ok) {
        const msg = r.fieldErrors?.reason?.[0] ?? Object.values(r.fieldErrors ?? {})[0]?.[0] ?? r.message ?? "";
        setErrors((e) => ({ ...e, [line.id]: msg }));
        if (r.fieldErrors?.reason) setShortage(line.id);
        return;
      }
      setErrors((e) => ({ ...e, [line.id]: "" }));
      setShortage(null);
      // Advance to the next product still waiting.
      const next = pending.find((l) => l.id !== line.id);
      if (next) setTimeout(() => inputs.current[next.id]?.focus(), 50);
    });
  }

  function adjust(line: Line) {
    setBusy(line.id);
    start(async () => {
      const r = await adjustCountLineAction({ countId: count.id, lineId: line.id, postingDate });
      setBusy(null);
      if (!r.ok) setErrors((e) => ({ ...e, [line.id]: r.message ?? "" }));
    });
  }

  return (
    <div className="space-y-5">
      <section aria-labelledby="pending-h">
        <h2 id="pending-h" className="mb-2 font-display font-semibold">
          مستني الجرد <span className="tabular text-graphite">({pending.length})</span>
        </h2>
        {pending.length === 0 ? (
          <p className="rounded-xl bg-green-soft px-3 py-2 text-sm font-semibold text-green-ink">كل المنتجات اتعدّت.</p>
        ) : (
          <ul className="space-y-2" data-testid="count-pending">
            {pending.map((l) => (
              <li key={l.id} className="rounded-2xl border border-line bg-surface p-3">
                <div className="flex flex-wrap items-center gap-3">
                  {canCount && (
                    <button type="button" onClick={() => check(l)} disabled={busy === l.id} aria-label={`اتعد ${l.product.name}`} className="flex size-9 shrink-0 items-center justify-center rounded-lg border-2 border-violet text-violet hover:bg-violet-soft">
                      {busy === l.id ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
                    </button>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">
                      {l.product.name}
                      {l.product.variant && <span className="text-graphite"> · {l.product.variant}</span>}
                      {l.size && <span dir="ltr"> {l.size}</span>}
                    </p>
                    <p className="text-xs text-graphite">
                      {l.department ?? "من غير قسم"} · المسجل <b className="tabular text-ink">{fmt(l.recorded, l.unit)}</b>
                    </p>
                  </div>
                  {canCount && (
                    <>
                      <label className="flex items-center gap-1.5 text-xs text-graphite">
                        الفعلي
                        <input
                          ref={(el) => {
                            inputs.current[l.id] = el;
                          }}
                          inputMode="decimal"
                          dir="ltr"
                          value={values[l.id] ?? ""}
                          placeholder={l.recorded}
                          onChange={(e) => setValues((v) => ({ ...v, [l.id]: e.target.value }))}
                          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), check(l))}
                          className="tabular h-10 w-24 rounded-xl border border-line bg-surface px-2 text-center text-base"
                        />
                      </label>
                      <button type="button" onClick={() => setShortage(shortage === l.id ? null : l.id)} className="inline-flex h-10 items-center gap-1 rounded-xl bg-warning-soft px-3 text-xs font-semibold text-warning-ink">
                        <AlertTriangle className="size-3.5" aria-hidden="true" />
                        عجز / زيادة
                      </button>
                    </>
                  )}
                </div>
                {shortage === l.id && (
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <input value={reason[l.id] ?? ""} onChange={(e) => setReason((r) => ({ ...r, [l.id]: e.target.value }))} maxLength={200} placeholder="السبب (مطلوب لو في فرق)" aria-label="سبب الفرق" className="h-10 rounded-xl border border-line bg-surface px-3 text-sm" />
                    <input value={notes[l.id] ?? ""} onChange={(e) => setNotes((r) => ({ ...r, [l.id]: e.target.value }))} maxLength={500} placeholder="ملاحظات" aria-label="ملاحظات" className="h-10 rounded-xl border border-line bg-surface px-3 text-sm" />
                  </div>
                )}
                {errors[l.id] && <p className="mt-1 text-sm text-red">{errors[l.id]}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="done-h">
        <h2 id="done-h" className="mb-2 font-display font-semibold">
          اتعد <span className="tabular text-graphite">({done.length})</span>
        </h2>
        {canAdjust && (
          <label className="mb-2 flex items-center gap-2 text-sm">
            تاريخ ترحيل التسويات
            <input type="date" value={postingDate} max={today} onChange={(e) => setPostingDate(e.target.value)} className="h-9 rounded-xl border border-line bg-surface px-2" />
          </label>
        )}
        <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
          <table className="w-full min-w-[40rem] text-sm" data-testid="count-done">
            <thead className="bg-well text-xs text-graphite">
              <tr className="[&>th]:px-2 [&>th]:py-2 [&>th]:text-start">
                <th>القسم</th>
                <th>المنتج</th>
                <th>المسجل</th>
                <th>الفعلي</th>
                <th>عجز / زيادة</th>
                <th>السبب والملاحظات</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {done.map((l) => {
                const diff = l.difference ? decimalToMilli(l.difference) : 0n;
                return (
                  <tr key={l.id} className="[&>td]:px-2 [&>td]:py-1.5">
                    <td>{l.department ?? "—"}</td>
                    <td className="font-semibold">
                      {l.product.name}
                      {l.size && <span dir="ltr"> {l.size}</span>}
                    </td>
                    <td className="tabular">{fmt(l.recorded, l.unit)}</td>
                    <td className="tabular">{l.counted ? fmt(l.counted, l.unit) : "—"}</td>
                    <td className={cn("tabular font-semibold", diff < 0n ? "text-red" : diff > 0n ? "text-success-ink" : "text-graphite")}>{diff === 0n ? "مطابق" : `${diff < 0n ? "عجز" : "زيادة"} ${formatStock(diff < 0n ? -diff : diff, l.unit)}`}</td>
                    <td className="text-xs">
                      {l.reason}
                      {l.notes && ` — ${l.notes}`}
                      {l.checkedBy && <span className="block text-graphite">{l.checkedBy}</span>}
                    </td>
                    <td>
                      {diff !== 0n &&
                        (l.adjusted ? (
                          <span className="text-xs font-semibold text-success-ink">اتسوّى في المخزن{l.postingDate && ` (${l.postingDate})`}</span>
                        ) : (
                          canAdjust && (
                            <button type="button" disabled={busy === l.id} onClick={() => adjust(l)} className="h-9 rounded-xl bg-brand-solid px-3 text-xs font-semibold text-white disabled:opacity-50">
                              اعتماد التسوية
                            </button>
                          )
                        ))}
                      {errors[l.id] && <p className="text-xs text-red">{errors[l.id]}</p>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {canCount && (
        <button
          type="button"
          onClick={() =>
            start(async () => {
              const r = await closeCountAction({ countId: count.id });
              setMessage(r.ok ? "الجرد اتقفل واتحفظ." : r.message);
            })
          }
          className="h-11 rounded-xl border border-line px-4 font-semibold"
        >
          قفل الجرد وحفظ التقرير
        </button>
      )}
      {message && <p className="text-sm">{message}</p>}
    </div>
  );
}
