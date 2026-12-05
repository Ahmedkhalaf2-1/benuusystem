import type { Metadata } from "next";
import { ExpenseForm } from "@/components/finance/expense-form";
import { ReceiptText } from "lucide-react";
import { FlowHeader } from "@/components/ds/primitives";
import type { ExpenseCategory } from "@/generated/prisma/enums";
import { requirePermission } from "@/lib/auth/current-user";
import { todayDateString } from "@/lib/dates";
import { EXPENSE_CATEGORIES } from "@/lib/finance/labels";

import { prisma } from "@/lib/db/prisma";
import { listAccountOptions } from "@/server/services/treasury-service";
import { listExpenseCategories } from "@/server/services/management-accounting-service";
import { hasPermission } from "@/lib/auth/permissions";
export const metadata: Metadata = { title: "سجل مصروف" };

export default async function NewExpensePage(props: PageProps<"/expenses/new">) {
  const user = await requirePermission("expenses:record");
  const { category } = await props.searchParams;
  const initial = EXPENSE_CATEGORIES.includes(category as ExpenseCategory) ? (category as ExpenseCategory) : undefined;
  return (
    <div className="mx-auto max-w-lg">
      <FlowHeader icon={ReceiptText} hue="amber" title="سجل مصروف" backHref="/accounts" backLabel="الحسابات" context="مصاريف المحل العامة (مش تكلفة أوردر معيّن)" />
      <ExpenseForm
        today={todayDateString()}
        initialCategory={initial}
        accounts={await listAccountOptions(prisma, user)}
        categories={await listExpenseCategories(prisma)}
        departments={await prisma.department.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } })}
        canCreateCategory={hasPermission(user, "budgets:manage")}
      />
    </div>
  );
}
