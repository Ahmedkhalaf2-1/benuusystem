import type { Metadata } from "next";
import Link from "next/link";
import { Flash } from "@/components/flash";
import { PageHeader } from "@/components/page-header";
import { CreateOptionForm, OptionRow } from "@/components/settings/option-forms";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { OPTION_CATEGORIES, OPTION_CATEGORY_CONFIG, isOptionCategory, type OptionCategory } from "@/lib/options/categories";
import { cn } from "@/lib/utils";
import { listOptions, optionUsage } from "@/server/services/option-service";

export const metadata: Metadata = { title: "الاختيارات" };

const FLASH: Record<string, string> = { created: "الاختيار اتضاف ✓", updated: "اتحفظ ✓" };

/**
 * «الاختيارات»: the choices of the order form (thread colours, vinyl types,
 * placements, sizes…). Renaming or stopping a choice never changes saved
 * orders — they keep the name they were saved with.
 */
export default async function OptionsSettingsPage(props: PageProps<"/settings/options">) {
  const user = await requirePermission("options:manage");
  const { category: raw, saved } = await props.searchParams;
  const category: OptionCategory = isOptionCategory(raw) ? raw : "THREAD_COLOR";
  const [all, usage] = await Promise.all([listOptions(prisma, user, { includeInactive: true }), optionUsage(prisma, user)]);
  const rows = all.filter((o) => o.category === category);
  const parentCategory = OPTION_CATEGORY_CONFIG[category].parentCategory;
  const parents = parentCategory ? all.filter((o) => o.category === parentCategory && o.isActive).map((o) => ({ id: o.id, label: o.labelAr })) : undefined;
  const labelOf = (id: string | null) => (id ? (all.find((o) => o.id === id)?.labelAr ?? null) : null);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Flash message={typeof saved === "string" ? FLASH[saved] : undefined} />
      <PageHeader title="الاختيارات" subtitle="اختيارات فورم الأوردر. تغيير الاسم أو الإيقاف مش بيغيّر الأوردرات القديمة." backHref="/more" backLabel="المزيد" />
      <nav aria-label="أنواع الاختيارات" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
        {OPTION_CATEGORIES.map((c) => (
          <Link
            key={c}
            href={`/settings/options?category=${c}`}
            aria-current={c === category ? "page" : undefined}
            className={cn("inline-flex h-10 shrink-0 items-center rounded-full px-4 text-sm font-semibold", c === category ? "bg-brand-solid text-white" : "border border-line bg-surface")}
          >
            {OPTION_CATEGORY_CONFIG[c].label}
          </Link>
        ))}
      </nav>
      <CreateOptionForm category={category} parents={parents} />
      <ul className="space-y-2">
        {rows.map((o) => (
          <OptionRow key={o.id} id={o.id} category={category} labelAr={o.labelAr} labelEn={o.labelEn} isActive={o.isActive} sortOrder={o.sortOrder} uses={usage.get(o.id) ?? 0} parentLabel={labelOf(o.parentId)} />
        ))}
      </ul>
    </div>
  );
}
