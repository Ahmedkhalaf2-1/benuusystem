"use client";

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Check, Loader2, Lock, ShoppingCart } from "lucide-react";
import { advanceStageAction } from "@/app/(app)/inventory/actions";
import { StagePhotos } from "@/components/production/stage-photos";
import { formatDateTimeAr } from "@/lib/dates";
import { cn } from "@/lib/utils";
import type { MissingMaterial } from "@/server/services/workflow-service";

type Stage = {
  id: string;
  label: string;
  status: "PENDING" | "IN_PROGRESS" | "COMPLETED";
  beforeProduction: boolean;
  version: number;
  startedAt: Date | null;
  startedBy: string | null;
  completedAt: Date | null;
  completedBy: string | null;
  notes: string | null;
  attachmentIds: string[];
};

/**
 * «شريط المراحل»: the item's own workflow (from its service template) as a
 * horizontal timeline — swipe on iPhone, drag or scroll on desktop. Tapping a
 * stage means "we reached it": earlier stages are completed, that stage
 * becomes current. Tapping the current stage finishes it. Missing material
 * asks first (register the purchase, or continue knowingly).
 */
export function WorkflowTimeline({ orderId, stages, canMove, departmentId }: { orderId: string; stages: Stage[]; canMove: boolean; departmentId?: string }) {
  const current = stages.find((s) => s.status !== "COMPLETED");
  const [selected, setSelected] = useState<string>(current?.id ?? stages[stages.length - 1]?.id ?? "");
  const [target, setTarget] = useState<Stage | null>(null);
  const [notes, setNotes] = useState("");
  const [missing, setMissing] = useState<MissingMaterial[] | null>(null);
  const [message, setMessage] = useState<string>();
  const [pending, start] = useTransition();
  const scroller = useRef<HTMLOListElement>(null);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const shown = stages.find((s) => s.id === selected);

  function go(stage: Stage, confirmMissingMaterial = false) {
    setMessage(undefined);
    start(async () => {
      const complete = stage.status === "IN_PROGRESS";
      const r = await advanceStageAction({ orderId, departmentId, stageId: stage.id, expectedVersion: stage.version, complete, confirmMissingMaterial, notes: notes || undefined });
      if (!r.ok) return setMessage(r.message);
      if (r.needsConfirmation) return setMissing(r.missing);
      setMissing(null);
      setTarget(null);
      setNotes("");
    });
  }

  return (
    <div className="space-y-2" data-testid="workflow-timeline">
      <ol
        ref={scroller}
        className="-mx-1 flex cursor-grab touch-pan-x snap-x gap-0 overflow-x-auto px-1 pb-2 [scrollbar-width:thin] active:cursor-grabbing"
        onPointerDown={(e) => {
          if (e.pointerType !== "mouse" || !scroller.current) return;
          drag.current = { x: e.clientX, left: scroller.current.scrollLeft, moved: false };
        }}
        onPointerMove={(e) => {
          if (!drag.current || !scroller.current) return;
          const dx = e.clientX - drag.current.x;
          if (Math.abs(dx) > 4) drag.current.moved = true;
          scroller.current.scrollLeft = drag.current.left - dx;
        }}
        onPointerUp={() => setTimeout(() => (drag.current = null), 0)}
        onPointerLeave={() => (drag.current = null)}
      >
        {stages.map((s, i) => {
          const done = s.status === "COMPLETED";
          const now = s.status === "IN_PROGRESS" || s.id === current?.id;
          return (
            <li key={s.id} className="flex shrink-0 snap-start items-start">
              {i > 0 && <span className={cn("mt-5 h-1 w-6 rounded-full sm:w-10", done || now ? "bg-violet" : "bg-hairline")} aria-hidden="true" />}
              <button
                type="button"
                onClick={() => {
                  if (drag.current?.moved) return;
                  setSelected(s.id);
                  if (canMove) setTarget(s);
                  setMissing(null);
                }}
                aria-current={now ? "step" : undefined}
                aria-label={`${s.label} — ${done ? "خلصت" : now ? "المرحلة الحالية" : "لسه"}`}
                className="flex w-20 flex-col items-center gap-1.5 text-center sm:w-24"
              >
                <span
                  className={cn(
                    "flex size-10 items-center justify-center rounded-full text-sm font-semibold ring-2 transition-colors",
                    done ? "bg-violet text-white ring-violet" : now ? "bg-violet-soft text-violet ring-violet" : "bg-surface text-graphite ring-hairline",
                    selected === s.id && "outline-2 outline-offset-2 outline-violet",
                  )}
                >
                  {done ? <Check className="size-5" aria-hidden="true" /> : i + 1}
                </span>
                <span className={cn("text-[0.72rem] leading-tight", now ? "font-semibold text-ink" : "text-graphite")}>
                  {s.label}
                  {s.beforeProduction && !done && <Lock className="ms-0.5 inline size-3 text-warning-ink" aria-label="لازم قبل الإنتاج" />}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {target && canMove && (
        <div className="space-y-2 rounded-xl bg-well p-3" data-testid="timeline-confirm">
          <p className="text-sm font-semibold">
            {target.status === "COMPLETED"
              ? `ترجع لمرحلة «${target.label}»؟ المراحل اللي بعدها هترجع «لسه» (محتاج صلاحية تصحيح الإنتاج).`
              : target.status === "IN_PROGRESS"
                ? `خلصت مرحلة «${target.label}»؟`
                : `وصلنا لمرحلة «${target.label}»؟ المراحل اللي قبلها هتتقفل.`}
          </p>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder="ملاحظات (اختياري)" className="h-10 w-full rounded-xl border border-line bg-surface px-3 text-sm" />
          {missing && (
            <div className="rounded-xl bg-warning-soft p-3 text-sm text-warning-ink" data-testid="missing-material">
              <p className="font-semibold">خامة ناقصة للبند ده (مش متشترية أو مش موجودة في المخزن):</p>
              <ul className="mt-1 space-y-1">
                {missing.map((m) => (
                  <li key={`${m.productId}${m.size}`} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {m.name}
                      {m.size && ` مقاس ${m.size}`} — ناقص <b className="tabular">{m.missing}</b>
                    </span>
                    <Link href={`/inventory/purchases/new?productId=${m.productId}`} className="inline-flex h-8 items-center gap-1 rounded-full bg-surface px-3 text-xs font-semibold text-ink">
                      <ShoppingCart className="size-3.5" aria-hidden="true" />
                      سجّل شراء
                    </Link>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs">الكمّلة من غير الخامة مش بتسجّل شراء ولا بتخصم من المخزن.</p>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={pending} onClick={() => go(target, Boolean(missing))} className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-brand-solid px-4 text-sm font-semibold text-white disabled:opacity-50">
              {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              {missing ? "كمّل وأنا عارف إن الخامة ناقصة" : "تأكيد"}
            </button>
            <button type="button" onClick={() => (setTarget(null), setMissing(null))} className="h-10 rounded-xl px-4 text-sm font-semibold text-graphite">
              إلغاء
            </button>
          </div>
        </div>
      )}
      {message && <p className="text-sm text-red">{message}</p>}

      {shown && (shown.startedAt || shown.completedAt || shown.notes || shown.attachmentIds.length > 0 || canMove) && (
        <div className="rounded-xl border border-hairline p-2.5 text-xs text-graphite">
          <p className="font-semibold text-ink">{shown.label}</p>
          {shown.startedAt && <p>بدأت {formatDateTimeAr(shown.startedAt)} ({shown.startedBy})</p>}
          {shown.completedAt && <p>خلصت {formatDateTimeAr(shown.completedAt)} ({shown.completedBy})</p>}
          {shown.notes && <p className="text-ink">{shown.notes}</p>}
          <StagePhotos stageId={shown.id} ids={shown.attachmentIds} canAdd={canMove} departmentId={departmentId} />
        </div>
      )}
    </div>
  );
}
