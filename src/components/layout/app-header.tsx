import { Bell } from "lucide-react";
import Link from "next/link";
import { BrandSymbol } from "@/components/brand/brand-mark";
import { ROLE_LABELS } from "@/lib/auth/permissions";
import type { PublicUser } from "@/server/repositories/user-repository";
import { UserAvatar } from "./user-avatar";

/**
 * Top bar: the mark and name on phones, and the signed-in person — which opens
 * the account page («المزيد»), where sign-out lives behind a confirmation.
 */
export function AppHeader({ user, notifications = 0, brandName = "Benuuprint", brandIcon = null, jobTitle = null, avatarUrl = null }: { user: Pick<PublicUser, "name" | "role">; notifications?: number; brandName?: string; brandIcon?: string | null; jobTitle?: string | null; avatarUrl?: string | null }) {
  return (
    <header className="pt-safe sticky top-0 z-30 border-b border-line/70 bg-canvas/85 backdrop-blur-xl backdrop-saturate-150">
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-4 lg:px-8">
        <Link href="/dashboard" className="flex items-center gap-2.5 rounded-xl lg:hidden" aria-label={`${brandName} — الرئيسية`}>
          <BrandSymbol className="size-9" priority src={brandIcon} />
          <span dir="auto" className="max-w-[10rem] truncate font-display text-[1.08rem] font-semibold text-ink">
            {brandName}
          </span>
        </Link>
        <Link
          href="/notifications"
          aria-label={notifications > 0 ? `التنبيهات (${notifications})` : "التنبيهات"}
          className="relative ms-auto flex size-10 items-center justify-center rounded-full text-ink transition-[background-color,transform] duration-150 hover:bg-surface active:scale-[0.92]"
          data-testid="notifications-bell"
        >
          <Bell className="size-[1.3rem]" strokeWidth={1.8} aria-hidden="true" />
          {notifications > 0 && (
            <span className="tabular absolute -top-0.5 -end-0.5 flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-full bg-danger-solid px-1 text-[0.66rem] font-semibold text-white ring-2 ring-canvas">
              {notifications > 99 ? "99+" : notifications}
            </span>
          )}
        </Link>
        <Link
          href="/account"
          aria-label={`حسابي: ${user.name}`}
          className="flex items-center gap-2.5 rounded-full py-1 ps-1 pe-1 transition-colors hover:bg-surface sm:pe-3"
        >
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatarUrl} alt="" className="size-10 rounded-full object-cover" />
          ) : (
            <UserAvatar name={user.name} className="size-10" />
          )}
          <span className="hidden min-w-0 text-start leading-tight sm:block">
            <span className="block max-w-[12rem] truncate text-sm font-semibold">{user.name}</span>
            <span className="block text-xs text-graphite">{jobTitle ?? ROLE_LABELS[user.role]}</span>
          </span>
        </Link>
      </div>
    </header>
  );
}
