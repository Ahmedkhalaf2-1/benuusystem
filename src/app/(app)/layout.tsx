import { AppHeader } from "@/components/layout/app-header";
import { BottomNav } from "@/components/layout/bottom-nav";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { requireUser } from "@/lib/auth/current-user";
import { canManageAccounts, hasPermission, homePathFor, isPartner } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { SIDEBAR_EXTRA_NAV, mainNavKeys } from "@/lib/navigation";
import { hasDepartmentAccess } from "@/server/services/department-access";
import { listNotifications } from "@/server/services/notification-service";
import { brandingAssetUrl, getBranding } from "@/server/services/branding-service";

/**
 * Shell for every signed-in screen. The session is verified here AND in each
 * page (layouts are not re-rendered on client-side navigation, so pages must
 * not rely on the layout's check alone).
 */
export default async function AppLayout({ children }: LayoutProps<"/">) {
  const user = await requireUser();
  const partner = isPartner(user);
  const mainKeys = mainNavKeys((p) => hasPermission(user, p), { partner });
  const [departments, notificationCount, branding, me] = await Promise.all([
    partner ? Promise.resolve(false) : hasDepartmentAccess(prisma, user),
    // A failing alert query must never break navigation.
    listNotifications(prisma, user).then((n) => n.length, () => 0),
    getBranding(),
    prisma.user.findUnique({ where: { id: user.id }, select: { jobTitle: true, avatarKey: true, updatedAt: true } }),
  ]);
  const brandIcon = brandingAssetUrl(branding, "icon");
  const avatarUrl = me?.avatarKey ? `/api/account/avatar/${user.id}?v=${me.updatedAt.getTime()}` : null;
  const extraKeys = partner ? [] : SIDEBAR_EXTRA_NAV.filter((i) => (i.key === "users" ? canManageAccounts(user) : i.permission === null ? departments : hasPermission(user, i.permission))).map((i) => i.key);

  return (
    <div className="min-h-dvh">
      <SidebarNav mainKeys={mainKeys} extraKeys={extraKeys} homeHref={homePathFor(user)} brandName={branding.companyName} brandIcon={brandIcon} />
      <div className="lg:ps-64">
        <AppHeader user={user} notifications={notificationCount} brandName={branding.companyName} brandIcon={brandIcon} jobTitle={me?.jobTitle ?? null} avatarUrl={avatarUrl} />
        <main className="mx-auto max-w-6xl px-4 pt-3 pb-36 lg:px-8 lg:pt-8 lg:pb-12">{children}</main>
      </div>
      <BottomNav mainKeys={mainKeys} canCreateOrder={hasPermission(user, "orders:create")} />
    </div>
  );
}
