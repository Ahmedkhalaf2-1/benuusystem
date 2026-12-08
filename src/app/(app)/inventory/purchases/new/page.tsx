import type { Metadata } from "next";
import { PurchaseForm } from "@/components/inventory/purchase-form";
import { PageHeader } from "@/components/page-header";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { todayDateString } from "@/lib/dates";
import { prisma } from "@/lib/db/prisma";
import { listAccountOptions } from "@/server/services/treasury-service";

export const metadata: Metadata = { title: "تسجيل شراء" };

/** «المشتريات» → تسجيل شراء: stock in, purchase history, payable / treasury, allocated to a department. */
export default async function NewPurchasePage(props: PageProps<"/inventory/purchases/new">) {
  const user = await requirePermission("inventory:receive");
  const sp = await props.searchParams;
  const canPay = hasPermission(user, "payables:pay");
  const [products, departments, suppliers, accounts] = await Promise.all([
    prisma.productPreset.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, unit: true, sizes: true, departmentId: true, defaultSupplierId: true, variant: true } }),
    prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    canPay ? listAccountOptions(prisma, user) : Promise.resolve([]),
  ]);
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <PageHeader title="تسجيل شراء" subtitle="المخزن بيزيد فورًا، والمبلغ يتسجل على المورد أو يخرج من الخزنة" backHref="/inventory/purchases" backLabel="المشتريات" />
      <PurchaseForm
        products={products}
        departments={departments}
        suppliers={suppliers}
        accounts={accounts}
        today={todayDateString()}
        initialProductId={typeof sp.productId === "string" ? sp.productId : undefined}
        canAddProduct={hasPermission(user, "inventory:manage")}
      />
    </div>
  );
}
