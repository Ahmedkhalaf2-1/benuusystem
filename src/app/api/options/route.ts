import { apiOk, parseJsonBody, withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { z } from "zod";
import { createOption, listOptions } from "@/server/services/option-service";

/** Active options for the order form: GET /api/options */
export const GET = withApiHandler(async () => {
  const user = await requireApiUser();
  return apiOk(await listOptions(prisma, user), { headers: { "Cache-Control": "no-store" } });
});

/** «+» from the order form: POST /api/options { category, labelAr, labelEn?, parentId? } */
export const POST = withApiHandler(async (request: Request) => {
  const user = await requireApiUser("options:add");
  const body = await parseJsonBody(request, z.unknown());
  const result = await createOption(prisma, user, body, "inline");
  return apiOk(result, { status: result.created ? 201 : 200, headers: { "Cache-Control": "no-store" } });
});
