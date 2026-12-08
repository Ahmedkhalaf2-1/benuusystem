import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Truck } from "lucide-react";
import { FlowHeader } from "@/components/ds/primitives";
import { BatchForm } from "@/components/production/batch-form";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { todayDateString } from "@/lib/dates";
import { formatOrderNumber } from "@/lib/orders/labels";
import { getDepartmentOrder, productionGroups } from "@/server/services/department-service";
import { orNotFound } from "../../../../load";

export const metadata: Metadata = { title: "تسجيل تسليم القسم" };

/** «تسجيل تسليم» from a department (its «تسجيل تسليم» switch): its items only; the server re-checks everything. */
export default async function DepartmentDeliveryPage(props: PageProps<"/departments/[id]/orders/[orderId]/deliveries">) {
  const user = await requireUser();
  const { id, orderId } = await props.params;
  const view = await orNotFound(() => getDepartmentOrder(prisma, user, id, orderId));
  if (!view.department.canRecordDelivery) notFound();
  const back = `/departments/${view.department.departmentId}/orders/${view.order.id}`;
  if (view.order.status === "CANCELLED" || view.order.status === "COMPLETED") redirect(back);
  return (
    <div className="mx-auto max-w-2xl">
      <FlowHeader
        icon={Truck}
        hue="teal"
        title="تسجيل تسليم"
        backHref={back}
        backLabel="رجوع للأوردر"
        context={
          <>
            <span dir="ltr" className="tabular">{formatOrderNumber(view.order.number)}</span> · {view.department.name} — {view.order.title}
          </>
        }
      />
      <BatchForm kind="delivery" orderId={view.order.id} unit={view.order.unit} groups={productionGroups(view.items)} today={todayDateString()} departmentId={view.department.departmentId} />
    </div>
  );
}
