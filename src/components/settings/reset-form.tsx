"use client";

import { useActionState, useState } from "react";
import { Loader2 } from "lucide-react";
import { resetSystemAction } from "@/app/(app)/account/actions";
import { PasswordInput } from "@/components/account/password-input";
import { inputClass } from "@/components/inventory/action-form";

/** Owner reset: current password + the exact phrase + a last confirm. One request at a time. */
export function ResetForm({ phrase }: { phrase: string }) {
  const [state, action, pending] = useActionState(resetSystemAction, null);
  const [typed, setTyped] = useState("");
  const error = state && !state.ok ? (Object.values(state.fieldErrors ?? {})[0]?.[0] ?? state.message) : undefined;
  return (
    <form action={action} className="space-y-3" onSubmit={(e) => { if (!window.confirm("آخر تأكيد: كل البيانات التشغيلية والمالية هتتمسح نهائيًا. متأكد؟")) e.preventDefault(); }} data-testid="reset-form">
      <PasswordInput name="password" label="كلمة السر الحالية" autoComplete="current-password" />
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-semibold">اكتب: «{phrase}»</span>
        <input name="phrase" value={typed} onChange={(e) => setTyped(e.target.value)} required className={inputClass} />
      </label>
      <button type="submit" disabled={pending || typed !== phrase} className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-danger-solid font-display font-semibold text-white disabled:opacity-40">
        {pending && <Loader2 className="size-5 animate-spin" aria-hidden="true" />}
        تصفير بيانات النظام
      </button>
      {error && <p className="rounded-xl bg-red-soft p-2.5 text-sm text-red" role="alert">{error}</p>}
      {state?.ok && state.result && (
        <p className="rounded-xl bg-green-soft p-2.5 text-sm text-green-ink" role="status" data-testid="reset-done">
          اتصفّر النظام: {state.result.tablesCleared} جدول، {state.result.usersRemoved} مستخدم، {state.result.filesRemoved} ملف. الأوردرات والأرصدة دلوقتي صفر.
        </p>
      )}
    </form>
  );
}
