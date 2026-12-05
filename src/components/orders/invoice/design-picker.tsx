"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, FileText, Loader2, Search, Upload, X } from "lucide-react";
import { cn } from "@/lib/utils";

/** A design as the picker shows it (from /api/designs). */
export type PickedDesign = { id: string; title: string; mimeType: string; url: string; customer?: { id: string; name: string } | null; archived?: boolean };

function Thumb({ d, className }: { d: PickedDesign; className?: string }) {
  return d.mimeType.startsWith("image/") ? (
    // eslint-disable-next-line @next/next/no-img-element -- private, authorized file route (not optimizable)
    <img src={d.url} alt={d.title} loading="lazy" className={cn("size-full object-cover", className)} />
  ) : (
    <span className={cn("flex size-full flex-col items-center justify-center gap-1 bg-well text-graphite", className)}>
      <FileText className="size-6" aria-hidden="true" />
      <span className="text-[0.7rem] font-semibold">PDF</span>
    </span>
  );
}

/**
 * «التصميمات والصور»: upload a new file into the archive or reuse one from
 * the archive (search by name or customer). The order only stores links to
 * archive files, so the same design can be reused in later orders and an
 * archived design never disappears from old orders.
 */
export function DesignPicker({
  label,
  value,
  known,
  onChange,
  onKnown,
  customerId,
  kind = "DESIGN",
  error,
}: {
  label: string;
  value: string[];
  /** Metadata of designs already seen (by id). */
  known: Record<string, PickedDesign>;
  onChange: (ids: string[]) => void;
  onKnown: (designs: PickedDesign[]) => void;
  customerId?: string;
  kind?: "DESIGN" | "PRODUCT_IMAGE" | "REFERENCE" | "ATTACHMENT";
  error?: string;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string>();
  const [browsing, setBrowsing] = useState(false);
  const [q, setQ] = useState("");
  const [onlyCustomer, setOnlyCustomer] = useState(Boolean(customerId));
  const [results, setResults] = useState<PickedDesign[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!browsing) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ q: q.trim() });
        if (onlyCustomer && customerId) params.set("customerId", customerId);
        const r = await fetch(`/api/designs?${params}`, { signal: controller.signal });
        const body = (await r.json()) as { ok: boolean; data?: { items: PickedDesign[] } };
        if (body.ok && body.data) {
          setResults(body.data.items);
          onKnown(body.data.items);
        }
      } catch {
        // aborted or offline: keep the last results
      } finally {
        setLoading(false);
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onKnown is a stable setter wrapper
  }, [browsing, q, onlyCustomer, customerId]);

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setMessage(undefined);
    const added: PickedDesign[] = [];
    for (const file of Array.from(files).slice(0, 10)) {
      if (file.size > 8 * 1024 * 1024) {
        setMessage(`«${file.name}» أكبر من 8 ميجا`);
        continue;
      }
      const form = new FormData();
      form.set("file", file);
      form.set("kind", kind);
      if (customerId) form.set("customerId", customerId);
      try {
        const r = await fetch("/api/designs", { method: "POST", body: form });
        const body = (await r.json()) as { ok: boolean; data?: { design: PickedDesign }; error?: { message: string } };
        if (body.ok && body.data) added.push(body.data.design);
        else setMessage(body.error?.message ?? "مقدرناش نرفع الملف");
      } catch {
        setMessage("مفيش اتصال — حاول تاني");
      }
    }
    if (added.length > 0) {
      onKnown(added);
      onChange([...new Set([...value, ...added.map((d) => d.id)])]);
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  return (
    <div className="space-y-2" data-error={error ? "true" : undefined}>
      <p className="text-sm font-semibold text-ink">
        {label} <span className="text-xs font-normal text-muted-foreground">(اختياري)</span>
      </p>
      {value.length > 0 && (
        <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
          {value.map((id) => {
            const d = known[id];
            return (
              <li key={id} className="relative aspect-square overflow-hidden rounded-xl border border-line bg-surface">
                {d ? <Thumb d={d} /> : <span className="flex size-full items-center justify-center text-xs text-graphite">تصميم</span>}
                <span className="absolute inset-x-0 bottom-0 truncate bg-black/55 px-1.5 py-0.5 text-[0.7rem] text-white">{d?.title ?? ""}</span>
                <button type="button" onClick={() => onChange(value.filter((v) => v !== id))} className="absolute top-1 end-1 flex size-7 items-center justify-center rounded-full bg-black/60 text-white" aria-label={`شيل ${d?.title ?? "التصميم"}`}>
                  <X className="size-4" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf" multiple className="sr-only" id={`${label}-upload`} onChange={(e) => void upload(e.target.files)} />
        <label htmlFor={`${label}-upload`} className={cn("inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line bg-surface px-3 text-sm font-semibold hover:bg-well", uploading && "pointer-events-none opacity-60")}>
          {uploading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Upload className="size-4" aria-hidden="true" />}
          رفع ملف
        </label>
        <button type="button" onClick={() => setBrowsing((b) => !b)} aria-expanded={browsing} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-surface px-3 text-sm font-semibold hover:bg-well">
          <Archive className="size-4" aria-hidden="true" />
          من الأرشيف
        </button>
      </div>
      <p className="text-xs text-muted-foreground">صور (PNG / JPG / WEBP) أو PDF — لحد 8 ميجا للملف.</p>
      {browsing && (
        <div className="space-y-2 rounded-2xl border border-line bg-well p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute inset-y-0 start-3 my-auto size-4 text-graphite" aria-hidden="true" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="دوّر باسم التصميم أو العميل" aria-label="دوّر في الأرشيف" className="h-11 w-full rounded-xl border border-input bg-surface ps-9 pe-3 text-base outline-none focus-visible:border-violet" />
          </div>
          {customerId && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={onlyCustomer} onChange={(e) => setOnlyCustomer(e.target.checked)} className="size-4" />
              تصميمات العميل ده بس
            </label>
          )}
          {loading && <Loader2 className="size-5 animate-spin text-graphite" aria-label="بيحمّل" />}
          {!loading && results.length === 0 && <p className="text-sm text-muted-foreground">مفيش تصميمات بالبحث ده.</p>}
          <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
            {results.map((d) => {
              const on = value.includes(d.id);
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => onChange(on ? value.filter((v) => v !== d.id) : [...value, d.id])}
                    className={cn("relative block aspect-square w-full overflow-hidden rounded-xl border bg-surface", on ? "border-violet ring-2 ring-violet/40" : "border-line")}
                  >
                    <Thumb d={d} />
                    <span className="absolute inset-x-0 bottom-0 truncate bg-black/55 px-1.5 py-0.5 text-start text-[0.7rem] text-white">
                      {d.title}
                      {d.customer ? ` · ${d.customer.name}` : ""}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {(message || error) && (
        <p className="text-sm text-destructive" role="alert">
          {message ?? error}
        </p>
      )}
    </div>
  );
}
