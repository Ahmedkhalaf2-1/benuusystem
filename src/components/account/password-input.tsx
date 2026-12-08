"use client";

import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { inputClass } from "@/components/inventory/action-form";

/** Password field with a show / hide toggle. */
export function PasswordInput({ name, label, autoComplete }: { name: string; label: string; autoComplete: string }) {
  const [show, setShow] = useState(false);
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-semibold">{label}</span>
      <span className="relative">
        <input name={name} type={show ? "text" : "password"} required autoComplete={autoComplete} dir="ltr" className={`${inputClass} pe-11 text-left`} />
        <button type="button" onClick={() => setShow((v) => !v)} aria-label={show ? "إخفاء كلمة السر" : "إظهار كلمة السر"} className="absolute inset-y-0 end-1 flex w-10 items-center justify-center text-graphite">
          {show ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
        </button>
      </span>
    </label>
  );
}
