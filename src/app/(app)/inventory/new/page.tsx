import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { ProductForm } from "@/components/inventory/product-form";
import { requirePermission } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";

export const metadata: Metadata = { title: "منتج جديد" };

export default async function NewProductPage() {
  await requirePermission("inventory:manage");
  const [sizes, suppliers] = await Promise.all([
    prisma.optionValue.findMany({ where: { category: "SIZE", isActive: true }, orderBy: { sortOrder: "asc" }, select: { labelAr: true } }),
    prisma.supplier.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <PageHeader title="منتج جديد في المخزن" backHref="/inventory" backLabel="المخزن" />
      <ProductForm sizeOptions={sizes.map((s) => s.labelAr)} suppliers={suppliers} />
    </div>
  );
}
