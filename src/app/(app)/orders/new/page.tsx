import type { Metadata } from "next";
import { BackLink } from "@/components/page-header";
import { InvoiceOrderForm } from "@/components/orders/invoice/invoice-order-form";
import { emptyInvoiceDraft } from "@/components/orders/invoice/draft";
import { requirePermission } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { listAccountOptions, treasuryRequiresAccount } from "@/server/services/treasury-service";
import { listActiveDepartmentKinds } from "@/server/services/department-service";
import { listActiveProducts } from "@/server/services/product-preset-service";
import { listAssignableStaff } from "@/server/services/order-visibility-service";
import { listOptions } from "@/server/services/option-service";
import Link from "next/link";
import { OrderForm } from "@/components/orders/order-form";
import { emptyOrderDraft } from "@/components/orders/order-draft";
import { recentMaterials } from "@/server/services/order-service";
import { listDepartmentOptions } from "@/server/services/department-service";
import { listActivePresetNames } from "@/server/services/product-preset-service";

export const metadata: Metadata = { title: "أوردر جديد" };

/**
 * «أوردر جديد»: one customer, one order, one invoice with items from any of
 * the five departments (each with its own progressive specifications).
 */
export default async function NewOrderPage(props: PageProps<"/orders/new">) {
  const user = await requirePermission("orders:create");
  const { customer: customerId, form } = await props.searchParams;

  // Coming from a customer's page: start with that customer selected.
  const preselected =
    typeof customerId === "string" && /^[0-9a-f-]{36}$/i.test(customerId)
      ? await prisma.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, phone: true } })
      : null;
  if (preselected && !hasPermission(user, "customers:view-contact")) preselected.phone = null;

  const access = hasPermission(user, "orders:manage-access") ? { staff: await listAssignableStaff(prisma, user), initial: { visibility: "PRIVATE" as const, userIds: [] } } : undefined;

  // «النموذج القديم»: the previous single-kind form, kept for work outside the
  // five departments (e.g. «كوفرات») — same server rules, same records.
  if (form === "classic") {
    return (
      <div className="mx-auto max-w-2xl">
        <BackLink href="/orders/new" label="النموذج الجديد (متعدد الأقسام)" />
        <OrderForm
          mode="create"
          initial={emptyOrderDraft(preselected ? { mode: "existing", ...preselected } : null)}
          materialSuggestions={await recentMaterials(prisma, user)}
          accounts={await listAccountOptions(prisma, user)}
          treasuryCutover={(await treasuryRequiresAccount(prisma)).cutover}
          departments={await listDepartmentOptions(prisma, user)}
          presets={await listActivePresetNames(prisma, user)}
          access={access}
        />
      </div>
    );
  }

  const [options, products, activeKinds, accounts, treasury] = await Promise.all([
    listOptions(prisma, user),
    listActiveProducts(prisma, user),
    listActiveDepartmentKinds(prisma, user),
    listAccountOptions(prisma, user),
    treasuryRequiresAccount(prisma),
  ]);

  return (
    <div className="mx-auto max-w-2xl">
      <BackLink href="/orders" label="كل الأوردرات" />
      <p className="mb-3 text-sm text-graphite">
        شغل خارج الأقسام الخمسة (زي الكوفرات)؟{" "}
        <Link href={`/orders/new?form=classic${preselected ? `&customer=${preselected.id}` : ""}`} className="font-semibold text-violet hover:underline">
          استخدم النموذج القديم
        </Link>
      </p>
      <InvoiceOrderForm
        mode="create"
        initial={emptyInvoiceDraft(preselected ? { mode: "existing", ...preselected } : null)}
        options={options}
        products={products}
        activeKinds={activeKinds}
        canAddOptions={hasPermission(user, "options:add")}
        canAddProducts={hasPermission(user, "inventory:manage")}
        accounts={accounts}
        treasuryCutover={treasury.cutover}
        // Owner picks who sees the order; new orders start private. A staff
        // member's own order is shared with them only (set by the server).
        access={access}
      />
    </div>
  );
}
