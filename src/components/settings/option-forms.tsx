"use client";

import { useActionState } from "react";
import { Loader2, Plus } from "lucide-react";
import { createOptionAction, updateOptionAction } from "@/app/(app)/settings/options/actions";
import { Field, FormMessage } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function CreateOptionForm({ category, parents }: { category: string; parents?: { id: string; label: string }[] }) {
  const [state, action, pending] = useActionState(createOptionAction, null);
  return (
    <form action={action} className="grid gap-3 rounded-2xl border border-line bg-surface p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <input type="hidden" name="category" value={category} />
      <Field label="الاسم بالعربي" htmlFor="new-label-ar" error={state?.fieldErrors?.labelAr?.[0]}>
        <Input id="new-label-ar" name="labelAr" required maxLength={80} />
      </Field>
      <Field label="الاسم بالإنجليزي" htmlFor="new-label-en" optional error={state?.fieldErrors?.labelEn?.[0]}>
        <Input id="new-label-en" name="labelEn" dir="ltr" maxLength={80} className="text-left" />
      </Field>
      {parents && parents.length > 0 && (
        <Field label="خاص بنوع" htmlFor="new-parent" optional hint="فاضي = لكل الأنواع" className="sm:col-span-2" error={state?.fieldErrors?.parentId?.[0]}>
          <select id="new-parent" name="parentId" className="h-12 w-full rounded-xl border border-input bg-surface px-3 text-base">
            <option value="">لكل الأنواع</option>
            {parents.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Button type="submit" disabled={pending} className="h-12">
        {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Plus className="size-4" aria-hidden="true" />}
        إضافة
      </Button>
      <FormMessage message={state?.fieldErrors ? undefined : state?.message} />
    </form>
  );
}

export function OptionRow({
  id,
  category,
  labelAr,
  labelEn,
  isActive,
  sortOrder,
  uses,
  parentLabel,
}: {
  id: string;
  category: string;
  labelAr: string;
  labelEn: string | null;
  isActive: boolean;
  sortOrder: number;
  uses: number;
  parentLabel: string | null;
}) {
  const [state, action, pending] = useActionState(updateOptionAction, null);
  return (
    <li className={cn("rounded-2xl border border-line bg-surface p-3", !isActive && "opacity-70")}>
      <form action={action} className="grid gap-2 sm:grid-cols-[1fr_1fr_5rem_auto] sm:items-end">
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="category" value={category} />
        <Field label="عربي" htmlFor={`ar-${id}`} error={state?.fieldErrors?.labelAr?.[0]}>
          <Input id={`ar-${id}`} name="labelAr" defaultValue={labelAr} required maxLength={80} />
        </Field>
        <Field label="English" htmlFor={`en-${id}`}>
          <Input id={`en-${id}`} name="labelEn" defaultValue={labelEn ?? ""} dir="ltr" maxLength={80} className="text-left" />
        </Field>
        <Field label="الترتيب" htmlFor={`sort-${id}`}>
          <Input id={`sort-${id}`} name="sortOrder" defaultValue={sortOrder} inputMode="numeric" dir="ltr" className="text-left" />
        </Field>
        <Button type="submit" variant="outline" disabled={pending} className="h-12">
          حفظ
        </Button>
      </form>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-graphite">
        <span>مستخدم في {uses} بند</span>
        {parentLabel && <span>خاص بـ «{parentLabel}»</span>}
        {!isActive && <span className="font-semibold text-red">متوقف</span>}
        <form action={action} className="ms-auto">
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="category" value={category} />
          <input type="hidden" name="isActive" value={isActive ? "no" : "yes"} />
          <button type="submit" disabled={pending} className={cn("text-sm font-semibold", isActive ? "text-red" : "text-violet")}>
            {isActive ? "إيقاف" : "تشغيل تاني"}
          </button>
        </form>
      </div>
      <FormMessage message={state?.fieldErrors ? undefined : state?.message} />
    </li>
  );
}
