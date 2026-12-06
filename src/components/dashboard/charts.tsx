import { formatMoneyString } from "@/lib/money";
import { formatNumber } from "@/lib/numbers";

/**
 * Small server-rendered charts for the dashboard. No chart library and no
 * client JavaScript: plain HTML bars with a native hover title on every mark,
 * a legend for two series, and the exact numbers in a table underneath
 * («الأرقام»). Every chart handles an empty dataset with a sentence, never an
 * empty frame. Colours: --viz-1 / --viz-2 (validated pair, light and dark).
 */

const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
export const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;

function ChartFrame({ title, caption, children, empty }: { title: string; caption?: string; children: React.ReactNode; empty: boolean }) {
  return (
    <figure className="min-w-0 rounded-2xl border border-line bg-surface p-4">
      <figcaption className="mb-3">
        <span className="block font-display text-[0.98rem] font-semibold">{title}</span>
        {caption && <span className="mt-0.5 block text-xs leading-relaxed text-graphite">{caption}</span>}
      </figcaption>
      {empty ? <p className="rounded-xl bg-well px-3 py-4 text-center text-sm text-graphite">مفيش بيانات في الفترة دي.</p> : children}
    </figure>
  );
}

/** Horizontal bars, one series (counts or amounts of ONE unit). */
export function BarList({ title, caption, rows, format = "number", unit }: { title: string; caption?: string; rows: { label: string; value: number; href?: string }[]; format?: "number" | "money"; unit?: string }) {
  const max = Math.max(0, ...rows.map((r) => Math.abs(r.value)));
  const show = (v: number) => (format === "money" ? formatMoneyString(v.toFixed(2)) : `${formatNumber(v)}${unit ? ` ${unit}` : ""}`);
  return (
    <ChartFrame title={title} caption={caption} empty={rows.length === 0 || max === 0}>
      <ul className="space-y-2">
        {rows.map((r) => {
          const pct = max === 0 || r.value === 0 ? 0 : Math.max(1.5, (Math.abs(r.value) / max) * 100);
          const body = (
            <>
              <span className="flex items-baseline justify-between gap-3 text-[0.8rem]">
                <span className="min-w-0 truncate">{r.label}</span>
                <span className="tabular shrink-0 font-semibold">{show(r.value)}</span>
              </span>
              <span className="mt-1 block h-2 rounded-full bg-well" aria-hidden="true">
                <span className={r.value < 0 ? "block h-2 rounded-full bg-danger" : "block h-2 rounded-full bg-viz-1"} style={{ width: `${pct}%` }} />
              </span>
            </>
          );
          return (
            <li key={r.label} title={`${r.label}: ${show(r.value)}`}>
              {r.href ? (
                <a href={r.href} className="block rounded-lg hover:bg-well">
                  {body}
                </a>
              ) : (
                body
              )}
            </li>
          );
        })}
      </ul>
    </ChartFrame>
  );
}

/** Monthly columns, two series side by side (money), one axis from zero. */
export function PairedColumns({ title, caption, months, a, b }: { title: string; caption?: string; months: { month: string; a: string; b: string }[]; a: string; b: string }) {
  const nums = months.map((m) => ({ month: m.month, a: Number(m.a), b: Number(m.b), ra: m.a, rb: m.b }));
  const max = Math.max(0, ...nums.flatMap((m) => [m.a, m.b]));
  const anyNegative = nums.some((m) => m.a < 0 || m.b < 0);
  const h = (v: number) => (max <= 0 || v <= 0 ? 0 : Math.max(2, (v / max) * 100));
  return (
    <ChartFrame title={title} caption={caption} empty={max === 0}>
      <div className="mb-2 flex flex-wrap gap-3 text-xs" aria-hidden="true">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-viz-1" />
          {a}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-viz-2" />
          {b}
        </span>
      </div>
      <div className="flex h-36 items-end gap-2 border-b border-line" aria-hidden="true">
        {nums.map((m) => (
          <div key={m.month} className="flex h-full min-w-0 flex-1 items-end justify-center gap-[2px]">
            <span className="w-full max-w-4 rounded-t bg-viz-1" style={{ height: `${h(m.a)}%` }} title={`${monthLabel(m.month)} — ${a}: ${formatMoneyString(m.ra)}`} />
            <span className="w-full max-w-4 rounded-t bg-viz-2" style={{ height: `${h(m.b)}%` }} title={`${monthLabel(m.month)} — ${b}: ${formatMoneyString(m.rb)}`} />
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-2 text-[0.68rem] text-graphite" aria-hidden="true">
        {nums.map((m) => (
          <span key={m.month} className="min-w-0 flex-1 truncate text-center">
            {monthLabel(m.month)}
          </span>
        ))}
      </div>
      {anyNegative && <p className="mt-2 text-xs text-danger-ink">فيه شهور بقيمة بالسالب — مش ظاهرة في الأعمدة، شوفها في الجدول.</p>}
      <details className="mt-3 text-xs">
        <summary className="cursor-pointer font-semibold text-graphite">الأرقام (ج.م)</summary>
        <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[15rem] text-start">
          <thead>
            <tr className="text-graphite">
              <th className="py-1 text-start font-medium">الشهر</th>
              <th className="py-1 text-start font-medium">{a}</th>
              <th className="py-1 text-start font-medium">{b}</th>
            </tr>
          </thead>
          <tbody className="tabular">
            {nums.map((m) => (
              <tr key={m.month} className="border-t border-hairline">
                <td className="py-1">{monthLabel(m.month)}</td>
                <td className="py-1">{formatMoneyString(m.ra)}</td>
                <td className="py-1">{formatMoneyString(m.rb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </details>
    </ChartFrame>
  );
}
