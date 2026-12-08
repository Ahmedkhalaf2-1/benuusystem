import type { Metadata } from "next";
import Link from "next/link";
import { AlarmClock, Boxes, FileSpreadsheet, Layers, Calculator, ChevronLeft, HardHat, Images, Landmark, ListChecks, Package, Receipt, Route, ScrollText, ShieldCheck, Truck, UsersRound } from "lucide-react";
import { HueIcon, type Hue } from "@/components/ds/primitives";
import { SoonBadge } from "@/components/coming-soon";
import { LogoutButton } from "@/components/layout/logout-button";
import { ThemeSelect } from "@/components/theme/theme-select";
import { UserAvatar } from "@/components/layout/user-avatar";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission, ROLE_LABELS, type Permission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { hasDepartmentAccess } from "@/server/services/department-access";

export const metadata: Metadata = { title: "المزيد" };

const SECTIONS: { key: string; label: string; description: string; icon: typeof HardHat; href?: string; permission: Permission; hue: Hue }[] = [
  { key: "customers", label: "العملاء", description: "بيانات العملاء ومدفوعاتهم", icon: UsersRound, href: "/customers", permission: "customers:view", hue: "violet" },
  { key: "suppliers", label: "الموردين", description: "اللي اشترينا منهم واللي لسه ليهم", icon: Truck, href: "/suppliers", permission: "suppliers:view-balances", hue: "blue" },
  { key: "costs", label: "التكاليف", description: "تكاليف الأوردرات والخامات المستخدمة", icon: Calculator, href: "/costs", permission: "costs:view", hue: "amber" },
  { key: "overdue", label: "فلوس متأخرة", description: "اتسلم كله ولسه عليه فلوس", icon: AlarmClock, href: "/orders/overdue-payments", permission: "payments:view", hue: "red" },
  { key: "expenses", label: "المصاريف", description: "إيجار، كهرباء، مستلزمات…", icon: Receipt, href: "/expenses", permission: "expenses:view", hue: "amber" },
  { key: "workers", label: "العمال", description: "اليومية والشغل والحساب", icon: HardHat, href: "/workers", permission: "workers:view", hue: "rose" },
  { key: "treasury", label: "الخزنة والحسابات", description: "الفلوس اللي معانا فعلًا في كل حساب", icon: Landmark, href: "/treasury", permission: "treasury:view", hue: "blue" },
  { key: "presets", label: "المنتجات الجاهزة", description: "اختصارات «منتج جاهز» في الأوردر", icon: Package, href: "/orders/presets", permission: "users:manage", hue: "violet" },
  { key: "inventory", label: "المخزن", description: "الخامات والمنتجات والأرصدة والاحتياجات والمشتريات", icon: Boxes, href: "/inventory", permission: "inventory:view", hue: "amber" },
  { key: "dtf", label: "متابعة أوردرات DTF", description: "الأمتار المباعة والمستهلكة والمشتريات", icon: ScrollText, href: "/dtf", permission: "dtf:track", hue: "blue" },
  { key: "workflows", label: "مراحل الإنتاج", description: "مراحل كل خدمة (للبنود الجديدة)", icon: Route, href: "/settings/workflows", permission: "workflows:configure", hue: "violet" },
  { key: "attendance", label: "الحضور والانصراف", description: "حضور وانصراف وتأخير وغياب العمال", icon: HardHat, href: "/workers/attendance", permission: "workers:view", hue: "rose" },
  { key: "payroll", label: "المرتبات", description: "المحسوب والمعتمد والمدفوع لكل عامل", icon: Receipt, href: "/workers/payroll", permission: "workers:view-pay", hue: "rose" },
  { key: "branding", label: "هوية النظام", description: "الاسم واللوجو والأيقونات", icon: Images, href: "/settings/branding", permission: "users:manage", hue: "violet" },
  { key: "danger", label: "منطقة الخطر", description: "تصفير بيانات النظام (المالك بس)", icon: AlarmClock, href: "/settings/danger", permission: "users:manage", hue: "red" },
  { key: "designs", label: "أرشيف التصميمات", description: "التصميمات والصور المرفوعة وإعادة استخدامها", icon: Images, href: "/designs", permission: "orders:create", hue: "blue" },
  { key: "options", label: "الاختيارات", description: "ألوان الخيط، أنواع الفينيل، الأماكن، المقاسات…", icon: ListChecks, href: "/settings/options", permission: "options:manage", hue: "violet" },
  { key: "reports", label: "التقارير والتصدير", description: "كل التقارير وملفات CSV حسب صلاحيتك", icon: FileSpreadsheet, href: "/reports", permission: "orders:view", hue: "blue" },
  { key: "users", label: "المستخدمين والصلاحيات", description: "مين يشوف إيه ويعمل إيه", icon: ShieldCheck, href: "/users", permission: "users:manage", hue: "violet" },
];

export default async function MorePage() {
  const user = await requireUser();

  // Department work (technicians, partners, department managers) is reachable from here on phones too.
  const departments = (await hasDepartmentAccess(prisma, user))
    ? [{ key: "departments", label: "الأقسام", description: "شغل الأقسام المتاحة لحسابك", icon: Layers, href: "/departments", permission: "dashboard:view" as Permission, hue: "violet" as Hue }]
    : [];
  const sections = [...departments, ...SECTIONS.filter((section) => hasPermission(user, section.permission))];
  return (
    <div className="space-y-6">
      {/* Who is signed in */}
      <section className="stage relative overflow-hidden rounded-2xl p-5 text-on-panel">
        <div className="relative flex items-center gap-3.5">
          <UserAvatar name={user.name} className="size-14 text-lg" />
          <div className="min-w-0">
            <h1 className="truncate font-display text-xl font-semibold">{user.name}</h1>
            <p dir="ltr" className="truncate text-end text-sm text-on-panel-muted">
              {user.email}
            </p>
            <span className="mt-1 inline-flex h-6 items-center rounded-full bg-panel-2 px-2.5 text-xs font-semibold ring-1 ring-panel-line">{ROLE_LABELS[user.role]}</span>
          </div>
        </div>
      </section>

      <section aria-labelledby="sections-heading">
        <h2 id="sections-heading" className="mb-3 font-display text-[1.15rem] font-semibold">
          الأقسام
        </h2>
        {sections.length === 0 ? (
          <p className="rounded-2xl bg-surface p-5 text-sm text-graphite border border-line">مفيش أقسام تانية متاحة لحسابك.</p>
        ) : (
          <ul className="grid grid-cols-2 gap-3">
            {sections.map(({ key, label, description, icon, href, hue }) => {
              const body = (
                <>
                  <HueIcon icon={icon} hue={hue} />
                  <span className="mt-auto block">
                    <span className="flex items-center justify-between font-display font-semibold">
                      {label}
                      {href ? <ChevronLeft className="size-4 text-graphite" aria-hidden="true" /> : <SoonBadge />}
                    </span>
                    <span className="mt-0.5 block text-xs leading-snug text-graphite">{description}</span>
                  </span>
                </>
              );
              return (
                <li key={key}>
                  {href ? (
                    <Link
                      href={href}
                      className="flex h-full min-h-36 flex-col gap-3 rounded-2xl bg-surface p-4 border border-line transition-[transform,box-shadow] duration-200 hover:border-line-strong active:scale-[0.97]"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="flex h-full min-h-36 flex-col gap-3 rounded-2xl bg-surface p-4 opacity-70 border border-line">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-line bg-surface p-4">
        <ThemeSelect />
      </section>

      <LogoutButton />
    </div>
  );
}
