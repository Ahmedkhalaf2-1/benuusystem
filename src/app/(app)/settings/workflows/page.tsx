import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { WorkflowEditor } from "@/components/settings/workflow-editor";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { listTemplates } from "@/server/services/workflow-service";

export const metadata: Metadata = { title: "مراحل الإنتاج" };

/** «مراحل الإنتاج»: one template per service. Existing orders keep their own stages. */
export default async function WorkflowsPage() {
  const user = await requirePermission("workflows:configure");
  const templates = await listTemplates(prisma, user);
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="مراحل الإنتاج" subtitle="لكل نوع خدمة. التعديل بيسري على البنود الجديدة بس — الأوردرات القديمة بتفضل بمراحلها." backHref="/more" backLabel="المزيد" />
      {templates.map((t) => (
        <WorkflowEditor key={t.id} templateId={t.id} name={`${t.serviceLabel} — ${t.name}`} initial={t.stages.map((s) => ({ id: s.id, label: s.label, isActive: s.isActive, beforeProduction: s.beforeProduction, onlyWithDependents: s.onlyWithDependents }))} />
      ))}
    </div>
  );
}
