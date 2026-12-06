import { withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { csvResponse } from "@/lib/csv";
import { prisma } from "@/lib/db/prisma";
import { buildOperationalCsv } from "@/server/services/operational-export-service";

/**
 * GET /api/exports/operations/{orders|department-workload|production|deliveries|placement-handovers|inventory-movements|material-consumption|procurement}
 * Query: from, to (period reports); status, department, work, q (orders). Each report's own
 * permission and the viewer's order visibility are checked in the service.
 */
export const GET = withApiHandler(async (request: Request, context: { params: Promise<{ report: string }> }) => {
  const user = await requireApiUser();
  const { report } = await context.params;
  const p = Object.fromEntries(new URL(request.url).searchParams) as Record<string, string | undefined>;
  const { name, body } = await buildOperationalCsv(prisma, user, report, p);
  return csvResponse(name, body);
});
