import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, ChevronLeft, Info } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { cn } from "@/lib/utils";
import { listNotifications, NOTIFICATION_LABELS, type NotificationKind } from "@/server/services/notification-service";

export const metadata: Metadata = { title: "التنبيهات" };

/** Live alerts (computed from the records — they disappear when the cause is fixed). Each opens its source. */
export default async function NotificationsPage() {
  const user = await requireUser();
  const list = await listNotifications(prisma, user);
  const kinds = [...new Set(list.map((n) => n.kind))] as NotificationKind[];
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <PageHeader title="التنبيهات" subtitle={list.length > 0 ? `${list.length} تنبيه` : undefined} />
      {list.length === 0 && (
        <p className="flex items-center gap-2 rounded-2xl bg-green-soft px-4 py-3.5 text-sm font-semibold text-green-ink">
          <CheckCircle2 className="size-5" aria-hidden="true" />
          مفيش تنبيهات دلوقتي.
        </p>
      )}
      {kinds.map((k) => (
        <section key={k} aria-labelledby={`n-${k}`} className="space-y-2">
          <h2 id={`n-${k}`} className="font-display font-semibold">
            {NOTIFICATION_LABELS[k]} <span className="tabular text-graphite">({list.filter((n) => n.kind === k).length})</span>
          </h2>
          <ul className="space-y-2" data-testid={`notifications-${k}`}>
            {list
              .filter((n) => n.kind === k)
              .map((n) => (
                <li key={n.key}>
                  <Link href={n.href} className={cn("block rounded-2xl border bg-surface p-3.5 hover:bg-well", n.level === "danger" ? "border-danger/40" : n.level === "warning" ? "border-warning/50" : "border-line")}>
                    <p className="flex items-center gap-2 font-semibold">
                      {n.level === "info" ? <Info className="size-4 shrink-0 text-violet" aria-hidden="true" /> : <AlertTriangle className={cn("size-4 shrink-0", n.level === "danger" ? "text-red" : "text-warning-ink")} aria-hidden="true" />}
                      <span className="min-w-0 flex-1">{n.title}</span>
                      <ChevronLeft className="size-4 text-graphite" aria-hidden="true" />
                    </p>
                    <dl className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-graphite">
                      {n.details.map((d) => (
                        <div key={d.label}>
                          <dt className="inline">{d.label}: </dt>
                          <dd className="tabular inline font-semibold text-ink">{d.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
