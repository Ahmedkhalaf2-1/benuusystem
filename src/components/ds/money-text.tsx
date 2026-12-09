import type { ReactNode } from "react";

/**
 * A formatted amount ("1,650.21 ج.م") with the currency set smaller and quieter,
 * so the figure itself carries the weight. Text content is unchanged.
 */
export function MoneyText({ children }: { children: ReactNode }) {
  if (typeof children !== "string") return <>{children}</>;
  const m = /^(.*\S)\s+(ج\.م)$/.exec(children);
  if (!m) return <>{children}</>;
  return (
    <span className="whitespace-nowrap">
      <bdi>{m[1]}</bdi> <span className="text-[0.62em] font-medium opacity-60">{m[2]}</span>
    </span>
  );
}
