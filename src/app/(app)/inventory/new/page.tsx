import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { ProductForm } from "@/components/inventory/product-form";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { hasPermission } from "@/lib/auth/permissions";
import { listWarehouses } from "@/server/services/operations-inventory-service";

export const metadata: Metadata = { title: "منتج جديد" };

export default async function NewProductPage(props: PageProps<"/inventory/new">) {
  const user = await requirePermission("inventory:manage");
  const sp = await props.searchParams;
  const [sizes, suppliers, warehouses, departments] = await Promise.all([
    prisma.optionValue.findMany({ where: { category: "SIZE", isActive: true }, orderBy: { sortOrder: "asc" }, select: { labelAr: true } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    listWarehouses(prisma),
    prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
  ]);
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <PageHeader title="منتج جديد في المخزن" backHref="/inventory" backLabel="المخزن" />
      <ProductForm
        sizeOptions={sizes.map((s) => s.labelAr)}
        suppliers={suppliers}
        warehouses={warehouses}
        departments={departments}
        defaultWarehouseId={typeof sp.warehouse === "string" ? sp.warehouse : undefined}
        canAddSize={hasPermission(user, "options:add")}
      />
    </div>
  );
}
