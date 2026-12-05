import type { Metadata } from "next";
import Link from "next/link";
import { FileText, Images } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Pagination } from "@/components/pagination";
import { SearchBox } from "@/components/search-box";
import { DesignArchiveToggle } from "@/components/settings/design-archive-actions";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission, isOwner } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { formatDateAr } from "@/lib/dates";
import { cn } from "@/lib/utils";
import { redirect } from "next/navigation";
import { DESIGN_KIND_LABELS, DESIGN_KINDS, listDesigns } from "@/server/services/design-service";

export const metadata: Metadata = { title: "أرشيف التصميمات" };

/**
 * «أرشيف التصميمات»: every uploaded design / product image / attachment,
 * searchable by name or customer. Archiving hides a design from new orders
 * only — orders that used it keep showing it.
 */
export default async function DesignsPage(props: PageProps<"/designs">) {
  const user = await requireUser();
  if (!isOwner(user) && !hasPermission(user, "orders:create") && !hasPermission(user, "orders:edit") && !hasPermission(user, "designs:manage")) redirect("/no-access");
  const sp = await props.searchParams;
  const q = typeof sp.q === "string" ? sp.q.slice(0, 100) : "";
  const kind = typeof sp.kind === "string" && (DESIGN_KINDS as readonly string[]).includes(sp.kind) ? sp.kind : "";
  const archived = sp.archived === "1";
  const page = Math.max(1, Number.parseInt(typeof sp.page === "string" ? sp.page : "1", 10) || 1);
  const canManage = isOwner(user) || hasPermission(user, "designs:manage");
  const result = await listDesigns(prisma, user, { q, kind, page, archived: archived && canManage });
  const back = `/designs?${new URLSearchParams({ ...(q ? { q } : {}), ...(kind ? { kind } : {}), ...(archived ? { archived: "1" } : {}), page: String(result.page) })}`;
  const link = (patch: Record<string, string>) => `/designs?${new URLSearchParams({ ...(q ? { q } : {}), ...(kind ? { kind } : {}), ...(archived ? { archived: "1" } : {}), ...patch })}`;

  return (
    <div className="space-y-4">
      <PageHeader title="أرشيف التصميمات" subtitle={`${result.total} ملف — بيترفع من فورم الأوردر ويتعاد استخدامه`} backHref="/more" backLabel="المزيد" />
      <SearchBox action="/designs" defaultValue={q} placeholder="دوّر باسم التصميم أو العميل" hidden={{ kind: kind || undefined, archived: archived ? "1" : undefined }} />
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
        {[{ value: "", label: "الكل" }, ...DESIGN_KINDS.map((k) => ({ value: k, label: DESIGN_KIND_LABELS[k] }))].map((k) => (
          <Link key={k.value || "all"} href={link({ kind: k.value })} aria-current={kind === k.value ? "true" : undefined} className={cn("inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-sm font-semibold", kind === k.value ? "bg-brand-solid text-white" : "border border-line bg-surface")}>
            {k.label}
          </Link>
        ))}
        {canManage && (
          <Link href={link({ archived: archived ? "" : "1" })} className={cn("inline-flex h-9 shrink-0 items-center rounded-full px-3.5 text-sm font-semibold", archived ? "bg-warning-soft text-warning-ink" : "border border-line bg-surface")}>
            المؤرشفة
          </Link>
        )}
      </div>
      {result.items.length === 0 ? (
        <div className="flex flex-col items-center rounded-2xl border-2 border-dashed border-line-strong bg-surface px-6 py-12 text-center">
          <Images className="size-8 text-violet" aria-hidden="true" />
          <p className="mt-3 font-semibold">مفيش تصميمات هنا</p>
          <p className="text-sm text-muted-foreground">التصميمات بتترفع من فورم الأوردر («رفع ملف»).</p>
        </div>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {result.items.map((d) => (
            <li key={d.id} className="overflow-hidden rounded-2xl border border-line bg-surface">
              <a href={d.url} target="_blank" rel="noopener" className="block aspect-square bg-well">
                {d.mimeType.startsWith("image/") ? (
                  // eslint-disable-next-line @next/next/no-img-element -- private, authorized file route
                  <img src={d.url} alt={d.title} loading="lazy" className="size-full object-cover" />
                ) : (
                  <span className="flex size-full items-center justify-center text-graphite">
                    <FileText className="size-8" aria-hidden="true" />
                  </span>
                )}
              </a>
              <div className="space-y-0.5 p-2.5">
                <p className="truncate text-sm font-semibold">{d.title}</p>
                <p className="truncate text-xs text-graphite">
                  {DESIGN_KIND_LABELS[d.kind]}
                  {d.customer ? ` · ${d.customer.name}` : ""}
                </p>
                <p className="text-xs text-graphite">
                  {formatDateAr(d.createdAt)} · في {d.uses} أوردر/بند
                </p>
                {canManage && <DesignArchiveToggle id={d.id} archived={d.archived} back={back} />}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Pagination page={result.page} pageCount={result.pageCount} basePath="/designs" params={{ q: q || undefined, kind: kind || undefined, archived: archived ? "1" : undefined }} />
    </div>
  );
}
