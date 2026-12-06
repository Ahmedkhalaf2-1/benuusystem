"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera, FileText, Loader2 } from "lucide-react";

/** A stage's photos (links to the private file) and, when allowed, «+ صورة». */
export function StagePhotos({ stageId, ids, canAdd, departmentId }: { stageId: string; ids: string[]; canAdd: boolean; departmentId?: string }) {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  if (ids.length === 0 && !canAdd) return null;

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    setMessage(undefined);
    for (const file of Array.from(files).slice(0, 10)) {
      if (file.size > 8 * 1024 * 1024) {
        setMessage(`«${file.name}» أكبر من 8 ميجا`);
        continue;
      }
      const form = new FormData();
      form.set("file", file);
      if (departmentId) form.set("departmentId", departmentId);
      try {
        const r = await fetch(`/api/production/stages/${stageId}/photos`, { method: "POST", body: form });
        const body = (await r.json()) as { ok: boolean; error?: { message: string } };
        if (!body.ok) setMessage(body.error?.message ?? "مقدرناش نرفع الملف");
      } catch {
        setMessage("مفيش اتصال — حاول تاني");
      }
    }
    setBusy(false);
    if (ref.current) ref.current.value = "";
    router.refresh();
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="stage-photos">
      {ids.map((id, i) => (
        <a key={id} href={`/api/designs/${id}/file`} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-xs font-semibold hover:bg-well">
          <FileText className="size-3.5" aria-hidden="true" />
          صورة {i + 1}
        </a>
      ))}
      {canAdd && (
        <>
          <input ref={ref} id={`stage-photo-${stageId}`} type="file" accept="image/png,image/jpeg,image/webp,image/gif,application/pdf" multiple className="sr-only" onChange={(e) => void upload(e.target.files)} />
          <label htmlFor={`stage-photo-${stageId}`} className="inline-flex h-9 cursor-pointer items-center gap-1 rounded-lg border border-dashed border-line px-2 text-xs font-semibold hover:bg-surface">
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Camera className="size-3.5" aria-hidden="true" />}+ صورة
          </label>
        </>
      )}
      {message && <p className="w-full text-xs text-destructive">{message}</p>}
    </div>
  );
}
