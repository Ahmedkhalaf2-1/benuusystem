import { execFileSync } from "node:child_process";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { SEED_OPTIONS, normalizeOptionLabel } from "@/lib/options/categories";
import { WORKFLOW_DEFAULTS } from "@/lib/production/workflow-defaults";

/**
 * Integration tests need a disposable PostgreSQL database in TEST_DATABASE_URL.
 * Without it they are skipped (and say so) rather than reported as passing.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
export const hasTestDatabase = Boolean(TEST_DATABASE_URL);

if (!hasTestDatabase) {
  console.warn(
    "\n⚠ TEST_DATABASE_URL is not set — database integration tests are SKIPPED.\n",
  );
}

let migrated = false;

/** Applies migrations to the test database once per test run. */
export function migrateTestDatabase(): void {
  if (migrated || !TEST_DATABASE_URL) return;
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdio: "pipe",
  });
  migrated = true;
}

export function createTestPrisma(): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }) });
}

export async function resetDatabase(db: PrismaClient): Promise<void> {
  // TRUNCATE needs an exclusive lock on every table. If another session still
  // holds one (e.g. a transaction left open by an earlier test file), fail in
  // 30 s naming the blocking sessions instead of hanging until the hook times out.
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '30s'`);
      await tx.$executeRawUnsafe(
    'TRUNCATE TABLE "inventory_count_lines", "inventory_counts", "equipment_units", "warehouses", "customer_credit_entries", "customer_receipts", "supplier_credit_entries", "supplier_payments", "order_cost_allocations", "expense_allocations", "budget_lines", "finance_settings", "expense_categories", "financial_attachments", "placement_handovers", "item_workflow_events", "item_workflow_stages", "item_shortages", "item_handovers", "item_dependencies", "stock_movements", "procurements", "material_requirements", "stock_balances", "order_revisions", "order_design_links", "design_assets", "order_item_placements", "deliveries", "production_ready", "production_stage_progress", ' +
      '"worker_work_logs", "worker_workdays", "workers", ' +
      '"outgoing_payments", "order_costs", "general_expenses", "suppliers", ' +
      '"order_group_sizes", "order_group_operations", "order_groups", "order_payments", "orders", "customers", ' +
      '"monthly_close_events", "monthly_closes", "recurring_expenses", "audit_logs", "sessions", "login_attempts", "department_members", "departments", "product_presets", "users" CASCADE',
      );
    }, { timeout: 40_000, maxWait: 10_000 });
  } catch (error) {
    const blockers = await db.$queryRawUnsafe<{ pid: number; state: string; xact_start: Date | null; query: string; application_name: string }[]>(
      `SELECT pid, state, xact_start, left(query, 200) AS query, application_name FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );
    throw new Error(`resetDatabase: TRUNCATE could not get its locks (${String(error)}). Other sessions on the test database: ${JSON.stringify(blockers)}`);
  }

  // The four departments the Phase 2 migration seeds, with the operational
  // kinds and the two departments the multi-department migration adds.
  await db.$executeRawUnsafe(
    `INSERT INTO "departments" ("id", "key", "kind", "name", "sort_order", "updated_at") VALUES
      (gen_random_uuid(), 'EMBROIDERY', 'EMBROIDERY', 'تطريز', 1, now()),
      (gen_random_uuid(), 'COVERS', NULL, 'كوفرات', 2, now()),
      (gen_random_uuid(), 'PRINTING', 'PRINTING', 'طباعة', 3, now()),
      (gen_random_uuid(), 'GARMENTS', 'MANUFACTURING', 'ملابس / منتج كامل', 4, now()),
      (gen_random_uuid(), 'PAPER_PRINTING', 'PAPER_PRINTING', 'طباعة الورق', 5, now()),
      (gen_random_uuid(), 'POINT_OF_SALE', 'POINT_OF_SALE', 'نقاط البيع', 6, now())`,
  );
  // The warehouse views the Phase 1 (operations) migration seeds.
  await db.$executeRawUnsafe(
    `INSERT INTO "warehouses" ("id", "key", "name", "department_id", "sort_order")
     SELECT gen_random_uuid(), w.key, w.name, (SELECT d.id FROM "departments" d WHERE d.kind = w.kind), w.sort
     FROM (VALUES ('EMBROIDERY', 'مخزن التطريز', 'EMBROIDERY', 1), ('DTF', 'مخزن DTF', 'PAPER_PRINTING', 2), ('PRINTING', 'مخزن الطباعة', 'PRINTING', 3),
                  ('RAW', 'مخزن الخامات', NULL, 4), ('FINISHED', 'مخزن الملابس والمنتجات الجاهزة', NULL, 5)) AS w(key, name, kind, sort)`,
  );
  // Workflow templates back to the migration defaults (tests edit them).
  await db.$executeRawUnsafe(`TRUNCATE TABLE "workflow_template_stages", "workflow_templates" CASCADE`);
  for (const [serviceType, t] of Object.entries(WORKFLOW_DEFAULTS)) {
    await db.workflowTemplate.create({
      data: {
        serviceType,
        name: t.name,
        stages: { create: t.stages.map((st, i) => ({ code: st.code, label: st.label, position: i + 1, isActive: st.active !== false, beforeProduction: Boolean(st.beforeProduction), onlyWithDependents: Boolean(st.onlyWithDependents) })) },
      },
    });
  }
  // TRUNCATE … CASCADE empties option_values (it references users): put back
  // exactly the options the multi-department migration seeds.
  await db.$executeRawUnsafe(`TRUNCATE TABLE "option_values" CASCADE`);
  const order: Record<string, number> = {};
  await db.optionValue.createMany({
    data: SEED_OPTIONS.map((o) => ({
      category: o.category,
      code: o.code,
      labelAr: o.labelAr,
      labelEn: o.labelEn,
      normalizedLabel: normalizeOptionLabel(o.labelAr),
      isSystem: true,
      sortOrder: (order[o.category] = (order[o.category] ?? 0) + 1),
    })),
  });
  // The «منتج جاهز» presets the Phase 3 migration seeds.
  await db.$executeRawUnsafe(
    `INSERT INTO "product_presets" ("id", "name", "sort_order", "updated_at") VALUES
      (gen_random_uuid(), 'تيشيرت', 1, now()), (gen_random_uuid(), 'هودي', 2, now()), (gen_random_uuid(), 'سويت شيرت', 3, now()),
      (gen_random_uuid(), 'بولو', 4, now()), (gen_random_uuid(), 'كاب', 5, now()), (gen_random_uuid(), 'شنطة', 6, now())`,
  );
  // The expense categories the Phase 3 (financial) migration seeds.
  await db.$executeRawUnsafe(
    `INSERT INTO "expense_categories" ("id", "name", "legacy_code", "kind") VALUES
      (gen_random_uuid(), 'إيجار', 'RENT', 'FIXED'), (gen_random_uuid(), 'كهرباء', 'ELECTRICITY', 'FIXED'), (gen_random_uuid(), 'مياه', 'WATER', 'FIXED'),
      (gen_random_uuid(), 'إنترنت', 'INTERNET', 'FIXED'), (gen_random_uuid(), 'صيانة', 'MAINTENANCE', 'OPERATING'), (gen_random_uuid(), 'نقل عام', 'TRANSPORT', 'OPERATING'),
      (gen_random_uuid(), 'نظافة', 'CLEANING', 'OPERATING'), (gen_random_uuid(), 'مستلزمات', 'SUPPLIES', 'OPERATING'), (gen_random_uuid(), 'مصاريف إدارية', 'ADMINISTRATIVE', 'OPERATING'),
      (gen_random_uuid(), 'مرتبات موظفين', 'SALARIES', 'FIXED'), (gen_random_uuid(), 'أخرى', 'OTHER', 'OPERATING'), (gen_random_uuid(), 'معدات وأصول', 'OTHER', 'CAPITAL')`,
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "counters" ("key", "value") VALUES ('order_number', 0)
     ON CONFLICT ("key") DO UPDATE SET "value" = 0`,
  );
}

/**
 * The grants the Phase 10 migration writes onto pre-existing STAFF accounts
 * (= what the old STAFF role could do). Older tests use it as "a typical
 * staff member"; new staff accounts start with none.
 */
export const LEGACY_STAFF_PERMISSIONS = [
  "orders:view", "orders:view-prices", "orders:create", "orders:edit",
  "production:view", "production:record", "deliveries:view", "deliveries:record",
  "customers:view", "customers:view-contact", "customers:manage",
  "payments:view", "payments:record",
  "costs:record", "expenses:record", "payables:pay",
  "suppliers:view", "suppliers:manage",
  "workers:view", "work:record",
];

/** Creates a user directly (tests only) and returns it as a service Actor. */
export async function createTestUser(
  db: PrismaClient,
  role: "OWNER_ADMIN" | "STAFF" | "PARTNER",
  email = `${role.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}@benuuprint.test`,
  permissions: string[] = role === "STAFF" ? LEGACY_STAFF_PERMISSIONS : [],
) {
  const user = await db.user.create({
    data: { name: role === "OWNER_ADMIN" ? "المدير" : role === "PARTNER" ? "شريك" : "موظف", email, passwordHash: "not-used", role, permissions },
    select: { id: true, role: true, name: true, permissions: true },
  });
  return user;
}

/** Makes an order visible to every authorized staff member (tests only). */
export async function shareWithAllStaff(db: PrismaClient, orderId: string) {
  await db.order.update({ where: { id: orderId }, data: { visibility: "ALL_AUTHORIZED_STAFF" } });
}

/**
 * Owner-created order shared with all authorized staff — the setup older
 * tests assumed before per-order visibility existed (orders default to PRIVATE).
 */
export async function createSharedOrder(...args: Parameters<typeof import("@/server/services/order-service").createOrder>) {
  const { createOrder } = await import("@/server/services/order-service");
  const [db, actor, payload] = args;
  return createOrder(db, actor, payload, { visibility: "ALL_AUTHORIZED_STAFF" });
}

/**
 * Completes every before-production workflow stage of an order's items through
 * the real service (Phase 2 gates production on them). Tests of other rules
 * use it to get past the preparatory stages.
 */
export async function completeGates(db: PrismaClient, actor: { id: string; role: "OWNER_ADMIN" | "STAFF" | "PARTNER"; permissions: readonly string[] }, orderId: string) {
  const { changeStage } = await import("@/server/services/workflow-service");
  const stages = await db.itemWorkflowStage.findMany({ where: { orderGroup: { orderId }, beforeProduction: true, status: { not: "COMPLETED" } }, orderBy: { position: "asc" } });
  for (const s of stages) await changeStage(db, actor, { stageId: s.id, action: "complete", expectedVersion: s.version });
}
