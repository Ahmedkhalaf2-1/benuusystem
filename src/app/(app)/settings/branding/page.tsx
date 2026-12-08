import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { brandingAction } from "@/app/(app)/account/actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { isOwner } from "@/lib/auth/permissions";
import { brandingAssetUrl, getBranding } from "@/server/services/branding-service";

export const metadata: Metadata = { title: "هوية النظام" };

/** Owner: system / company name, logo, app icon and favicon — saved in the database and upload dir (no rebuild). */
export default async function BrandingPage() {
  const user = await requireUser();
  if (!isOwner(user)) redirect("/no-access");
  const b = await getBranding();
  const assets = [
    { key: "logo", label: "لوجو الشركة (شاشة الدخول والفواتير)" },
    { key: "icon", label: "أيقونة التطبيق (القايمة والتطبيق المتثبّت)" },
    { key: "favicon", label: "أيقونة المتصفح (Favicon)" },
  ] as const;
  return (
    <div className="mx-auto max-w-xl space-y-4">
      <PageHeader title="هوية النظام" subtitle="الاسم واللوجو والأيقونات — بتتطبق فورًا من غير تحديث للبرنامج" backHref="/more" backLabel="المزيد" />
      <ActionForm action={brandingAction} submitLabel="حفظ الهوية" successText="اتحفظت ✓" className="rounded-2xl border border-line bg-surface p-4">
        <Inline label="اسم النظام"><input name="systemName" defaultValue={b.systemName} required minLength={2} maxLength={60} className={inputClass} /></Inline>
        <Inline label="اسم الشركة"><input name="companyName" defaultValue={b.companyName} required minLength={2} maxLength={60} className={inputClass} /></Inline>
        {assets.map((a) => {
          const url = brandingAssetUrl(b, a.key);
          return (
            <div key={a.key} className="space-y-1.5 rounded-xl bg-well p-3" data-testid={`branding-${a.key}`}>
              <p className="text-sm font-semibold">{a.label}</p>
              {url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={url} alt="" className="h-14 w-auto rounded-lg bg-surface object-contain p-1" />
              ) : (
                <p className="text-xs text-graphite">الافتراضي (Benuuprint)</p>
              )}
              <input name={a.key} type="file" accept="image/png,image/jpeg,image/webp" className="text-sm" />
              {url && (
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" name="reset" value={a.key} className="size-4" /> رجّع الافتراضي
                </label>
              )}
            </div>
          );
        })}
        <p className="text-xs text-graphite">PNG أو JPG أو WebP، أقل من 2 ميجا. الفواتير القديمة اللي اتطبعت بتفضل زي ما هي؛ الجديدة بس بتاخد الهوية الجديدة. التطبيق المتثبّت على الموبايل ممكن ياخد وقت لحد ما يحدّث أيقونته.</p>
      </ActionForm>
    </div>
  );
}
