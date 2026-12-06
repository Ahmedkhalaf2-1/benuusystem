"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

/** One dropdown for the dashboard department scope; each option navigates to its pre-built dashboard URL. */
export function DepartmentSelect({ options, value }: { options: { key: string; label: string; href: string }[]; value: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="shrink-0 font-semibold text-graphite">القسم</span>
      <select
        aria-label="القسم"
        data-testid="dashboard-department"
        value={value}
        disabled={pending}
        onChange={(e) => {
          const next = options.find((o) => o.key === e.target.value);
          if (next) start(() => router.push(next.href));
        }}
        className="h-10 min-w-0 flex-1 rounded-xl border border-line bg-surface px-3 font-semibold sm:max-w-xs"
      >
        {options.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
