import type { Metadata } from "next";
import { createEquipmentAction, equipmentConditionAction } from "@/app/(app)/inventory/actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { cn } from "@/lib/utils";
import { EQUIPMENT_CONDITION_LABELS, EQUIPMENT_CONDITIONS, listEquipment, type EquipmentCondition } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "مخزون الطباعة" };

const TONE: Record<EquipmentCondition, string> = { READY: "bg-success-soft text-success-ink", NEEDS_REPAIR: "bg-warning-soft text-warning-ink", OUT_OF_SERVICE: "bg-danger-soft text-danger-ink" };

/** «مخزون الطباعة»: printers and equipment — one row per unit, outside the stock ledger. */
export default async function EquipmentPage() {
  const user = await requireUser();
  const [units, departments] = await Promise.all([listEquipment(prisma, user), prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } })]);
  const canManage = hasPermission(user, "inventory:manage");
  const counts = EQUIPMENT_CONDITIONS.map((c) => ({ c, n: units.filter((u) => u.condition === c).length }));
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title="مخزون الطباعة" subtitle={`${units.length} ماكينة / معدة — منفصلة عن الخامات، ومش بتتخصم مع الإنتاج`} backHref="/inventory" backLabel="المخزن" />
      <div className="flex flex-wrap gap-2">
        {counts.map(({ c, n }) => (
          <span key={c} className={cn("inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-sm font-semibold", TONE[c])}>
            {EQUIPMENT_CONDITION_LABELS[c]} <b className="tabular">{n}</b>
          </span>
        ))}
      </div>
      {canManage && (
        <details className="rounded-2xl border border-line bg-surface p-4" open={units.length === 0}>
          <summary className="cursor-pointer font-semibold">إضافة ماكينة / معدة</summary>
          <ActionForm action={createEquipmentAction} submitLabel="إضافة" className="mt-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Inline label="الاسم">
                <input name="name" required maxLength={80} className={inputClass} placeholder="مثال: طابعة DTF إبسون" />
              </Inline>
              <Inline label="القسم">
                <select name="departmentId" className={inputClass}>
                  <option value="">—</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </Inline>
              <Inline label="العدد (كل وحدة بتتابع لوحدها)">
                <input name="quantity" type="number" min={1} max={50} defaultValue={1} className={inputClass} />
              </Inline>
              <Inline label="الحالة">
                <select name="condition" className={inputClass}>
                  {EQUIPMENT_CONDITIONS.map((c) => (
                    <option key={c} value={c}>
                      {EQUIPMENT_CONDITION_LABELS[c]}
                    </option>
                  ))}
                </select>
              </Inline>
              <Inline label="ملاحظات">
                <input name="notes" maxLength={500} className={inputClass} />
              </Inline>
            </div>
          </ActionForm>
        </details>
      )}
      <ul className="grid gap-3 sm:grid-cols-2" data-testid="equipment-list">
        {units.map((u) => (
          <li key={u.id} className="space-y-2 rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-display font-semibold">{u.code}</p>
                <p className="text-xs text-graphite">{u.department?.name ?? "من غير قسم"}</p>
              </div>
              <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold", TONE[u.condition as EquipmentCondition])}>{EQUIPMENT_CONDITION_LABELS[u.condition as EquipmentCondition]}</span>
            </div>
            {u.notes && <p className="text-sm">{u.notes}</p>}
            {canManage && (
              <ActionForm action={equipmentConditionAction} submitLabel="تحديث الحالة" variant="outline" successText="اتحدّث ✓">
                <input type="hidden" name="id" value={u.id} />
                <div className="flex flex-wrap gap-2">
                  <select name="condition" defaultValue={u.condition} aria-label={`حالة ${u.code}`} className={cn(inputClass, "h-10 w-auto")}>
                    {EQUIPMENT_CONDITIONS.map((c) => (
                      <option key={c} value={c}>
                        {EQUIPMENT_CONDITION_LABELS[c]}
                      </option>
                    ))}
                  </select>
                  <input name="notes" maxLength={500} placeholder="ملاحظة (اختياري)" aria-label={`ملاحظة ${u.code}`} className={cn(inputClass, "h-10 min-w-0 flex-1")} />
                </div>
              </ActionForm>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
