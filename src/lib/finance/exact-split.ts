import type { Cents } from "@/lib/money";

/**
 * Exact allocation of an amount (piasters) by non-negative weights.
 *
 * - The parts always add up to `total` exactly.
 * - Each part is floor(total × w / Σw); the piasters left over go one by one to
 *   the largest remainders, ties broken by position (earlier first) — so the
 *   result is deterministic and reproducible from the same inputs.
 * - All-zero weights cannot be allocated: returns null (the caller must choose
 *   another method or allocate manually — never a silent equal split).
 */
export function splitExact(total: Cents, weights: readonly bigint[]): Cents[] | null {
  if (weights.length === 0) return null;
  if (weights.some((w) => w < 0n)) throw new Error("negative weight");
  const sum = weights.reduce((s, w) => s + w, 0n);
  if (sum === 0n) return null;
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const parts = weights.map((w) => (abs * w) / sum);
  const remainders = weights.map((w, i) => ({ i, r: (abs * w) % sum }));
  let left = abs - parts.reduce((s, p) => s + p, 0n);
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of remainders) {
    if (left === 0n) break;
    if (weights[i] === 0n) continue;
    parts[i] = parts[i]! + 1n;
    left -= 1n;
  }
  return negative ? parts.map((p) => -p) : parts;
}

/** Percentages with up to 2 decimals as basis points (100% = 10000). */
export function percentToBasisPoints(text: string): bigint | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
  return bp > 10000n ? null : bp;
}

/** Margin % with two decimals, half-up, from exact piasters ("15.16"); null when the base is ≤ 0. */
export function percent2(part: Cents, whole: Cents): string | null {
  if (whole <= 0n) return null;
  const neg = part < 0n;
  const abs = neg ? -part : part;
  const hundredths = (abs * 10000n * 2n + whole) / (whole * 2n);
  const text = `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}`;
  return neg && hundredths !== 0n ? `-${text}` : text;
}
