import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_OPTIONS } from "@/lib/options/categories";
import { hasTestDatabase, TEST_DATABASE_URL } from "../support/test-db";

/**
 * Migration integrity of 20261205090000_multi_department_orders (20):
 *  1. an EXISTING-DATA database: every older migration, then a sanitized
 *     production-like fixture (legacy orders of every kind, payments, costs,
 *     memberships, an owner-added department named «طباعة الورق»), then the
 *     new migration — nothing existing may change;
 *  2. a CLEAN database: every migration from scratch.
 * Scratch databases on the test server only; never production.
 */
const NEW_MIGRATION = "20261205090000_multi_department_orders";
const MIGRATIONS_DIR = path.resolve(__dirname, "../../prisma/migrations");

function migrationsUpTo(exclusive: boolean) {
  const all = readdirSync(MIGRATIONS_DIR).filter((d) => /^\d{14}_/.test(d)).sort();
  const i = all.indexOf(NEW_MIGRATION);
  return exclusive ? all.slice(0, i) : all.slice(0, i + 1);
}
const sql = (dir: string) => readFileSync(path.join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8");

function urlFor(dbName: string) {
  const u = new URL(TEST_DATABASE_URL!);
  u.pathname = `/${dbName}`;
  u.search = "";
  return u.toString();
}

describe.skipIf(!hasTestDatabase)("multi-department migration integrity (PostgreSQL)", () => {
  const legacyDb = `bp_migcheck_legacy_${process.pid}`;
  const cleanDb = `bp_migcheck_clean_${process.pid}`;
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: urlFor("postgres") });
    await admin.connect();
    for (const name of [legacyDb, cleanDb]) {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${name}"`);
    }
  });
  afterAll(async () => {
    for (const name of [legacyDb, cleanDb]) await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  });

  async function withDb<T>(name: string, fn: (c: Client) => Promise<T>): Promise<T> {
    const c = new Client({ connectionString: urlFor(name) });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  it("applies on an existing-data database without changing any existing record", async () => {
    await withDb(legacyDb, async (c) => {
      for (const dir of migrationsUpTo(true)) await c.query(sql(dir));

      // ── Sanitized, production-like fixture (fake names, no real data) ──
      const owner = randomUUID();
      const staff = randomUUID();
      const customer = randomUUID();
      const supplier = randomUUID();
      await c.query(`INSERT INTO users (id, name, email, password_hash, role, permissions, updated_at) VALUES ($1,'مالك','o@x.test','x','OWNER_ADMIN','{}',now()), ($2,'موظف','s@x.test','x','STAFF','{orders:view}',now())`, [owner, staff]);
      await c.query(`INSERT INTO customers (id, name, created_by_id, updated_at) VALUES ($1,'عميل تجريبي',$2,now())`, [customer, owner]);
      await c.query(`INSERT INTO suppliers (id, name, created_by_id, updated_at) VALUES ($1,'مورد تجريبي',$2,now())`, [supplier, owner]);
      // The owner already created a department with the new department's exact name.
      const ownerPaper = randomUUID();
      await c.query(`INSERT INTO departments (id, name, sort_order, created_by_id, updated_at) VALUES ($1,'طباعة الورق',9,$2,now())`, [ownerPaper, owner]);
      const deps = Object.fromEntries((await c.query<{ id: string; key: string | null }>(`SELECT id, key FROM departments`)).rows.map((r) => [r.key ?? "OWNER", r.id]));
      await c.query(`INSERT INTO department_members (department_id, user_id, can_view_work, can_view_money, granted_by_id, updated_at) VALUES ($1,$2,true,true,$3,now())`, [deps.PRINTING, staff, owner]);

      type G = { work_kind?: string; variant?: string; ops: string[]; dep: string; basis?: string; legacyRoll?: boolean };
      const orders: { total: string; pricing: string; groups: G[] }[] = [
        { total: "40000.00", pricing: "ORDER_TOTAL", groups: [{ ops: ["DTF", "EMBROIDERY"], dep: deps.GARMENTS! }, { ops: ["EMBROIDERY"], dep: deps.EMBROIDERY! }] },
        { total: "1234.56", pricing: "PER_ITEM", groups: [{ work_kind: "DTF_PAPER", variant: "WHITE_80", ops: [], dep: deps.PRINTING!, basis: "LINEAR_METER", legacyRoll: true }, { work_kind: "PRINT_FOR_OTHERS", variant: "SILK_SCREEN", ops: ["SCREEN_PRINT"], dep: deps.PRINTING! }] },
        { total: "999.99", pricing: "PER_ITEM", groups: [{ work_kind: "PRINT_FOR_OTHERS", variant: "OTHER", ops: ["OTHER_PRINT"], dep: deps.PRINTING! }, { work_kind: "HEAT_PRESS_FOR_OTHERS", ops: [], dep: deps.PRINTING! }, { ops: [], dep: deps.COVERS! }] },
        { total: "500.00", pricing: "PER_ITEM", groups: [{ work_kind: "EMBROIDERY_FOR_OTHERS", variant: "POLYESTER", ops: ["EMBROIDERY"], dep: deps.EMBROIDERY! }, { work_kind: "RAW_MATERIALS", ops: [], dep: deps.PRINTING! }, { ops: ["MANUFACTURING"], dep: deps.GARMENTS! }] },
      ];
      const expectedService: Record<string, string | null> = {};
      let n = 0;
      for (const o of orders) {
        const orderId = randomUUID();
        n += 1;
        await c.query(
          `INSERT INTO orders (id, number, customer_id, title, product_type, material, quantity, total_price, received_date, delivery_date, pricing, created_by_id, updated_at, cost_status)
           VALUES ($1,$2,$3,'أوردر قديم','تيشيرت','قطن',100,$4,'2026-01-01','2026-02-01',$5,$6,now(),'CLOSED')`,
          [orderId, n, customer, o.total, o.pricing, owner],
        );
        await c.query(`INSERT INTO order_payments (id, order_id, amount, paid_at, method, idempotency_key, recorded_by_id) VALUES ($1,$2,'100.00','2026-01-02','CASH',$3,$4)`, [randomUUID(), orderId, randomUUID(), owner]);
        await c.query(`INSERT INTO order_costs (id, order_id, category, amount, cost_date, supplier_id, idempotency_key, recorded_by_id, posted_at) VALUES ($1,$2,'MATERIALS','50.00','2026-01-03',$3,$4,$5,now())`, [randomUUID(), orderId, supplier, randomUUID(), owner]);
        for (const [i, g] of o.groups.entries()) {
          const gid = randomUUID();
          await c.query(
            `INSERT INTO order_groups (id, order_id, position, quantity, material, name, department_id, work_kind, variant, pricing_basis, file_width_mm, file_length_mm, copies_per_row, roll_width_mm, billable_length_mm, unit_price)
             VALUES ($1,$2,$3,10,'قطن','بند',$4,$5,$6,$7,$8,$9,$10,$11,$12,'10.00')`,
            [gid, orderId, i + 1, g.dep, g.work_kind ?? null, g.variant ?? null, g.basis ?? "UNIT", g.legacyRoll ? 300 : null, g.legacyRoll ? 500 : null, g.legacyRoll ? 2 : null, g.legacyRoll ? 600 : null, g.legacyRoll ? 2500 : null],
          );
          for (const op of g.ops) await c.query(`INSERT INTO order_group_operations (group_id, operation) VALUES ($1,$2)`, [gid, op]);
          expectedService[gid] =
            g.work_kind === "DTF_PAPER" ? "DTF_PAPER"
            : g.work_kind === "RAW_MATERIALS" ? "RAW_MATERIAL"
            : g.work_kind === "EMBROIDERY_FOR_OTHERS" ? "EMBROIDERY"
            : g.work_kind === "HEAT_PRESS_FOR_OTHERS" ? "HEAT_PRESS"
            : g.work_kind === "PRINT_FOR_OTHERS" ? (g.variant === "SILK_SCREEN" ? "SILKSCREEN" : null)
            : g.ops.length === 1 ? ({ EMBROIDERY: "EMBROIDERY", MANUFACTURING: "GARMENT" } as Record<string, string>)[g.ops[0]!] ?? null
            : null;
        }
      }

      // ── Snapshot of everything that already exists ──
      const snapshot = async () => ({
        orders: (await c.query(`SELECT id, number, total_price::text, pricing, status, cost_status, received_date::text, delivery_date::text, quantity FROM orders ORDER BY number`)).rows,
        groups: (await c.query(`SELECT id, order_id, position, quantity, department_id, work_kind, variant, pricing_basis, unit_price::text, billable_length_mm, file_width_mm, roll_width_mm FROM order_groups ORDER BY order_id, position`)).rows,
        ops: (await c.query(`SELECT group_id, operation FROM order_group_operations ORDER BY 1, 2`)).rows,
        payments: (await c.query(`SELECT id, amount::text, voided_at FROM order_payments ORDER BY id`)).rows,
        costs: (await c.query(`SELECT id, amount::text, is_draft, supplier_id FROM order_costs ORDER BY id`)).rows,
        members: (await c.query(`SELECT department_id, user_id, can_view_work, can_view_money FROM department_members`)).rows,
        departments: (await c.query(`SELECT id, key, name, is_active FROM departments ORDER BY id`)).rows,
        users: (await c.query(`SELECT id, role, permissions FROM users ORDER BY id`)).rows,
      });
      const before = await snapshot();

      await c.query(sql(NEW_MIGRATION));

      const after = await snapshot();
      expect(after.orders).toEqual(before.orders);
      expect(after.groups).toEqual(before.groups);
      expect(after.ops).toEqual(before.ops);
      expect(after.payments).toEqual(before.payments);
      expect(after.costs).toEqual(before.costs);
      expect(after.members).toEqual(before.members);
      expect(after.users).toEqual(before.users);
      // Existing departments unchanged (names, activity); one was ADDED (نقاط البيع).
      expect(after.departments.filter((d) => before.departments.some((b) => b.id === d.id))).toEqual(before.departments);
      expect(after.departments).toHaveLength(before.departments.length + 1);

      const kinds = Object.fromEntries((await c.query<{ id: string; kind: string | null; key: string | null }>(`SELECT id, kind, key FROM departments`)).rows.map((r) => [r.id, r.kind]));
      expect(kinds[deps.EMBROIDERY!]).toBe("EMBROIDERY");
      expect(kinds[deps.PRINTING!]).toBe("PRINTING");
      expect(kinds[deps.GARMENTS!]).toBe("MANUFACTURING");
      expect(kinds[deps.COVERS!]).toBeNull();
      // The owner's own «طباعة الورق» became the paper department (no duplicate).
      expect(kinds[ownerPaper]).toBe("PAPER_PRINTING");
      expect((await c.query(`SELECT count(*)::int AS n FROM departments WHERE kind = 'POINT_OF_SALE'`)).rows[0].n).toBe(1);

      const services = Object.fromEntries((await c.query<{ id: string; service_type: string | null; specs: unknown }>(`SELECT id, service_type, specs FROM order_groups`)).rows.map((r) => [r.id, r.service_type]));
      expect(services).toEqual(expectedService);
      expect((await c.query(`SELECT count(*)::int AS n FROM order_groups WHERE specs IS NOT NULL`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM orders WHERE code IS NOT NULL OR invoice_version <> 0`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT work_types FROM department_members`)).rows[0].work_types).toEqual([]);
      expect((await c.query(`SELECT count(*)::int AS n FROM option_values WHERE is_system`)).rows[0].n).toBe(SEED_OPTIONS.length);

      // The new guards hold.
      await expect(c.query(`INSERT INTO option_values (id, category, code, label_ar, normalized_label, updated_at) VALUES (gen_random_uuid(), 'THREAD_COLOR', 'X1', 'أبيض', 'ابيض', now())`)).rejects.toThrow(/unique/i);
      await expect(c.query(`UPDATE departments SET kind = 'PRINTING' WHERE id = $1`, [deps.COVERS])).rejects.toThrow(/unique/i);
      await expect(c.query(`UPDATE orders SET code = 'lower' WHERE number = 1`)).rejects.toThrow(/check/i);
    });
  });

  it("applies on a clean database: six departments with the five operational kinds and the seeded options", async () => {
    await withDb(cleanDb, async (c) => {
      for (const dir of migrationsUpTo(false)) await c.query(sql(dir));
      const deps = (await c.query<{ key: string; kind: string | null; name: string }>(`SELECT key, kind, name FROM departments ORDER BY sort_order`)).rows;
      expect(deps.map((d) => [d.key, d.kind])).toEqual([
        ["EMBROIDERY", "EMBROIDERY"],
        ["COVERS", null],
        ["PRINTING", "PRINTING"],
        ["GARMENTS", "MANUFACTURING"],
        ["PAPER_PRINTING", "PAPER_PRINTING"],
        ["POINT_OF_SALE", "POINT_OF_SALE"],
      ]);
      expect(deps.find((d) => d.key === "PAPER_PRINTING")?.name).toBe("طباعة الورق");
      const seeded = (await c.query<{ category: string; code: string }>(`SELECT category, code FROM option_values ORDER BY category, sort_order`)).rows;
      expect(seeded).toHaveLength(SEED_OPTIONS.length);
      expect(new Set(seeded.map((r) => `${r.category}|${r.code}`))).toEqual(new Set(SEED_OPTIONS.map((o) => `${o.category}|${o.code}`)));
    });
  });
});
