"use client";

import Link from "next/link";
import { Home, RotateCcw, TriangleAlert } from "lucide-react";

/** Error inside the app shell: navigation stays, so nobody is stranded. Details are never shown. */
export default function AppError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="flex min-h-[60dvh] flex-col items-center justify-center px-2 text-center">
      <span className="flex size-12 items-center justify-center rounded-xl bg-danger-soft text-danger-ink">
        <TriangleAlert className="size-6" strokeWidth={1.9} aria-hidden="true" />
      </span>
      <h1 className="mt-4 font-display text-lg font-semibold">الصفحة دي ماتحمّلتش</h1>
      <p className="mt-1.5 max-w-[34ch] text-sm leading-relaxed text-graphite">جرّب تاني. لو المشكلة فضلت موجودة، كلّم مدير النظام.</p>
      <div className="mt-5 flex items-center gap-2">
        <button
          type="button"
          onClick={reset}
          className="inline-flex h-11 items-center gap-2 rounded-xl bg-brand-solid px-5 text-sm font-semibold text-white transition-[background-color,transform] duration-150 hover:bg-brand-hover active:scale-[0.98]"
        >
          <RotateCcw className="size-4" aria-hidden="true" />
          جرّب تاني
        </button>
        <Link href="/" className="inline-flex h-11 items-center gap-2 rounded-xl border border-line bg-surface px-4 text-sm font-semibold transition-[background-color,transform] duration-150 hover:bg-well active:scale-[0.98]">
          <Home className="size-4" aria-hidden="true" />
          الرئيسية
        </Link>
      </div>
    </div>
  );
}
