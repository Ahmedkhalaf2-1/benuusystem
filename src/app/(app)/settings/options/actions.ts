"use server";

import { redirect } from "next/navigation";
import { toActionResult, type ActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { createOption, updateOption } from "@/server/services/option-service";

/** «الاختيارات» settings. The service re-checks "options:manage". */
export async function createOptionAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const category = String(formData.get("category") ?? "");
  const failure = await toActionResult(() =>
    createOption(prisma, user, { category, labelAr: formData.get("labelAr"), labelEn: formData.get("labelEn") || null, parentId: formData.get("parentId") || null }, "settings"),
  );
  if (failure) return failure;
  redirect(`/settings/options?category=${encodeURIComponent(category)}&saved=created`);
}

export async function updateOptionAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const category = String(formData.get("category") ?? "");
  const active = formData.get("isActive");
  const sort = formData.get("sortOrder");
  const failure = await toActionResult(() =>
    updateOption(prisma, user, {
      id: formData.get("id"),
      ...(formData.has("labelAr") ? { labelAr: formData.get("labelAr"), labelEn: formData.get("labelEn") || null } : {}),
      ...(active === "yes" || active === "no" ? { isActive: active === "yes" } : {}),
      ...(typeof sort === "string" && sort !== "" ? { sortOrder: Number(sort) } : {}),
    }),
  );
  if (failure) return failure;
  redirect(`/settings/options?category=${encodeURIComponent(category)}&saved=updated`);
}
