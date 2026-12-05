import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WORKFLOW_DEFAULTS } from "@/lib/production/workflow-defaults";
import { hasTestDatabase, TEST_DATABASE_URL } from "../support/test-db";

/**
 * Migration integrity of 20261212090000_inventory_production_delivery (48, 49):
 * a database at the pre-Phase-2 schema with legacy orders (production, ready,
 * deliveries, costs, payments), a completed order and a Phase 1 multi-department
 * order with placements — then the new migration. Nothing existing may change;
 * no stock, movement, requirement or workflow instance may be invented.
 */
const NEW_MIGRATION = "20261212090000_inventory_production_delivery";
const DIR = path.resolve(__dirname, "../../prisma/migrations");
const all = readdirSync(DIR).filter((d) => /^\d{14}_/.test(d)).sort();
const before = all.slice(0, all.indexOf(NEW_MIGRATION));
const sql = (d: string) => readFileSync(path.join(DIR, d, "migration.sql"), "utf8");
const urlFor = (name: string) => {
  const u = new URL(TEST_DATABASE_URL!);
  u.pathname = `/${name}`;
  u.search = "";
  return u.toString();
};

describe.skipIf(!hasTestDatabase)("phase 2 migration integrity (PostgreSQL)", () => {
  const legacy = `bp_p2_legacy_${process.pid}`;
  const clean = `bp_p2_clean_${process.pid}`;
  let admin: Client;
  beforeAll(async () => {
    admin = new Client({ connectionString: urlFor("postgres") });
    await admin.connect();
    for (const n of [legacy, clean]) {
      await admin.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${n}"`);
    }
  });
  afterAll(async () => {
    for (const n of [legacy, clean]) await admin?.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`);
    await admin?.end();
  });
  const withDb = async <T,>(name: string, fn: (c: Client) => Promise<T>) => {
    const c = new Client({ connectionString: urlFor(name) });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };

  it("applies on pre-Phase-2 data without changing or inventing anything", async () => {
    await withDb(legacy, async (c) => {
      for (const d of before) await c.query(sql(d));
      const owner = randomUUID();
      const customer = randomUUID();
      const supplier = randomUUID();
      await c.query(`INSERT INTO users (id, name, email, password_hash, role, permissions, updated_at) VALUES ($1,'مالك','o@x.test','x','OWNER_ADMIN','{}',now())`, [owner]);
      await c.query(`INSERT INTO customers (id, name, created_by_id, updated_at) VALUES ($1,'عميل',$2,now())`, [customer, owner]);
      await c.query(`INSERT INTO suppliers (id, name, created_by_id, updated_at) VALUES ($1,'مورد',$2,now())`, [supplier, owner]);
      const dept = Object.fromEntries((await c.query<{ id: string; kind: string | null }>(`SELECT id, kind FROM departments`)).rows.map((r) => [r.kind ?? "x", r.id]));
      const placementOpt = (await c.query<{ id: string }>(`SELECT id FROM option_values WHERE category = 'PLACEMENT' LIMIT 1`)).rows[0]!.id;

      const mkOrder = async (n: number, status: string, total: string) => {
        const id = randomUUID();
        await c.query(`INSERT INTO orders (id, number, customer_id, title, product_type, material, quantity, total_price, received_date, delivery_date, status, pricing, created_by_id, updated_at, cost_status, completed_at) VALUES ($1,$2,$3,'قديم','تيشيرت','',10,$4,'2026-01-01','2026-02-01',$5,'PER_ITEM',$6,now(),'CLOSED',$7)`, [id, n, customer, total, status, owner, status === "COMPLETED" ? new Date("2026-01-11T10:00:00Z") : null]);
        await c.query(`INSERT INTO order_payments (id, order_id, amount, paid_at, method, idempotency_key, recorded_by_id) VALUES ($1,$2,'50.00','2026-01-02','CASH',$3,$4)`, [randomUUID(), id, randomUUID(), owner]);
        await c.query(`INSERT INTO order_costs (id, order_id, category, amount, cost_date, supplier_id, idempotency_key, recorded_by_id, posted_at) VALUES ($1,$2,'MATERIALS','20.00','2026-01-03',$3,$4,$5,now())`, [randomUUID(), id, supplier, randomUUID(), owner]);
        return id;
      };
      const mkGroup = async (orderId: string, pos: number, extra: { dep: string; service?: string; specs?: object; op?: string; workKind?: string }) => {
        const id = randomUUID();
        await c.query(`INSERT INTO order_groups (id, order_id, position, quantity, material, name, department_id, unit_price, service_type, specs, work_kind) VALUES ($1,$2,$3,10,'','بند',$4,'10.00',$5,$6,$7)`, [id, orderId, pos, extra.dep, extra.service ?? null, extra.specs ? JSON.stringify(extra.specs) : null, extra.workKind ?? null]);
        if (extra.op) await c.query(`INSERT INTO order_group_operations (group_id, operation) VALUES ($1,$2)`, [id, extra.op]);
        return id;
      };
      // Legacy order with production, ready and a partial delivery.
      const o1 = await mkOrder(1, "IN_PROGRESS", "100.00");
      const g1 = await mkGroup(o1, 1, { dep: dept.PRINTING!, op: "DTF", service: "DTF" });
      await c.query(`INSERT INTO production_stage_progress (id, order_id, order_group_id, operation, quantity, work_date, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,'DTF',10,'2026-01-05',$4,$5)`, [randomUUID(), o1, g1, randomUUID(), owner]);
      await c.query(`INSERT INTO production_ready (id, order_id, order_group_id, quantity, ready_date, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,10,'2026-01-06',$4,$5)`, [randomUUID(), o1, g1, randomUUID(), owner]);
      await c.query(`INSERT INTO deliveries (id, order_id, order_group_id, quantity, delivered_at, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,4,'2026-01-07',$4,$5)`, [randomUUID(), o1, g1, randomUUID(), owner]);
      // Completed order with two deliveries (+ one voided, later date): delivered_on = last VALID date.
      const o2 = await mkOrder(2, "COMPLETED", "100.00");
      const g2 = await mkGroup(o2, 1, { dep: dept.EMBROIDERY!, op: "EMBROIDERY" });
      await c.query(`INSERT INTO production_ready (id, order_id, order_group_id, quantity, ready_date, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,10,'2026-01-06',$4,$5)`, [randomUUID(), o2, g2, randomUUID(), owner]);
      for (const [q, day, voided] of [[6, "2026-01-08", false], [4, "2026-01-11", false], [1, "2026-01-20", true]] as const) {
        await c.query(`INSERT INTO deliveries (id, order_id, order_group_id, quantity, delivered_at, idempotency_key, recorded_by_id, voided_at, voided_by_id, void_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [randomUUID(), o2, g2, q, day, randomUUID(), owner, voided ? new Date() : null, voided ? owner : null, voided ? "غلط" : null]);
      }
      // Phase 1 multi-department item with a placement and specs.
      const o3 = await mkOrder(3, "NEW", "100.00");
      const g3 = await mkGroup(o3, 1, { dep: dept.EMBROIDERY!, op: "EMBROIDERY", service: "EMBROIDERY", specs: { v: 1, service: "EMBROIDERY", fields: {} } });
      await c.query(`INSERT INTO order_item_placements (id, order_group_id, option_id, label, position, updated_at) VALUES ($1,$2,$3,'صدر شمال',1,now())`, [randomUUID(), g3, placementOpt]);

      const snap = async () => ({
        orders: (await c.query(`SELECT id, number, status, total_price::text, cost_status, completed_at FROM orders ORDER BY number`)).rows,
        groups: (await c.query(`SELECT id, quantity, department_id, service_type, specs::text, unit_price::text FROM order_groups ORDER BY id`)).rows,
        stages: (await c.query(`SELECT id, quantity, operation, order_group_size_id, design_id FROM production_stage_progress ORDER BY id`)).rows,
        ready: (await c.query(`SELECT id, quantity FROM production_ready ORDER BY id`)).rows,
        deliveries: (await c.query(`SELECT id, quantity, delivered_at::text, voided_at FROM deliveries ORDER BY id`)).rows,
        payments: (await c.query(`SELECT id, amount::text FROM order_payments ORDER BY id`)).rows,
        costs: (await c.query(`SELECT id, amount::text, is_draft, supplier_id FROM order_costs ORDER BY id`)).rows,
        placements: (await c.query(`SELECT id, order_group_id, label FROM order_item_placements ORDER BY id`)).rows,
        presets: (await c.query(`SELECT id, name, is_active FROM product_presets ORDER BY id`)).rows,
      });
      const a = await snap();
      await c.query(sql(NEW_MIGRATION));
      // …and every later migration (placement handovers): still nothing existing changes.
      for (const d of all.slice(all.indexOf(NEW_MIGRATION) + 1)) await c.query(sql(d));
      expect((await c.query(`SELECT count(*)::int AS n FROM placement_handovers`)).rows[0].n).toBe(0);
      const b = await snap();
      expect(b).toEqual(a);

      // Nothing invented.
      for (const t of ["stock_balances", "stock_movements", "material_requirements", "procurements", "item_workflow_stages", "item_dependencies", "item_handovers", "item_shortages"]) {
        expect((await c.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n).toBe(0);
      }
      // Legacy stage rows keep no placement.
      expect((await c.query(`SELECT count(*)::int AS n FROM production_stage_progress WHERE placement_id IS NOT NULL`)).rows[0].n).toBe(0);
      // Presets: catalog defaults, no stock.
      expect((await c.query(`SELECT DISTINCT classification, availability, unit FROM product_presets`)).rows).toEqual([{ classification: "PRODUCT_FOR_SALE", availability: "MADE_TO_ORDER", unit: "PIECE" }]);
      // delivered_on only for the completed order, from its last VALID delivery.
      const dates = (await c.query<{ number: number; delivered_on: string | null }>(`SELECT number, delivered_on::text FROM orders ORDER BY number`)).rows;
      expect(dates).toEqual([{ number: 1, delivered_on: null }, { number: 2, delivered_on: "2026-01-11" }, { number: 3, delivered_on: null }]);
      // Templates seeded.
      expect((await c.query(`SELECT count(*)::int AS n FROM workflow_templates`)).rows[0].n).toBe(Object.keys(WORKFLOW_DEFAULTS).length);
      // Guards hold.
      const product = (await c.query<{ id: string }>(`SELECT id FROM product_presets LIMIT 1`)).rows[0]?.id;
      if (product) await expect(c.query(`INSERT INTO stock_balances (product_id, size_label, on_hand, reserved, updated_at) VALUES ($1,'',-1,0,now())`, [product])).rejects.toThrow(/check/i);
    });
  });

  it("applies on a clean database with every default workflow template and stage", async () => {
    await withDb(clean, async (c) => {
      for (const d of all) await c.query(sql(d));
      const rows = (await c.query<{ service_type: string; codes: string[] }>(`SELECT t.service_type, array_agg(s.code ORDER BY s.position) AS codes FROM workflow_templates t JOIN workflow_template_stages s ON s.template_id = t.id GROUP BY t.service_type`)).rows;
      expect(Object.fromEntries(rows.map((r) => [r.service_type, r.codes]))).toEqual(Object.fromEntries(Object.entries(WORKFLOW_DEFAULTS).map(([k, v]) => [k, v.stages.map((s) => s.code)])));
    });
  });
});
