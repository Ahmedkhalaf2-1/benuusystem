"use client";

import { RotateCcw, TriangleAlert } from "lucide-react";

/** Generic error screen; server error details are never shown to users. */
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-6 text-center">
      <span className="flex size-12 items-center justify-center rounded-xl bg-danger-soft text-danger-ink">
        <TriangleAlert className="size-6" strokeWidth={1.9} aria-hidden="true" />
      </span>
      <h1 className="mt-5 font-display text-xl font-semibold">حصلت مشكلة غير متوقعة</h1>
      <p className="mt-2 max-w-sm text-sm leading-relaxed text-graphite">جرّب تاني. لو المشكلة فضلت موجودة، كلّم مدير النظام.</p>
      <button
        type="button"
        onClick={reset}
        className="mt-6 inline-flex h-12 items-center gap-2 rounded-xl bg-brand-solid px-6 font-semibold text-white transition-[background-color,transform] duration-150 hover:bg-brand-hover active:scale-[0.98]"
      >
        <RotateCcw className="size-5" aria-hidden="true" />
        جرّب تاني
      </button>
    </main>
  );
}
