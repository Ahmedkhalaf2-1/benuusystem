"use client";

import { CheckCircle2, Circle, CircleDot, Lock } from "lucide-react";
import { consumeAction, handoverAction, placementHandoverAction, shortageAction, stageAction } from "@/app/(app)/inventory/actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { StagePhotos } from "@/components/production/stage-photos";
import { formatDateTimeAr, todayDateString } from "@/lib/dates";
import { decimalToMilli, formatStock } from "@/lib/inventory/config";
import { formatNumber } from "@/lib/numbers";
import { cn } from "@/lib/utils";
import type { ItemOperations, OrderDimensions } from "@/server/services/production-flow-service";

const DIM = {
  production: { NOT_STARTED: "الإنتاج لسه مبدأش", IN_PROGRESS: "الإنتاج شغال", COMPLETED: "الإنتاج خلص" },
  delivery: { NONE: "لسه متسلمش حاجة", PARTIAL: "متسلم جزئيًا", FULL: "اتسلم بالكامل" },
  materials: { NONE: "", OK: "الخامات متوفرة", WAITING: "مستني خامات / مشتريات" },
} as const;

/** The order's separate status dimensions (never collapsed into one status). */
export function DimensionChips({ d, deliveredOn }: { d: OrderDimensions; deliveredOn: string | null }) {
  const chip = (text: string, tone: "ok" | "warn" | "bad" | "plain") =>
    text ? (
      <span className={cn("inline-flex h-7 items-center rounded-full px-3 text-xs font-semibold", tone === "ok" && "bg-success-soft text-success-ink", tone === "warn" && "bg-warning-soft text-warning-ink", tone === "bad" && "bg-danger-soft text-danger-ink", tone === "plain" && "bg-well text-ink")}>
        {text}
      </span>
    ) : null;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="order-dimensions">
      {chip(DIM.production[d.production], d.production === "COMPLETED" ? "ok" : "plain")}
      {chip(DIM.delivery[d.delivery], d.delivery === "FULL" ? "ok" : d.delivery === "PARTIAL" ? "warn" : "plain")}
      {d.materials !== "NONE" && chip(DIM.materials[d.materials], d.materials === "OK" ? "ok" : "warn")}
      {d.readyToDeliver && chip("فيه قطع جاهزة للتسليم", "warn")}
      {d.delayed && chip("متأخر عن ميعاد التسليم", "bad")}
      {deliveredOn && chip(`اتسلم بالكامل ${deliveredOn}`, "ok")}
    </div>
  );
}

type Can = { stages: boolean; consume: boolean; handover: boolean; shortage: boolean };

/**
 * One item's production card: next action, workflow stages, placement × size
 * progress, garments received / handed over, materials and shortages.
 * `departmentId`: actions from a department view (membership-authorized).
 */
export function ItemOperationsCard({ orderId, item, can, departmentId }: { orderId: string; item: ItemOperations; can: Can; departmentId?: string }) {
  const dept = departmentId ? <input type="hidden" name="departmentId" value={departmentId} /> : null;
  return (
    <article className="space-y-3 rounded-2xl border border-line bg-surface p-4" data-testid="item-operations">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-display font-semibold">{item.label}</h3>
          <p className="tabular text-sm text-graphite">
            مطلوب {formatNumber(item.quantity)} · اتعمل {formatNumber(item.produced)} · جاهز {formatNumber(item.ready)} · اتسلم {formatNumber(item.delivered)}
          </p>
          <p className="tabular text-xs text-graphite">
            فاضل إنتاج {formatNumber(item.remainingProduction)} · جاهز ومتسلمش {formatNumber(item.readyNotDelivered)} · فاضل تسليم {formatNumber(item.remainingDelivery)}
            {item.shortage > 0 && <span className="font-semibold text-red"> · عجز متسجل {formatNumber(item.shortage)}</span>}
          </p>
        </div>
        <span className="rounded-full bg-brand-soft px-3 py-1 text-xs font-semibold text-brand-ink" data-testid="next-action">
          الخطوة الجاية: {item.next}
        </span>
      </div>

      {item.dependency && (
        <p className="rounded-xl bg-well p-2.5 text-sm">
          شغل على قطع «{item.dependency.sourceLabel}» — مستلم <b className="tabular">{formatNumber(item.dependency.received)}</b> من {formatNumber(item.quantity)}
          {item.dependency.receivedBySize.length > 0 && <span className="tabular text-xs" dir="ltr"> ({item.dependency.receivedBySize.map((s) => `${s.size}:${s.received}`).join(" ")})</span>}. التسليم للعميل بيتسجل مع القطعة نفسها.
        </p>
      )}

      {item.workflow && (
        <details open={item.workflow.blocking.length > 0}>
          <summary className="cursor-pointer text-sm font-semibold">مراحل الإنتاج {item.workflow.blocking.length > 0 && <span className="text-warning-ink">(لازم تخلص قبل تسجيل الإنتاج)</span>}</summary>
          <ol className="mt-2 space-y-2" data-testid="workflow-stages">
            {item.workflow.stages.map((s) => (
              <li key={s.id} className="rounded-xl bg-well p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-2 text-sm font-semibold">
                    {s.status === "COMPLETED" ? <CheckCircle2 className="size-4 text-success-ink" aria-hidden="true" /> : s.status === "IN_PROGRESS" ? <CircleDot className="size-4 text-violet" aria-hidden="true" /> : <Circle className="size-4 text-graphite" aria-hidden="true" />}
                    {s.label}
                    {s.beforeProduction && s.status !== "COMPLETED" && <Lock className="size-3.5 text-warning-ink" aria-label="لازم قبل الإنتاج" />}
                  </p>
                  {can.stages && s.status !== "COMPLETED" && (
                    <div className="flex gap-2">
                      {s.status === "PENDING" && (
                        <ActionForm action={stageAction} submitLabel="ابدأ" variant="outline" successText="">
                          <input type="hidden" name="orderId" value={orderId} />
                          {dept}
                          <input type="hidden" name="stageId" value={s.id} />
                          <input type="hidden" name="action" value="start" />
                          <input type="hidden" name="expectedVersion" value={s.version} />
                        </ActionForm>
                      )}
                      <ActionForm action={stageAction} submitLabel="خلصت" successText="">
                        <input type="hidden" name="orderId" value={orderId} />
                        {dept}
                        <input type="hidden" name="stageId" value={s.id} />
                        <input type="hidden" name="action" value="complete" />
                        <input type="hidden" name="expectedVersion" value={s.version} />
                        <input name="notes" maxLength={500} placeholder="ملاحظات (اختياري)" aria-label={`ملاحظات ${s.label}`} className={cn(inputClass, "h-9 text-sm")} />
                      </ActionForm>
                    </div>
                  )}
                </div>
                {(s.startedAt || s.completedAt) && (
                  <p className="text-xs text-graphite">
                    {s.startedAt && `بدأت ${formatDateTimeAr(s.startedAt)} (${s.startedBy})`}
                    {s.completedAt && ` · خلصت ${formatDateTimeAr(s.completedAt)} (${s.completedBy})`}
                  </p>
                )}
                {s.notes && <p className="text-xs">{s.notes}</p>}
                <StagePhotos stageId={s.id} ids={s.attachmentIds} canAdd={can.stages} departmentId={departmentId} />
              </li>
            ))}
          </ol>
        </details>
      )}

      {item.matrix.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="placement-matrix">
            <thead className="text-xs text-graphite">
              <tr className="[&>th]:px-2 [&>th]:py-1 [&>th]:text-start">
                <th>المكان</th>
                {item.matrix[0]!.sizes.map((s) => (
                  <th key={s.sizeId ?? "all"} dir="ltr">
                    {s.size ?? "الكل"}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {item.matrix.map((row) => (
                <tr key={row.placementId} className="[&>td]:px-2 [&>td]:py-1.5">
                  <td className="font-semibold">{row.placement}</td>
                  {row.sizes.map((s) => (
                    <td key={s.sizeId ?? "all"} className={cn("tabular", s.done >= s.required ? "text-success-ink" : "")} title={`مطلوب ${s.required} · اتعمل ${s.done} · اتسلم ${s.handed} · باقي ${s.remaining}`}>
                      {s.done}/{s.required}
                      {s.handed > 0 && <span className="block text-[0.7rem] text-graphite">اتسلم {s.handed}</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-xs text-graphite">اتعمل/مطلوب لكل مكان ومقاس. «اتسلم» = شغل المكان اتسلّم (داخلي) — مش تسليم قطع للعميل.</p>
          {can.handover && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm font-semibold text-violet">تسليم شغل مكان</summary>
              <ActionForm action={placementHandoverAction} submitLabel="تسليم" className="mt-2">
                <input type="hidden" name="orderId" value={orderId} />
                {dept}
                <input type="hidden" name="orderGroupId" value={item.id} />
                <div className="grid gap-2 sm:grid-cols-3">
                  <Inline label="المكان">
                    <select name="placementId" className={inputClass} required>
                      {item.matrix.map((r) => (
                        <option key={r.placementId} value={r.placementId}>
                          {r.placement}
                        </option>
                      ))}
                    </select>
                  </Inline>
                  {item.sizes.length > 0 && (
                    <Inline label="المقاس">
                      <select name="orderGroupSizeId" className={inputClass} required>
                        {item.sizes.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </Inline>
                  )}
                  <Inline label="العدد">
                    <input name="quantity" inputMode="numeric" dir="ltr" required className={`${inputClass} text-left`} />
                  </Inline>
                </div>
              </ActionForm>
            </details>
          )}
        </div>
      )}

      {item.materials.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-semibold">{item.materials.some((m) => m.purpose === "MATERIAL") ? "الخامة" : "من المخزن"}</p>
          {item.materials.map((m) => (
            <div key={m.requirementId} className="rounded-xl bg-well p-2.5 text-sm">
              <p className="font-semibold">
                {m.product}
                {m.size && <span dir="ltr"> · {m.size}</span>}
              </p>
              <p className="tabular text-xs text-graphite">
                مطلوب {formatStock(decimalToMilli(m.required), m.unit)} · محجوز {formatStock(decimalToMilli(m.reserved), m.unit)} · اتصرف {formatStock(decimalToMilli(m.consumed), m.unit)} · في الطريق {formatStock(decimalToMilli(m.onOrder), m.unit)}
                {decimalToMilli(m.toProcure) > 0n && <span className="font-semibold text-warning-ink"> · لسه يتشرى {formatStock(decimalToMilli(m.toProcure), m.unit)}</span>}
              </p>
              {can.consume && m.purpose === "MATERIAL" && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm font-semibold text-violet">تسجيل الخامة المستهلكة فعلًا</summary>
                  <ActionForm action={consumeAction} submitLabel="تسجيل" className="mt-2">
                    <input type="hidden" name="orderId" value={orderId} />
                    {dept}
                    <input type="hidden" name="orderGroupId" value={item.id} />
                    <input type="hidden" name="productId" value={m.productId} />
                    <input type="hidden" name="size" value={m.size} />
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Inline label="الكمية المستهلكة" hint="بالفعل — شامل الهالك لو فيه">
                        <input name="quantity" inputMode="decimal" dir="ltr" defaultValue={m.required} required className={`${inputClass} text-left`} />
                      </Inline>
                      <Inline label="التاريخ">
                        <input type="date" name="date" defaultValue={todayDateString()} max={todayDateString()} className={inputClass} />
                      </Inline>
                    </div>
                  </ActionForm>
                </details>
              )}
            </div>
          ))}
        </div>
      )}

      {can.handover && item.dependents.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-semibold text-violet">تسليم قطع لقسم التطريز / الطباعة</summary>
          <ActionForm action={handoverAction} submitLabel="تسليم" className="mt-2">
            <input type="hidden" name="orderId" value={orderId} />
            {dept}
            <div className="grid gap-2 sm:grid-cols-3">
              <Inline label="للبند">
                <select name="dependentGroupId" className={inputClass} required>
                  {item.dependents.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </Inline>
              {item.sizes.length > 0 && (
                <Inline label="المقاس">
                  <select name="sourceSizeId" className={inputClass} required>
                    {item.sizes.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </Inline>
              )}
              <Inline label="عدد القطع">
                <input name="quantity" inputMode="numeric" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
            </div>
          </ActionForm>
        </details>
      )}

      {can.shortage && item.remainingProduction > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-semibold text-red">تسجيل عجز</summary>
          <ActionForm action={shortageAction} submitLabel="تسجيل العجز" variant="destructive" confirm="العجز مش بيقلل الفاتورة ولا بيعتبر القطع اتسلمت. تسجله؟" className="mt-2">
            <input type="hidden" name="orderId" value={orderId} />
            <input type="hidden" name="orderGroupId" value={item.id} />
            <div className="grid gap-2 sm:grid-cols-2">
              <Inline label="عدد القطع">
                <input name="quantity" inputMode="numeric" dir="ltr" required className={`${inputClass} text-left`} />
              </Inline>
              <Inline label="السبب">
                <input name="reason" required minLength={3} maxLength={300} className={inputClass} />
              </Inline>
            </div>
          </ActionForm>
        </details>
      )}
      {item.shortages.length > 0 && (
        <ul className="text-xs text-red">
          {item.shortages.map((s) => (
            <li key={s.id}>
              عجز {s.quantity}
              {s.size ? ` (${s.size})` : ""}
              {s.placement ? ` — ${s.placement}` : ""}: {s.reason} — {s.by}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

