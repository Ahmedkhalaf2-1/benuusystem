import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ResetForm } from "@/components/settings/reset-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { isOwner } from "@/lib/auth/permissions";
import { RESET_PHRASE } from "@/server/services/system-reset-service";

export const metadata: Metadata = { title: "منطقة الخطر" };

/** Owner only: «تصفير بيانات النظام». */
export default async function DangerZonePage() {
  const user = await requireUser();
  if (!isOwner(user)) redirect("/no-access");
  return (
    <div className="mx-auto max-w-xl space-y-4">
      <PageHeader title="منطقة الخطر" subtitle="إعدادات النظام" backHref="/more" backLabel="المزيد" />
      <section className="space-y-3 rounded-2xl border-2 border-danger/60 bg-surface p-4">
        <h2 className="font-display text-lg font-semibold text-red">تصفير بيانات النظام</h2>
        <p className="text-sm">بيمسح نهائيًا (ومفيش رجوع):</p>
        <ul className="list-disc ps-5 text-sm text-graphite">
          <li>الأوردرات والفواتير والعملاء والموردين</li>
          <li>المنتجات وأرصدة المخزن والحركات والمشتريات والجرد والمعدات</li>
          <li>الإنتاج والتسليم والتكاليف والمصاريف والدفعات والأرصدة</li>
          <li>حركات الخزنة والأرصدة الافتتاحية (بتبقى صفر) وقفل الشهور والميزانيات وتسويات الشركاء</li>
          <li>الحضور والمرتبات والعمال، والتصميمات والمرفقات</li>
          <li>كل حسابات المستخدمين ما عدا المالك</li>
        </ul>
        <p className="text-sm">بيفضل: حساب المالك وكلمة سره وصورته، الأقسام والمخازن، الاختيارات والمقاسات، قوالب مراحل الإنتاج، تعريف حسابات الخزنة، هوية النظام، وسجل الأمان. النسخ الاحتياطية مش بتتمسح.</p>
        <ResetForm phrase={RESET_PHRASE} />
      </section>
    </div>
  );
}
