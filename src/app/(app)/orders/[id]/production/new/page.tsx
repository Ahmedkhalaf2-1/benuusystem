import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Factory } from "lucide-react";
import { FlowHeader } from "@/components/ds/primitives";
import { BatchForm } from "@/components/production/batch-form";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { recordExcessAction } from "@/app/(app)/orders/production-actions";
import { ActionForm, Inline, inputClass } from "@/components/inventory/action-form";
import { prisma } from "@/lib/db/prisma";
import { orderScope } from "@/server/services/order-access";
import { todayDateString } from "@/lib/dates";
import { formatOrderNumber } from "@/lib/orders/labels";
import { getOrderProduction } from "@/server/services/production-service";

export const metadata: Metadata = { title: "تسجيل إنتاج" };

export default async function NewProductionPage(props: PageProps<"/orders/[id]/production/new">) {
  const user = await requirePermission("production:record");
  const { id } = await props.params;
  const order = /^[0-9a-f-]{36}$/i.test(id)
    ? await prisma.order.findFirst({ where: { AND: [{ id, archivedAt: null }, orderScope(user)] }, select: { id: true, number: true, title: true, status: true, customer: { select: { name: true } } } })
    : null;
  if (!order) notFound();
  if (order.status === "CANCELLED" || order.status === "COMPLETED") redirect(`/orders/${order.id}`);
  const production = (await getOrderProduction(prisma, user, order.id))!;
  return (
    <div className="mx-auto max-w-2xl">
      <FlowHeader
        icon={Factory}
        hue="blue"
        title="تسجيل إنتاج"
        backHref={`/orders/${order.id}#production`}
        backLabel="رجوع للأوردر"
        context={
          <>
            <span dir="ltr" className="tabular">{formatOrderNumber(order.number)}</span> · {order.customer.name} — {order.title}
          </>
        }
      />
      <BatchForm kind="production" orderId={order.id} unit={production.unit} groups={production.groups} today={todayDateString()} />
      {hasPermission(user, "production:correct") && production.groups.some((g) => g.ready >= g.quantity) && (
        <details className="mt-6 rounded-2xl border border-line bg-surface p-4" data-testid="excess-form">
          <summary className="cursor-pointer font-semibold">إنتاج زيادة عن المطلوب (استثناء)</summary>
          <p className="mt-1 text-xs text-graphite">بيتسجل لوحده بسبب — مش بيزوّد الجاهز ولا التسليم ولا الفاتورة.</p>
          <ActionForm action={recordExcessAction} submitLabel="تسجيل الزيادة" className="mt-2">
            <input type="hidden" name="orderId" value={order.id} />
            <input type="hidden" name="date" value={todayDateString()} />
            <Inline label="البند">
              <select name="orderGroupId" className={inputClass}>
                {production.groups.filter((g) => g.ready >= g.quantity).map((g) => (
                  <option key={g.id} value={g.id}>{g.label}</option>
                ))}
              </select>
            </Inline>
            <Inline label="العدد الزيادة"><input name="quantity" type="number" min={1} required className={inputClass} /></Inline>
            <Inline label="السبب"><input name="reason" required minLength={3} maxLength={300} className={inputClass} /></Inline>
          </ActionForm>
        </details>
      )}
    </div>
  );
}
