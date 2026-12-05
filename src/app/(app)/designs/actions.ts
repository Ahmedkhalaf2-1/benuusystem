"use server";

import { redirect } from "next/navigation";
import { toActionResult, type ActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { updateDesign } from "@/server/services/design-service";

/** Archive / restore / rename a design. The service re-checks "designs:manage". */
export async function updateDesignAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const archived = formData.get("archived");
  const back = String(formData.get("back") ?? "/designs");
  const failure = await toActionResult(() =>
    updateDesign(prisma, user, {
      id: formData.get("id"),
      ...(formData.has("title") ? { title: formData.get("title") } : {}),
      ...(archived === "yes" || archived === "no" ? { archived: archived === "yes" } : {}),
    }),
  );
  if (failure) return failure;
  redirect(back.startsWith("/designs") ? back : "/designs");
}
