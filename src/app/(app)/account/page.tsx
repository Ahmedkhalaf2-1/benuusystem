import type { Metadata } from "next";
import { avatarAction, changePasswordAction, updateNameAction } from "@/app/(app)/account/actions";
import { PasswordInput } from "@/components/account/password-input";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { LogoutButton } from "@/components/layout/logout-button";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { ROLE_LABELS } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { getMyAccount } from "@/server/services/account-service";

export const metadata: Metadata = { title: "حسابي" };

/** «حسابي»: own details, display name, profile picture, password, logout. Job title and permissions are set by management. */
export default async function AccountPage() {
  const user = await requireUser();
  const me = await getMyAccount(prisma, user);
  return (
    <div className="mx-auto max-w-xl space-y-4">
      <PageHeader title="حسابي" subtitle={me.jobTitle ? `${me.name} — ${me.jobTitle}` : me.name} />
      <section className="flex items-center gap-4 rounded-2xl border border-line bg-surface p-4" data-testid="account-details">
        {me.hasAvatar ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`/api/account/avatar/${me.id}`} alt="" className="size-16 rounded-full object-cover" />
        ) : (
          <span className="flex size-16 items-center justify-center rounded-full bg-violet-soft font-display text-2xl font-semibold text-violet">{me.name.trim().charAt(0)}</span>
        )}
        <dl className="min-w-0 space-y-0.5 text-sm">
          <div><dt className="inline text-graphite">الاسم: </dt><dd className="inline font-semibold">{me.name}</dd></div>
          <div><dt className="inline text-graphite">نوع الحساب: </dt><dd className="inline">{ROLE_LABELS[me.role]}</dd></div>
          <div><dt className="inline text-graphite">المسمى الوظيفي: </dt><dd className="inline">{me.jobTitle ?? "—"}</dd></div>
          <div><dt className="inline text-graphite">البريد: </dt><dd className="inline" dir="ltr">{me.email}</dd></div>
          {me.departments.length > 0 && <div><dt className="inline text-graphite">الأقسام: </dt><dd className="inline">{me.departments.join("، ")}</dd></div>}
        </dl>
      </section>
      <section className="space-y-3 rounded-2xl border border-line bg-surface p-4">
        <h2 className="font-display font-semibold">الاسم والصورة</h2>
        <ActionForm action={updateNameAction} submitLabel="حفظ الاسم" successText="اتحفظ ✓">
          <Inline label="الاسم اللي بيظهر"><input name="name" defaultValue={me.name} required minLength={2} maxLength={100} className={inputClass} /></Inline>
        </ActionForm>
        <ActionForm action={avatarAction} submitLabel="رفع الصورة" successText="اتغيرت الصورة ✓">
          <Inline label="صورة شخصية (PNG / JPG / WebP)"><input name="avatar" type="file" accept="image/png,image/jpeg,image/webp" required className="text-sm" /></Inline>
        </ActionForm>
        <p className="text-xs text-graphite">المسمى الوظيفي والصلاحيات بيحددها المدير من «المستخدمين».</p>
      </section>
      <section className="space-y-3 rounded-2xl border border-line bg-surface p-4" data-testid="change-password">
        <h2 className="font-display font-semibold">تغيير كلمة السر</h2>
        <ActionForm action={changePasswordAction} submitLabel="حفظ كلمة السر" successText="اتغيرت كلمة السر ✓ — اتعمل خروج من الأجهزة التانية">
          <PasswordInput name="current" label="كلمة السر الحالية" autoComplete="current-password" />
          <PasswordInput name="next" label="كلمة السر الجديدة" autoComplete="new-password" />
          <PasswordInput name="confirm" label="تأكيد كلمة السر الجديدة" autoComplete="new-password" />
        </ActionForm>
      </section>
      <LogoutButton />
    </div>
  );
}
