import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDatabase, TEST_DATABASE_URL } from "../support/test-db";

/**
 * Migration integrity of 20261226090000_financial_accounting (§24: 55, 56).
 * A database at the Phase 2 schema holding payments, costs (booked, draft),
 * expenses, supplier payments, a confirmed month, inventory receipts and
 * consumption (costed, reversed, and one with an unknown cost) — then the
 * Phase 3 migration. Existing money rows must not change; inventory costs are
 * posted exactly once per movement; unknown costs are NOT guessed; re-running
 * the reconciliation posts nothing.
 */
const NEW_MIGRATION = "20261226090000_financial_accounting";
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

describe.skipIf(!hasTestDatabase)("phase 3 migration integrity (PostgreSQL)", () => {
  const legacy = `bp_p3_legacy_${process.pid}`;
  const clean = `bp_p3_clean_${process.pid}`;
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

  it("applies on existing financial data: nothing changes, inventory costs are posted once, unknown costs are flagged, re-run is idempotent", async () => {
    await withDb(legacy, async (c) => {
      for (const d of before) await c.query(sql(d));
      const owner = randomUUID(), customer = randomUUID(), supplier = randomUUID(), product = randomUUID();
      await c.query(`INSERT INTO users (id, name, email, password_hash, role, permissions, updated_at) VALUES ($1,'مالك','o@x.test','x','OWNER_ADMIN','{}',now())`, [owner]);
      await c.query(`INSERT INTO customers (id, name, created_by_id, updated_at) VALUES ($1,'عميل',$2,now())`, [customer, owner]);
      await c.query(`INSERT INTO suppliers (id, name, created_by_id, updated_at) VALUES ($1,'مورد',$2,now())`, [supplier, owner]);
      await c.query(`INSERT INTO product_presets (id, name, classification, unit, availability, updated_at) VALUES ($1,'خيط','RAW_MATERIAL','PIECE','STOCK',now())`, [product]);
      const dept = (await c.query<{ id: string }>(`SELECT id FROM departments WHERE kind = 'EMBROIDERY'`)).rows[0]!.id;
      const mkOrder = async (n: number, costStatus: string) => {
        const id = randomUUID();
        await c.query(`INSERT INTO orders (id, number, customer_id, title, product_type, material, quantity, total_price, received_date, delivery_date, status, pricing, created_by_id, updated_at, cost_status) VALUES ($1,$2,$3,'قديم','x','',10,'1000.00','2026-10-01','2026-11-01','IN_PROGRESS','PER_ITEM',$4,now(),$5)`, [id, n, customer, owner, costStatus]);
        const g = randomUUID();
        await c.query(`INSERT INTO order_groups (id, order_id, position, quantity, material, name, department_id, unit_price, service_type) VALUES ($1,$2,1,10,'','بند',$3,'100.00','EMBROIDERY')`, [g, id, dept]);
        return { id, g };
      };
      const open = await mkOrder(1, "IN_PROGRESS");
      const closed = await mkOrder(2, "CLOSED");
      // Money that must stay exactly as it is.
      await c.query(`INSERT INTO order_payments (id, order_id, amount, paid_at, method, is_advance, idempotency_key, recorded_by_id) VALUES ($1,$2,'300.00','2026-10-01','CASH',true,$3,$4)`, [randomUUID(), open.id, randomUUID(), owner]);
      const booked = randomUUID();
      await c.query(`INSERT INTO order_costs (id, order_id, category, amount, cost_date, supplier_id, idempotency_key, recorded_by_id, posted_at) VALUES ($1,$2,'OUTSOURCED_LABOR','200.00','2026-10-03',$3,$4,$5,now())`, [booked, open.id, supplier, randomUUID(), owner]);
      // A Phase-1 paper draft cost on the item: stays a draft (never an actual cost by itself).
      await c.query(`INSERT INTO order_costs (id, order_id, order_group_id, category, amount, cost_date, is_draft, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,'MATERIALS','45.00','2026-10-03',true,$4,$5)`, [randomUUID(), open.id, open.g, randomUUID(), owner]);
      await c.query(`INSERT INTO outgoing_payments (id, order_cost_id, amount, paid_at, method, idempotency_key, recorded_by_id) VALUES ($1,$2,'50.00','2026-10-04','CASH',$3,$4)`, [randomUUID(), booked, randomUUID(), owner]);
      await c.query(`INSERT INTO general_expenses (id, category, amount, expense_date, is_fixed, idempotency_key, recorded_by_id) VALUES ($1,'RENT','3000.00','2026-10-01',true,$2,$3)`, [randomUUID(), randomUUID(), owner]);
      await c.query(`INSERT INTO monthly_closes (id, month, status, basis, snapshot, version, updated_at) VALUES ($1,'2026-10','CONFIRMED','DELIVERY','{}',1,now())`, [randomUUID()]);
      // Inventory: a purchase receipt, two costed consumptions (one reversed), one with an unknown cost.
      const proc = randomUUID();
      await c.query(`INSERT INTO procurements (id, product_id, supplier_id, ordered_qty, unit_cost, idempotency_key, created_by_id) VALUES ($1,$2,$3,'100','5.0000',$4,$5)`, [proc, product, supplier, randomUUID(), owner]);
      const move = async (o: { type: string; qty: string; cost?: string | null; orderId?: string; g?: string; reversalOf?: string; proc?: string }) => {
        const id = randomUUID();
        await c.query(
          `INSERT INTO stock_movements (id, product_id, type, quantity, unit, movement_date, unit_cost, total_cost, order_id, order_group_id, procurement_id, supplier_id, reversal_of_id, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,$4,'PIECE','2026-10-05',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [id, product, o.type, o.qty, o.cost === null ? null : "5.0000", o.cost ?? null, o.orderId ?? null, o.g ?? null, o.proc ?? null, o.proc ? supplier : null, o.reversalOf ?? null, randomUUID(), owner],
        );
        return id;
      };
      await move({ type: "PURCHASE_RECEIPT", qty: "100", cost: "500.00", proc });
      const used = await move({ type: "CONSUMPTION", qty: "-10", cost: "50.00", orderId: open.id, g: open.g });
      const wrong = await move({ type: "CONSUMPTION", qty: "-4", cost: "20.00", orderId: open.id, g: open.g });
      const reversal = await move({ type: "REVERSAL", qty: "4", cost: "20.00", orderId: open.id, g: open.g, reversalOf: wrong });
      const unknown = await move({ type: "CONSUMPTION", qty: "-1", cost: null, orderId: open.id, g: open.g });
      const closedUse = await move({ type: "CONSUMPTION", qty: "-2", cost: "10.00", orderId: closed.id, g: closed.g });

      const snap = async () => ({
        payments: (await c.query(`SELECT id, amount::text, method, paid_at::text, account_id FROM order_payments ORDER BY id`)).rows,
        costs: (await c.query(`SELECT id, amount::text, is_draft, supplier_id FROM order_costs ORDER BY id`)).rows,
        out: (await c.query(`SELECT id, amount::text, order_cost_id FROM outgoing_payments ORDER BY id`)).rows,
        expenses: (await c.query(`SELECT id, category, amount::text, is_fixed FROM general_expenses ORDER BY id`)).rows,
        closes: (await c.query(`SELECT month, status, version FROM monthly_closes`)).rows,
        moves: (await c.query(`SELECT id, quantity::text, total_cost::text FROM stock_movements ORDER BY id`)).rows,
      });
      const a = await snap();
      await c.query(sql(NEW_MIGRATION));
      for (const d of all.slice(all.indexOf(NEW_MIGRATION) + 1)) await c.query(sql(d));
      const b = await snap();
      // Every existing money row unchanged; the only new order_costs rows are the posted inventory costs.
      expect(b.payments).toEqual(a.payments);
      expect(b.out).toEqual(a.out);
      expect(b.expenses).toEqual(a.expenses);
      expect(b.closes).toEqual(a.closes);
      expect(b.moves).toEqual(a.moves);
      expect(b.costs.filter((x) => a.costs.some((y) => y.id === x.id))).toEqual(a.costs);
      const posted = async () => (await c.query<{ source_id: string; amount: string; supplier_id: string | null; is_draft: boolean; department_id: string }>(`SELECT source_id, amount::text, supplier_id, is_draft, department_id FROM order_costs WHERE source_type = 'INVENTORY_MOVEMENT' ORDER BY amount`)).rows;
      expect(await posted()).toEqual(
        [
          { source_id: reversal, amount: "-20.00" },
          { source_id: closedUse, amount: "10.00" },
          { source_id: wrong, amount: "20.00" },
          { source_id: used, amount: "50.00" },
        ].map((r) => ({ ...r, supplier_id: null, is_draft: false, department_id: dept })),
      );
      expect((await c.query(`SELECT count(*)::int AS n FROM order_costs WHERE source_id = $1`, [unknown])).rows[0].n).toBe(0); // flagged, not guessed
      // A closed review that didn't include these costs needs another look; the open one is untouched.
      expect((await c.query(`SELECT number, cost_status FROM orders ORDER BY number`)).rows).toEqual([{ number: 1, cost_status: "IN_PROGRESS" }, { number: 2, cost_status: "NEEDS_REVIEW" }]);
      // Legacy expense linked to its seeded category; no supplier credit / receipts invented.
      expect((await c.query(`SELECT c.name FROM general_expenses e JOIN expense_categories c ON c.id = e.category_option_id`)).rows).toEqual([{ name: "إيجار" }]);
      for (const t of ["customer_receipts", "customer_credit_entries", "supplier_payments", "supplier_credit_entries", "expense_allocations", "order_cost_allocations", "budget_lines", "financial_attachments"]) {
        expect((await c.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n).toBe(0);
      }
      // Idempotent reconciliation: running the backfill statement again posts nothing.
      const backfill = /INSERT INTO "order_costs"[\s\S]*?ON CONFLICT \("source_type", "source_id"\) DO NOTHING;/.exec(sql(NEW_MIGRATION))![0];
      await c.query(backfill);
      expect((await posted()).length).toBe(4);
      // The new rules hold: manual costs stay positive; a payment out still pays exactly one thing.
      await expect(c.query(`INSERT INTO order_costs (id, order_id, category, amount, cost_date, idempotency_key, recorded_by_id, posted_at) VALUES ($1,$2,'OTHER','-5.00','2026-10-06',$3,$4,now())`, [randomUUID(), open.id, randomUUID(), owner])).rejects.toThrow(/check/i);
      await expect(c.query(`INSERT INTO outgoing_payments (id, order_cost_id, procurement_id, amount, paid_at, method, idempotency_key, recorded_by_id) VALUES ($1,$2,$3,'1.00','2026-10-06','CASH',$4,$5)`, [randomUUID(), booked, proc, randomUUID(), owner])).rejects.toThrow(/check/i);
    });
  });

  it("applies on a clean database with the seeded expense categories and no financial rows", async () => {
    await withDb(clean, async (c) => {
      for (const d of all) await c.query(sql(d));
      expect((await c.query(`SELECT count(*)::int AS n FROM expense_categories`)).rows[0].n).toBe(12);
      expect((await c.query(`SELECT count(*)::int AS n FROM order_costs`)).rows[0].n).toBe(0);
    });
  });
});
