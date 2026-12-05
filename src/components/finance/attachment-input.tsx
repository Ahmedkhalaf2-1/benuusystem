"use client";

import { useId, useState } from "react";
import { Loader2, Paperclip } from "lucide-react";

/**
 * Proof of payment / receipt photo: uploads to the private financial storage
 * at once and keeps only the returned id in a hidden field (the file is
 * served later only to people allowed to see the money record).
 */
export function AttachmentInput({ kind, name = "attachmentId", label = "صورة الإيصال / إثبات الدفع", onUploaded }: { kind: "PAYMENT_PROOF" | "SUPPLIER_DOCUMENT" | "EXPENSE_RECEIPT" | "OTHER"; name?: string; label?: string; onUploaded?: (id: string | null) => void }) {
  const id = useId();
  const [state, setState] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-sm font-medium">
        <Paperclip className="size-4" aria-hidden="true" />
        {label} <span className="text-xs font-normal text-graphite">(اختياري — صورة أو PDF)</span>
      </label>
      <input
        id={id}
        type="file"
        accept="image/png,image/jpeg,image/webp,application/pdf"
        className="block w-full text-sm"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          setBusy(true);
          setError(null);
          const body = new FormData();
          body.set("file", file);
          body.set("kind", kind);
          try {
            const res = await fetch("/api/finance/attachments", { method: "POST", body });
            const json = (await res.json()) as { ok?: boolean; data?: { id: string }; error?: { message?: string } };
            if (!res.ok || !json.data) throw new Error(json.error?.message ?? "مقدرناش نرفع الملف");
            setState({ id: json.data.id, name: file.name });
            onUploaded?.(json.data.id);
          } catch (err) {
            setState(null);
            onUploaded?.(null);
            setError(err instanceof Error ? err.message : "مقدرناش نرفع الملف");
          } finally {
            setBusy(false);
          }
        }}
      />
      <input type="hidden" name={name} value={state?.id ?? ""} />
      {busy && <p className="flex items-center gap-1 text-xs text-graphite"><Loader2 className="size-3 animate-spin" aria-hidden="true" /> بيترفع…</p>}
      {state && <p className="text-xs text-success-ink">اترفع ✓ {state.name}</p>}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}
