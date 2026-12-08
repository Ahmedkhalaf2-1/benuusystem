import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CountSheet } from "@/components/inventory/count-sheet";
import { PageHeader } from "@/components/page-header";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { todayDateString } from "@/lib/dates";
import { monthLabelAr } from "@/lib/period/month";
import { getInventoryCount } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "جرد" };

export default async function CountPage(props: PageProps<"/inventory/counts/[id]">) {
  const user = await requirePermission("inventory:view");
  const { id } = await props.params;
  const count = await getInventoryCount(prisma, user, id);
  if (!count) notFound();
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title={`جرد ${monthLabelAr(count.month)}`} subtitle={`${count.warehouse}${count.countDate ? ` · اتعد يوم ${count.countDate}` : ""} · شهر التقرير ${monthLabelAr(count.month)}`} backHref="/inventory/counts" backLabel="الجرد الشهري" />
      <CountSheet today={todayDateString()} count={count} canCount={hasPermission(user, "inventory:adjust") && count.status === "OPEN"} canAdjust={hasPermission(user, "inventory:adjust")} />
    </div>
  );
}
