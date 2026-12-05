import { withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { buildFinancialCsv } from "@/server/services/financial-export-service";

/**
 * GET /api/exports/{customer-statement|supplier-statement|department-profit|treasury|expenses|order-profit|overdue|budget}
 * Query: id, from, to, month, accountId. Needs «finance:export» plus the report's own permission (checked in the service).
 */
export const GET = withApiHandler(async (request: Request, context: { params: Promise<{ report: string }> }) => {
  const user = await requireApiUser("finance:export");
  const { report } = await context.params;
  const p = Object.fromEntries(new URL(request.url).searchParams) as Record<string, string | undefined>;
  const { name, body } = await buildFinancialCsv(prisma, user, report, p);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="benuuprint-${name}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
});
