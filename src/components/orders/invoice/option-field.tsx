"use client";

import { useState } from "react";
import { Check, Loader2, Plus } from "lucide-react";
import { OPTION_CATEGORY_CONFIG, type OptionCategory, type OptionView } from "@/lib/options/categories";
import { cn } from "@/lib/utils";
import { chip } from "../order-form-parts";

/**
 * One option question of the progressive item form: tap chips to choose
 * (one or several), and — with permission — «+» to add a missing choice
 * right here. A new choice is saved on the server (duplicates return the
 * existing one) and is selected immediately; it is offered in later orders.
 *
 * `parentIds`: options limited to a parent (e.g. a vinyl colour of one vinyl
 * type) are only offered when that parent is chosen.
 */
export function OptionField({
  id,
  label,
  category,
  options,
  value,
  multiple,
  required,
  error,
  parentIds,
  canAdd,
  onChange,
  onCreated,
}: {
  id: string;
  label: string;
  category: OptionCategory;
  options: OptionView[];
  value: string[];
  multiple: boolean;
  required: boolean;
  error?: string;
  parentIds?: string[];
  canAdd: boolean;
  onChange: (ids: string[]) => void;
  onCreated: (option: OptionView) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState<string>();
  const shown = options.filter((o) => o.category === category && (o.isActive || value.includes(o.id)) && (!o.parentId || (parentIds ?? []).includes(o.parentId)));
  const allowAdd = canAdd && OPTION_CATEGORY_CONFIG[category].inlineAdd;

  function toggle(optionId: string) {
    if (multiple) onChange(value.includes(optionId) ? value.filter((v) => v !== optionId) : [...value, optionId]);
    else onChange(value[0] === optionId && !required ? [] : [optionId]);
  }

  async function add() {
    const labelAr = text.trim();
    if (!labelAr || saving) return;
    setSaving(true);
    setAddError(undefined);
    try {
      const response = await fetch("/api/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category, labelAr }),
      });
      const body = (await response.json()) as { ok: boolean; data?: { option: OptionView }; error?: { message: string; fieldErrors?: Record<string, string[]> } };
      if (!body.ok || !body.data) {
        setAddError(body.error?.fieldErrors?.labelAr?.[0] ?? body.error?.message ?? "مقدرناش نضيف الاختيار");
        return;
      }
      onCreated(body.data.option);
      onChange(multiple ? [...new Set([...value, body.data.option.id])] : [body.data.option.id]);
      setText("");
      setAdding(false);
    } catch {
      setAddError("مفيش اتصال — حاول تاني");
    } finally {
      setSaving(false);
    }
  }

  return (
    <fieldset className="space-y-2" data-error={error ? "true" : undefined} aria-invalid={error ? true : undefined}>
      <legend className="mb-2 flex items-baseline gap-1.5 text-sm font-semibold text-ink">
        {label}
        {!required && <span className="text-xs font-normal text-muted-foreground">(اختياري)</span>}
        {multiple && <span className="text-xs font-normal text-muted-foreground">— ممكن أكتر من اختيار</span>}
      </legend>
      <div className="flex flex-wrap gap-2" role={multiple ? "group" : "radiogroup"} aria-label={label} id={id}>
        {shown.map((o) => {
          const on = value.includes(o.id);
          return (
            <button key={o.id} type="button" role={multiple ? "checkbox" : "radio"} aria-checked={on} onClick={() => toggle(o.id)} className={cn(chip(on), "min-h-11 px-3 text-[0.9rem]", !o.isActive && "opacity-60")}>
              {on && <Check className="size-4" aria-hidden="true" />}
              <bdi>{o.labelAr}</bdi>
            </button>
          );
        })}
        {shown.length === 0 && !allowAdd && <p className="text-sm text-muted-foreground">مفيش اختيارات متاحة — كلّم المدير يضيفها من الإعدادات.</p>}
        {allowAdd && !adding && (
          <button type="button" onClick={() => setAdding(true)} className="inline-flex min-h-11 items-center gap-1 rounded-2xl border border-dashed border-violet/50 px-3 text-sm font-semibold text-violet hover:bg-violet-soft" aria-label={`إضافة ${label}`}>
            <Plus className="size-4" aria-hidden="true" />
            إضافة
          </button>
        )}
      </div>
      {adding && (
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void add();
              }
              if (e.key === "Escape") setAdding(false);
            }}
            maxLength={80}
            placeholder={`اسم ${label} الجديد`}
            aria-label={`اسم ${label} الجديد`}
            className="h-11 min-w-0 flex-1 rounded-xl border border-input bg-surface px-3 text-base outline-none focus-visible:border-violet focus-visible:ring-3 focus-visible:ring-violet/25"
          />
          <button type="button" onClick={() => void add()} disabled={saving || !text.trim()} className="inline-flex h-11 shrink-0 items-center gap-1 rounded-xl bg-panel px-4 text-sm font-semibold text-on-panel disabled:opacity-50">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            حفظ
          </button>
          <button type="button" onClick={() => setAdding(false)} className="h-11 shrink-0 px-2 text-sm text-graphite">
            إلغاء
          </button>
        </div>
      )}
      {(addError || error) && (
        <p className="text-sm text-destructive" role="alert">
          {addError ?? error}
        </p>
      )}
    </fieldset>
  );
}
