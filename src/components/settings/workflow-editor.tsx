"use client";

import { useState, useTransition } from "react";
import { ArrowDown, ArrowUp, Loader2, Plus } from "lucide-react";
import { saveTemplateAction } from "@/app/(app)/inventory/actions";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/inventory/action-form";

type Stage = { id?: string; label: string; isActive: boolean; beforeProduction: boolean; onlyWithDependents: boolean };

/**
 * One workflow template: rename, (de)activate, reorder, add stages. Saving
 * never touches items already created (they keep their own copy).
 */
export function WorkflowEditor({ templateId, name, initial }: { templateId: string; name: string; initial: Stage[] }) {
  const [stages, setStages] = useState<Stage[]>(initial);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const [pending, start] = useTransition();
  const set = (i: number, patch: Partial<Stage>) => setStages((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: -1 | 1) =>
    setStages((s) => {
      const t = [...s];
      const j = i + d;
      if (j < 0 || j >= t.length) return s;
      [t[i], t[j]] = [t[j]!, t[i]!];
      return t;
    });
  return (
    <section className="space-y-3 rounded-2xl border border-line bg-surface p-4" data-testid="workflow-template">
      <h2 className="font-display font-semibold">{name}</h2>
      <ol className="space-y-2">
        {stages.map((s, i) => (
          <li key={s.id ?? `new-${i}`} className="space-y-2 rounded-xl bg-well p-2.5">
            <div className="flex items-center gap-2">
              <span className="tabular w-6 text-center text-sm text-graphite">{i + 1}</span>
              <input value={s.label} onChange={(e) => set(i, { label: e.target.value })} aria-label={`اسم المرحلة ${i + 1}`} maxLength={80} className={inputClass} />
              <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className="flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-surface disabled:opacity-30" aria-label="لفوق">
                <ArrowUp className="size-4" aria-hidden="true" />
              </button>
              <button type="button" onClick={() => move(i, 1)} disabled={i === stages.length - 1} className="flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-surface disabled:opacity-30" aria-label="لتحت">
                <ArrowDown className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 ps-8 text-sm">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={s.isActive} onChange={(e) => set(i, { isActive: e.target.checked })} className="size-4" />
                مفعّلة
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={s.beforeProduction} onChange={(e) => set(i, { beforeProduction: e.target.checked })} className="size-4" />
                لازم قبل تسجيل الإنتاج
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={s.onlyWithDependents} onChange={(e) => set(i, { onlyWithDependents: e.target.checked })} className="size-4" />
                بس لو البند بيسلّم قطع لأقسام تانية
              </label>
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => setStages((s) => [...s, { label: "", isActive: true, beforeProduction: false, onlyWithDependents: false }])}>
          <Plus className="size-4" aria-hidden="true" />
          مرحلة جديدة
        </Button>
        <Button
          type="button"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const r = await saveTemplateAction({ templateId, stages });
              setMessage("ok" in r && r.ok ? { ok: true, text: "اتحفظ ✓ — الأوردرات الجديدة بس هتاخد التعديل" } : { ok: false, text: ("message" in r && r.message) || "مقدرناش نحفظ" });
            })
          }
        >
          {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          حفظ المراحل
        </Button>
        {message && <span className={message.ok ? "text-sm font-semibold text-success-ink" : "text-sm text-red"}>{message.text}</span>}
      </div>
    </section>
  );
}
