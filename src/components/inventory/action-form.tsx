"use client";

import { useActionState, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { newRequestId } from "@/lib/request-id";
import { cn } from "@/lib/utils";
import type { OkResult } from "@/app/(app)/inventory/actions";

type Action = (prev: OkResult | null, formData: FormData) => Promise<OkResult>;

/**
 * A small operational form: one idempotency key per attempt (a double tap or
 * retry can't record twice), a pending state, inline errors and a success
 * note. A new key is issued after each success so the next entry is new.
 */
export function ActionForm({
  action,
  submitLabel,
  children,
  className,
  confirm,
  variant = "default",
  successText = "اتسجل ✓",
}: {
  action: Action;
  submitLabel: string;
  children?: React.ReactNode;
  className?: string;
  /** Asks before submitting (sensitive actions). */
  confirm?: string;
  variant?: "default" | "outline" | "destructive";
  successText?: string;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  const [key, setKey] = useState(newRequestId);
  const [round, setRound] = useState(0);
  const [seen, setSeen] = useState(state);
  const ok = state !== null && "ok" in state && state.ok === true;
  // After a success: a fresh key and a fresh (empty) form for the next entry.
  if (state !== seen) {
    setSeen(state);
    if (ok) {
      setKey(newRequestId());
      setRound((r) => r + 1);
    }
  }
  const errors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  // The specific reason (e.g. «المتاح 30 متر بس») beats the generic "check the fields" summary.
  const message = state && !state.ok ? (Object.values(errors)[0]?.[0] ?? state.message) : undefined;
  return (
    <form
      key={round}
      action={formAction}
      className={cn("space-y-3", className)}
      onSubmit={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      <input type="hidden" name="idempotencyKey" value={key} />
      {children}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending} variant={variant} className="min-w-28">
          {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          {submitLabel}
        </Button>
        {ok && !pending && (
          <span className="inline-flex items-center gap-1 text-sm font-semibold text-success-ink" role="status">
            <CheckCircle2 className="size-4" aria-hidden="true" />
            {successText}
          </span>
        )}
      </div>
      {message && (
        <p className="rounded-xl bg-red-soft p-2.5 text-sm font-medium text-red" role="alert">
          {message}
        </p>
      )}
    </form>
  );
}

/** Small labelled input row used inside ActionForm. */
export function Inline({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-semibold">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export const inputClass = "h-11 w-full rounded-xl border border-input bg-surface px-3 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40";
