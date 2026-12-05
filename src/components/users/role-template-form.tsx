"use client";

import { useActionState, useState } from "react";
import { Loader2, Wand2 } from "lucide-react";
import { applyRoleTemplateAction } from "@/app/(app)/users/actions";
import { FormMessage } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import type { Role } from "@/generated/prisma/enums";
import { ROLE_TEMPLATE_CONFIG, templatesForRole } from "@/lib/auth/role-templates";
import { cn } from "@/lib/utils";

/**
 * «قالب الدور»: sets the account's company permissions to a template in one
 * step (the owner adjusts them below afterwards). Department access is never
 * part of a template — it is granted per department and work type.
 */
export function RoleTemplateForm({ userId, role, current, version }: { userId: string; role: Role; current: string | null; version: number }) {
  const [state, action, pending] = useActionState(applyRoleTemplateAction, null);
  const templates = templatesForRole(role);
  const [chosen, setChosen] = useState(current && templates.some((t) => t.key === current) ? current : (templates[0]?.key ?? ""));
  if (templates.length === 0) return null;
  const t = ROLE_TEMPLATE_CONFIG[chosen as keyof typeof ROLE_TEMPLATE_CONFIG];
  return (
    <section className="space-y-3 rounded-2xl border border-line bg-surface p-4" aria-labelledby="template-heading">
      <h2 id="template-heading" className="flex items-center gap-2 font-display font-semibold">
        <Wand2 className="size-4 text-violet" aria-hidden="true" />
        قالب الدور
        {current && <span className="rounded-full bg-violet-soft px-2 py-0.5 text-xs font-semibold text-violet">الحالي: {ROLE_TEMPLATE_CONFIG[current as keyof typeof ROLE_TEMPLATE_CONFIG]?.label ?? current}</span>}
      </h2>
      <form
        action={action}
        className="space-y-3"
        onSubmit={(e) => {
          if (!window.confirm(`تطبيق قالب «${t?.label}» هيستبدل صلاحيات الحساب الحالية بصلاحيات القالب. الأقسام مش بتتغير. تكمل؟`)) e.preventDefault();
        }}
      >
        <input type="hidden" name="userId" value={userId} />
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="template" value={chosen} />
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="القالب">
          {templates.map((x) => (
            <button key={x.key} type="button" role="radio" aria-checked={chosen === x.key} onClick={() => setChosen(x.key)} className={cn("inline-flex min-h-11 items-center rounded-2xl px-3.5 text-sm font-semibold", chosen === x.key ? "bg-brand-solid text-white" : "bg-well ring-1 ring-hairline")}>
              {x.label}
            </button>
          ))}
        </div>
        {t && <p className="text-sm text-graphite">{t.description}</p>}
        <Button type="submit" variant="outline" disabled={pending || !chosen}>
          {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          طبّق القالب
        </Button>
        <FormMessage message={state?.message} />
      </form>
    </section>
  );
}
