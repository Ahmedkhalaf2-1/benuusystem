import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Truck } from "lucide-react";
import { FlowHeader } from "@/components/ds/primitives";
import { BatchForm } from "@/components/production/batch-form";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { orderScope } from "@/server/services/order-access";
import { todayDateString } from "@/lib/dates";
import { formatOrderNumber } from "@/lib/orders/labels";
import { getOrderProduction } from "@/server/services/production-service";

export const metadata: Metadata = { title: "تسجيل تسليم" };

export default async function NewDeliveryPage(props: PageProps<"/orders/[id]/deliveries/new">) {
  const user = await requirePermission("deliveries:record");
  const { id } = await props.params;
  const order = /^[0-9a-f-]{36}$/i.test(id)
    ? await prisma.order.findFirst({ where: { AND: [{ id, archivedAt: null }, orderScope(user)] }, select: { id: true, number: true, title: true, status: true, customer: { select: { name: true } } } })
    : null;
  if (!order) notFound();
  if (order.status === "CANCELLED") redirect(`/orders/${order.id}`);
  const production = (await getOrderProduction(prisma, user, order.id))!;
  return (
    <div className="mx-auto max-w-2xl">
      <FlowHeader
        icon={Truck}
        hue="teal"
        title="تسجيل تسليم"
        backHref={`/orders/${order.id}#production`}
        backLabel="رجوع للأوردر"
        context={
          <>
            <span dir="ltr" className="tabular">{formatOrderNumber(order.number)}</span> · {order.customer.name} — {order.title}
          </>
        }
      />
      <BatchForm kind="delivery" orderId={order.id} unit={production.unit} groups={production.groups} today={todayDateString()} />
    </div>
  );
}
