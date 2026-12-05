"use client";

import { useActionState } from "react";
import { updateDesignAction } from "@/app/(app)/designs/actions";

/** Archive (hide from the picker) or restore a design — never deletes it or touches orders that use it. */
export function DesignArchiveToggle({ id, archived, back }: { id: string; archived: boolean; back: string }) {
  const [state, action, pending] = useActionState(updateDesignAction, null);
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (!archived && !window.confirm("أرشفة التصميم بتخفيه من الاختيار في الأوردرات الجديدة بس. الأوردرات القديمة هتفضل تعرضه. تكمل؟")) e.preventDefault();
      }}
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="back" value={back} />
      <input type="hidden" name="archived" value={archived ? "no" : "yes"} />
      <button type="submit" disabled={pending} className={archived ? "text-xs font-semibold text-violet" : "text-xs font-semibold text-red"}>
        {archived ? "رجّعه" : "أرشفة"}
      </button>
      {state?.message && <span className="block text-xs text-destructive">{state.message}</span>}
    </form>
  );
}
