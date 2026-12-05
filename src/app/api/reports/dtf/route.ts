import { withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { dtfCsv, getDtfTracking } from "@/server/services/dtf-tracking-service";

/** CSV export of «متابعة أوردرات DTF» — the same rows and permission-filtered columns as the page. */
export const GET = withApiHandler(async (request: Request) => {
  const user = await requireApiUser("dtf:track");
  const p = new URL(request.url).searchParams;
  const get = (k: string) => p.get(k) ?? undefined;
  const data = await getDtfTracking(prisma, user, { customer: get("customer"), supplierId: get("supplierId"), order: get("order"), from: get("from"), to: get("to"), kind: get("kind"), pass: get("pass") });
  return new Response(dtfCsv(data), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="benuuprint-dtf.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
});
