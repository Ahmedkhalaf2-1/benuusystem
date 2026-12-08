"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, CircleDashed, Factory, Loader2, Truck } from "lucide-react";
import { recordDeliveryBatchAction, recordProductionBatchAction } from "@/app/(app)/orders/production-actions";
import { FormMessage } from "@/components/forms/field";
import { Input } from "@/components/ui/input";
import type { QuantityUnit } from "@/generated/prisma/enums";
import { formatNumber, normalizeDigits } from "@/lib/numbers";
import { UNIT_LABELS } from "@/lib/orders/labels";
import { newRequestId } from "@/lib/request-id";
import { cn } from "@/lib/utils";
import type { GroupProgress } from "@/server/services/production-service";

type Kind = "production" | "delivery";
type Mode = "FULL" | "PARTIAL";

const COPY = {
  production: { full: "تم إنتاج الكمية بالكامل", partial: "تم إنتاج جزء من الكمية", done: "اتعمل", save: "حفظ الإنتاج", icon: Factory },
  delivery: { full: "تم تسليم الأوردر بالكامل", partial: "تم تسليم جزء من الأوردر", done: "اتسلم", save: "حفظ التسليم", icon: Truck },
} as const;

/** One input key per (item, placement?, size?). */
const keyOf = (g: string, p?: string, s?: string) => [g, p ?? "", s ?? ""].join("|");

/**
 * «تسجيل إنتاج» / «تسجيل تسليم» for a whole order: two big choices (all / part).
 * Partial: tick items (and, for production, their placements); each ticked
 * placement or size gets its own quantity. The server re-checks every number
 * in one transaction (caps, stock, gates) and refuses duplicates.
 */
export function BatchForm({ kind, orderId, unit, groups, today, departmentId }: { kind: Kind; orderId: string; unit: QuantityUnit; groups: GroupProgress[]; today: string; departmentId?: string }) {
  const router = useRouter();
  const [requestId, setRequestId] = useState(newRequestId);
  const [mode, setMode] = useState<Mode | "">("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [placements, setPlacements] = useState<Set<string>>(new Set());
  const [values, setValues] = useState<Record<string, string>>({});
  /** Delivery only: placement handovers (operational, per placement / size), kept apart from garments. */
  const [handed, setHanded] = useState<Record<string, string>>({});
  const [date, setDate] = useState(today);
  const [notes, setNotes] = useState("");
  const [message, setMessage] = useState<string>();
  const [skipped, setSkipped] = useState<{ label: string; reason: string }[] | null>(null);
  const [pending, start] = useTransition();
  const u = UNIT_LABELS[unit];
  const c = COPY[kind];

  // Delivery: decoration items leave with their manufacturing item's garments.
  const items = useMemo(() => (kind === "delivery" ? groups.filter((g) => !g.dependency) : groups), [groups, kind]);
  const left = (g: { quantity: number; ready: number; delivered: number }) => (kind === "production" ? g.quantity - g.ready : g.quantity - g.delivered);
  const open = items.filter((g) => left(g) > 0);

  const toggle = (set: Set<string>, id: string, update: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    update(next);
    setMessage(undefined);
  };

  function lines() {
    const out: { orderGroupId: string; placementId?: string; sizeId?: string; quantity: number }[] = [];
    for (const g of open.filter((x) => picked.has(x.id))) {
      const units = (pid?: string) => {
        const p = g.placements.find((x) => x.id === pid);
        const perSize = g.sizes.length > 0 && !(p && p.quantity < g.quantity);
        return perSize ? g.sizes.map((s) => s.id) : [undefined];
      };
      const targets = kind === "production" && g.placements.length > 0 ? g.placements.filter((p) => placements.has(`${g.id}|${p.id}`)).map((p) => p.id) : [undefined];
      for (const pid of targets) {
        for (const sid of units(pid)) {
          const raw = normalizeDigits(values[keyOf(g.id, pid, sid)] ?? "").trim();
          if (!raw) continue;
          const q = Number(raw);
          if (!Number.isInteger(q) || q <= 0) throw new Error(`اكتب عدد صحيح في «${g.label}»`);
          out.push({ orderGroupId: g.id, ...(pid ? { placementId: pid } : {}), ...(sid ? { sizeId: sid } : {}), quantity: q });
        }
      }
    }
    return out;
  }

  function handoverLines() {
    const out: { orderGroupId: string; placementId: string; sizeId?: string; quantity: number }[] = [];
    for (const [k, raw] of Object.entries(handed)) {
      const v = normalizeDigits(raw).trim();
      if (!v) continue;
      const q = Number(v);
      if (!Number.isInteger(q) || q <= 0) throw new Error("اكتب عدد صحيح في تسليم شغل المكان");
      const [orderGroupId, placementId, sizeId] = k.split("|");
      if (!picked.has(orderGroupId!)) continue;
      out.push({ orderGroupId: orderGroupId!, placementId: placementId!, ...(sizeId ? { sizeId } : {}), quantity: q });
    }
    return out;
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending || !mode) return;
    let payloadLines: ReturnType<typeof lines> = [];
    let handovers: ReturnType<typeof handoverLines> = [];
    if (mode === "PARTIAL") {
      try {
        payloadLines = lines();
        if (kind === "delivery") handovers = handoverLines();
      } catch (e) {
        return setMessage((e as Error).message);
      }
      if (payloadLines.length === 0 && handovers.length === 0) return setMessage(kind === "production" ? "اختار البند والمكان واكتب الكمية اللي اتعملت" : "اختار البند واكتب الكمية اللي اتسلمت");
    }
    setMessage(undefined);
    start(async () => {
      const result =
        kind === "production"
          ? await recordProductionBatchAction({ orderId, idempotencyKey: requestId, mode, date, notes, lines: payloadLines })
          : await recordDeliveryBatchAction({ orderId, idempotencyKey: requestId, mode, deliveredAt: date, notes, lines: payloadLines, handovers }, departmentId);
      if (!result.ok) {
        const first = Object.values(result.fieldErrors ?? {})[0]?.[0];
        setMessage(first ?? result.message);
        return;
      }
      if (result.skipped.length > 0) {
        setSkipped(result.skipped);
        setRequestId(newRequestId());
        router.refresh();
        return;
      }
      router.push(departmentId ? `/departments/${departmentId}/orders/${orderId}` : `/orders/${orderId}?saved=${kind === "production" ? "ready" : "delivered"}#production`);
    });
  }

  if (open.length === 0) {
    return <p className="rounded-2xl bg-green-soft px-4 py-3.5 text-sm font-semibold text-green-ink">{kind === "production" ? "كل البنود اتسجل إنتاجها بالكامل." : "كل البنود اتسلمت بالكامل."}</p>;
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4" data-testid={`${kind}-batch-form`}>
      <div role="radiogroup" aria-label="نوع التسجيل" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {(["FULL", "PARTIAL"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            onClick={() => {
              setMode(m);
              setMessage(undefined);
            }}
            className={cn(
              "flex min-h-16 items-center gap-3 rounded-2xl px-4 text-start font-display text-[1rem] font-semibold transition-[background-color,box-shadow] active:scale-[0.98]",
              mode === m ? "bg-violet-soft text-violet ring-2 ring-violet" : "bg-surface ring-1 ring-line hover:ring-violet/40",
            )}
          >
            {m === "FULL" ? <CheckCircle2 className="size-6 shrink-0" aria-hidden="true" /> : <CircleDashed className="size-6 shrink-0" aria-hidden="true" />}
            {m === "FULL" ? c.full : c.partial}
          </button>
        ))}
      </div>

      {mode === "FULL" && (
        <section className="rounded-2xl border border-line bg-surface p-4">
          <p className="mb-2 text-sm text-graphite">{kind === "production" ? "هيتسجل الباقي بس من كل بند (اللي اتسجل قبل كده مش هيتكرر):" : "هيتسلم الباقي من كل بند — بشرط إن إنتاجه يكون خلص:"}</p>
          <ul className="space-y-1.5 text-sm">
            {open.map((g) => (
              <li key={g.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate font-semibold">{g.label}</span>
                <span className="tabular shrink-0 text-graphite">
                  الباقي {formatNumber(left(g))} {u}
                  {kind === "delivery" && g.ready < g.quantity && <b className="ms-1.5 text-danger-ink">(الإنتاج مش كامل)</b>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {mode === "PARTIAL" && (
        <ul className="space-y-2.5">
          {open.map((g) => {
            const on = picked.has(g.id);
            return (
              <li key={g.id} className={cn("rounded-2xl border bg-surface", on ? "border-violet" : "border-line")}>
                <label className="flex min-h-14 cursor-pointer items-center gap-3 px-4 py-3">
                  <input type="checkbox" className="size-5 shrink-0 accent-[var(--color-violet)]" checked={on} onChange={() => toggle(picked, g.id, setPicked)} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{g.label}</span>
                    <span className="block text-xs text-graphite">{g.description}</span>
                  </span>
                  <span className="tabular grid shrink-0 grid-cols-3 gap-2 text-center text-[0.7rem] text-graphite">
                    <span>
                      المطلوب
                      <b className="block text-sm text-ink">{formatNumber(g.quantity)}</b>
                    </span>
                    <span>
                      {c.done}
                      <b className="block text-sm text-ink">{formatNumber(kind === "production" ? g.ready : g.delivered)}</b>
                    </span>
                    <span>
                      الباقي
                      <b className="block text-sm text-violet">{formatNumber(left(g))}</b>
                    </span>
                  </span>
                </label>
                {on && (
                  <div className="space-y-3 border-t border-hairline px-4 py-3">
                    {g.placements.length > 0 && kind === "production" ? (
                      <>
                        <p className="text-xs text-graphite">اختار الأماكن اللي اتشغلت (القطعة بتتحسب مرة واحدة لما كل أماكنها تخلص):</p>
                        <div className="flex flex-wrap gap-2">
                          {g.placements.map((p) => {
                            const id = `${g.id}|${p.id}`;
                            const done = g.placement[p.id] ?? 0;
                            return (
                              <button
                                key={p.id}
                                type="button"
                                aria-pressed={placements.has(id)}
                                onClick={() => toggle(placements, id, setPlacements)}
                                className={cn("inline-flex h-10 items-center gap-1.5 rounded-full px-3.5 text-sm font-semibold", placements.has(id) ? "bg-violet text-white" : "bg-well text-ink")}
                              >
                                {p.label}
                                <span className="tabular text-xs opacity-80">
                                  {formatNumber(done)}/{formatNumber(p.quantity)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                        {g.placements
                          .filter((p) => placements.has(`${g.id}|${p.id}`))
                          .map((p) => (
                            <Quantities key={p.id} title={p.label} g={g} placementId={p.id} values={values} setValues={setValues} unitLabel={u} kind={kind} />
                          ))}
                      </>
                    ) : (
                      <>
                        {kind === "delivery" && g.placements.length > 0 && (
                          <p className="text-xs text-graphite">
                            الأماكن: {g.placements.map((p) => `${p.label} (${c.done === "اتسلم" ? "اتعمل" : c.done} ${formatNumber(g.placement[p.id] ?? 0)})`).join("، ")} — التسليم بعدد القطع (القطعة مرة واحدة بكل أماكنها).
                          </p>
                        )}
                        <Quantities g={g} values={values} setValues={setValues} unitLabel={u} kind={kind} />
                        {kind === "delivery" && g.placements.length > 0 && (
                          <details className="rounded-xl bg-well p-3" data-testid="placement-handovers">
                            <summary className="cursor-pointer text-sm font-semibold">تسليم شغل مكان (داخلي — مش قطع للعميل)</summary>
                            <div className="mt-2 grid gap-2 sm:grid-cols-2">
                              {g.placements.flatMap((p) =>
                                (g.sizes.length > 0 ? g.sizes.map((s) => ({ sid: s.id as string | undefined, label: `${p.label} — مقاس ${s.label}`, done: s.placement[p.id] ?? 0 })) : [{ sid: undefined as string | undefined, label: p.label, done: g.placement[p.id] ?? 0 }]).map((r) => {
                                  const k = [g.id, p.id, r.sid ?? ""].join("|");
                                  return (
                                    <label key={k} className="flex flex-col gap-1 text-xs text-graphite">
                                      <span>
                                        {r.label} — اتعمل <b className="tabular text-ink">{formatNumber(r.done)}</b>
                                      </span>
                                      <Input inputMode="numeric" value={handed[k] ?? ""} onChange={(e) => setHanded({ ...handed, [k]: e.target.value })} placeholder="0" aria-label={`تسليم ${r.label}`} className="tabular h-10 text-center" />
                                    </label>
                                  );
                                }),
                              )}
                            </div>
                          </details>
                        )}
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {mode && (
        <div className="grid grid-cols-1 gap-3 rounded-2xl border border-line bg-surface p-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-semibold">التاريخ</span>
            <Input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-semibold">ملاحظات</span>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="اختياري" maxLength={500} />
          </label>
        </div>
      )}

      {skipped && (
        <div className="rounded-2xl bg-warning-soft px-4 py-3 text-sm text-warning-ink" data-testid="batch-skipped">
          <p className="font-semibold">اتسجل الباقي. البنود دي متسجلتش لسه:</p>
          <ul className="mt-1 list-disc ps-5">
            {skipped.map((s) => (
              <li key={s.label}>
                {s.label}: {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      <FormMessage message={message} />
      <div className="sticky bottom-[calc(6.5rem+env(safe-area-inset-bottom))] z-20 lg:bottom-4">
        <button type="submit" disabled={pending || !mode} className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-solid font-display text-lg font-semibold text-white transition-transform active:scale-[0.98] disabled:opacity-50">
          {pending ? <Loader2 className="size-5 animate-spin" aria-hidden="true" /> : <c.icon className="size-5" aria-hidden="true" />}
          {c.save}
        </button>
      </div>
    </form>
  );
}

/** Quantity inputs of one item (or one placement of it): one per size, or one for the item. */
function Quantities({
  g,
  placementId,
  title,
  values,
  setValues,
  unitLabel,
  kind,
}: {
  g: GroupProgress;
  placementId?: string;
  title?: string;
  values: Record<string, string>;
  setValues: (v: Record<string, string>) => void;
  unitLabel: string;
  kind: Kind;
}) {
  const p = g.placements.find((x) => x.id === placementId);
  const perSize = g.sizes.length > 0 && !(p && p.quantity < g.quantity);
  const remainingOf = (c: { quantity: number; ready: number; delivered: number; placement: Record<string, number> }, cap: number) =>
    kind === "delivery" ? c.ready - c.delivered : p ? cap - (c.placement[p.id] ?? 0) : c.quantity - c.ready;
  const rows = perSize
    ? g.sizes.map((s) => ({ sid: s.id as string | undefined, label: `مقاس ${s.label}`, max: remainingOf(s, s.quantity) }))
    : [{ sid: undefined as string | undefined, label: title ?? "الكمية", max: remainingOf(g, p ? p.quantity : g.quantity) }];
  return (
    <div className="space-y-2">
      {perSize && title && <p className="text-sm font-semibold">{title}</p>}
      <div className={cn("grid gap-2", perSize ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-1")}>
        {rows.map((r) => {
          const k = keyOf(g.id, placementId, r.sid);
          return (
            <label key={k} className="flex flex-col gap-1 text-xs text-graphite">
              <span>
                {r.label} — {kind === "delivery" ? "المتاح" : "الباقي"} <b className="tabular text-ink">{formatNumber(Math.max(0, r.max))}</b> {unitLabel}
              </span>
              <Input
                inputMode="numeric"
                value={values[k] ?? ""}
                disabled={r.max <= 0}
                onChange={(e) => setValues({ ...values, [k]: e.target.value })}
                placeholder="0"
                aria-label={`${g.label} ${title ?? ""} ${r.label}`}
                className="tabular h-11 text-center text-lg font-semibold"
              />
            </label>
          );
        })}
      </div>
    </div>
  );
}
