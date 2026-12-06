import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { previousMonthRange, todayDateString } from "@/lib/dates";
import { createFirstOwnerAdmin } from "@/server/services/admin-bootstrap-service";
import type { Actor } from "@/server/services/actor";
import { recordOrderCost } from "@/server/services/cost-service";
import { collectCustomerPayment } from "@/server/services/customer-account-service";
import { consumeMaterial, createProduct, receivePurchase } from "@/server/services/inventory-service";
import { createOrder } from "@/server/services/order-service";
import { recordDelivery, recordReady, recordStageProgress } from "@/server/services/production-service";
import { paySupplier, supplierTotals } from "@/server/services/supplier-account-service";
import { createAccount } from "@/server/services/treasury-service";
import { completeGates, hasTestDatabase, TEST_DATABASE_URL } from "../support/test-db";

/**
 * Phase 4 §20 — the real deploy/backup.sh and deploy/restore-drill.sh, run on an
 * ISOLATED database filled through the application services (orders, payments,
 * costs, supplier balances, inventory, production, design + financial
 * attachments, accounting close history). The restored copy must equal the
 * source table by table (content fingerprints, not just counts).
 */
const CONTAINER = "benuuprint-postgres";
const ROOT = path.resolve(__dirname, "../..");
const TODAY = todayDateString();
function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["inspect", CONTAINER], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const canRun = hasTestDatabase && dockerAvailable();
const urlFor = (name: string) => {
  const u = new URL(TEST_DATABASE_URL!);
  u.pathname = `/${name}`;
  return u.toString();
};
const TABLES = [
  "orders", "order_groups", "order_payments", "order_costs", "outgoing_payments", "customers", "suppliers", "supplier_payments", "customer_receipts",
  "stock_movements", "stock_balances", "material_requirements", "procurements", "production_stage_progress", "production_ready", "deliveries",
  "design_assets", "financial_attachments", "monthly_closes", "monthly_close_events", "financial_accounts", "audit_logs", "users",
];

describe.skipIf(!canRun)("Phase 4 — backup & restore of a full ERP dataset (real scripts, isolated database)", () => {
  const dbName = `bp_p4_backup_${process.pid}`;
  let admin: Client;
  let db: PrismaClient;
  let work: string;
  const sha = "ef".padEnd(64, "1");
  const proofSha = "a1".padEnd(64, "2");
  const key = (s: string) => `${s.slice(0, 2)}/${s}.png`;

  beforeAll(async () => {
    admin = new Client({ connectionString: urlFor("postgres") });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
    execFileSync("npx", ["prisma", "migrate", "deploy"], { cwd: ROOT, env: { ...process.env, DATABASE_URL: urlFor(dbName) }, stdio: "pipe" });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: urlFor(dbName) }) });

    // ── Data through the real services ──
    await createFirstOwnerAdmin(db, { name: "المالك", email: "owner@benuuprint.test", password: "owner-pass-123" });
    const owner: Actor = await db.user.findFirstOrThrow({ where: { role: "OWNER_ADMIN" }, select: { id: true, role: true, permissions: true } });
    const opt = async (c: string, code: string) => (await db.optionValue.findFirstOrThrow({ where: { category: c, code } })).id;
    const cash = (await createAccount(db, owner, { name: "الخزنة", type: "CASH", openingBalance: "50000", countDate: "2026-01-01", basis: "START_OF_DAY", confirmed: true })).id;
    const supplier = (await db.supplier.create({ data: { name: "مورد القماش", createdById: owner.id } })).id;
    const { orderId } = await createOrder(db, owner, {
      idempotencyKey: randomUUID(), customer: { mode: "new", name: "GHE", phone: "" }, title: "يونيفورم", productType: "x", pricing: "items", unit: "PIECE", receivedDate: TODAY, deliveryDate: "2099-12-31",
      groups: [{ serviceType: "DTF", quantity: "100", unitPrice: "50", spec: { pass: await opt("DTF_PASS", "PASS_6_80") }, placements: [{ optionId: await opt("PLACEMENT", "UPPER_BACK") }] }] as never,
    });
    const g = await db.orderGroup.findFirstOrThrow({ where: { orderId }, include: { placements: true } });
    const film = (await createProduct(db, owner, { name: "فيلم DTF", classification: "RAW_MATERIAL", unit: "METER", availability: "STOCK" })).productId;
    await receivePurchase(db, owner, { idempotencyKey: randomUUID(), productId: film, supplierId: supplier, unitCost: "90", quantity: "50" });
    await consumeMaterial(db, owner, { idempotencyKey: randomUUID(), orderGroupId: g.id, productId: film, quantity: "20" });
    await recordOrderCost(db, owner, { orderId, idempotencyKey: randomUUID(), costDate: TODAY, supplier: { mode: "none" }, payStatus: "FULL", method: "CASH", accountId: cash, category: "TRANSPORT", description: "نقل", amount: "300" } as never);
    const customerId = (await db.order.findUniqueOrThrow({ where: { id: orderId } })).customerId;
    await collectCustomerPayment(db, owner, { idempotencyKey: randomUUID(), customerId, amount: "2000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ orderId, amount: "2000" }] });
    const proc = await db.procurement.findFirstOrThrow({ where: { productId: film } });
    await paySupplier(db, owner, { idempotencyKey: randomUUID(), supplierId: supplier, amount: "1000", paidAt: TODAY, method: "CASH", accountId: cash, allocations: [{ target: { kind: "purchase", id: proc.id }, amount: "1000" }] });
    await completeGates(db, owner, orderId);
    await recordStageProgress(db, owner, { orderId, orderGroupId: g.id, placementId: g.placements[0]!.id, operation: "DTF", quantity: "60", workDate: TODAY, idempotencyKey: randomUUID() });
    await recordReady(db, owner, { orderId, orderGroupId: g.id, quantity: "60", readyDate: TODAY, idempotencyKey: randomUUID(), confirmAllOperations: true });
    await recordDelivery(db, owner, { orderId, orderGroupId: g.id, quantity: "30", deliveredAt: TODAY, idempotencyKey: randomUUID() });
    // Accounting close history (previous month) and its event.
    const prev = previousMonthRange(TODAY).from.slice(0, 7);
    const close = await db.monthlyClose.create({ data: { month: prev, status: "CLOSED", basis: "DELIVERY", snapshot: { revenue: "0.00" }, lockedAt: new Date(), lockedById: owner.id, confirmedById: owner.id } });
    await db.monthlyCloseEvent.create({ data: { closeId: close.id, action: "CLOSED", byId: owner.id, snapshot: {} } });
    // Design file and a payment proof (private content-addressed storage).
    await db.designAsset.create({ data: { title: "لوجو", kind: "DESIGN", storageKey: key(sha), sha256: sha, mimeType: "image/png", sizeBytes: 12, originalName: "logo.png", uploadedById: owner.id } });
    await db.financialAttachment.create({ data: { kind: "PAYMENT_PROOF", storageKey: key(proofSha), sha256: proofSha, mimeType: "image/png", sizeBytes: 12, originalName: "proof.png", uploadedById: owner.id } });

    work = mkdtempSync(path.join(tmpdir(), "bp-p4-backup-"));
    for (const s of [sha, proofSha]) {
      mkdirSync(path.join(work, "uploads", s.slice(0, 2)), { recursive: true });
      writeFileSync(path.join(work, "uploads", key(s)), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]));
    }
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    const scratch = await admin?.query(`SELECT datname FROM pg_database WHERE datname LIKE 'benuuprint_restore_%'`);
    for (const r of scratch?.rows ?? []) await admin.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`);
    await admin?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin?.end();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const pgPrefix = `docker exec -i -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE ${CONTAINER}`;
  const adminEnv = () => {
    const u = new URL(TEST_DATABASE_URL!);
    return { PGHOST: "localhost", PGPORT: "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: "postgres" };
  };
  const fingerprint = async (url: string) => {
    const c = new Client({ connectionString: url });
    await c.connect();
    const out: Record<string, string> = {};
    for (const t of TABLES) out[t] = (await c.query(`SELECT count(*)::text || ':' || md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "${t}" t`)).rows[0].h;
    await c.end();
    return out;
  };

  it("restores orders, payments, costs, balances, inventory, production, attachments and close history exactly", async () => {
    const backups = path.join(work, "backups");
    const backup = spawnSync("bash", [path.join(ROOT, "deploy/backup.sh")], {
      env: { ...process.env, DATABASE_URL: urlFor(dbName), UPLOAD_DIR: path.join(work, "uploads"), BACKUP_DIR: backups, BACKUP_ALLOW_UNENCRYPTED: "true", PG_CMD_PREFIX: pgPrefix, BACKUP_HEALTHCHECK_URL: "", BACKUP_RCLONE_REMOTE: "" },
      encoding: "utf8",
    });
    expect(backup.status, backup.stderr + backup.stdout).toBe(0);
    const files = readdirSync(backups);
    const dump = files.find((f) => /\.dump$/.test(f))!;
    const tar = files.find((f) => /\.uploads\.tar\.gz$/.test(f))!;

    const drill = spawnSync("bash", [path.join(ROOT, "deploy/restore-drill.sh"), path.join(backups, dump), path.join(backups, tar)], {
      env: { ...process.env, ...adminEnv(), PG_CMD_PREFIX: pgPrefix, KEEP_RESTORED: "true", COMPARE_DATABASE_URL: urlFor(dbName).replace("localhost", "localhost") },
      encoding: "utf8",
    });
    expect(drill.status, drill.stderr + drill.stdout).toBe(0);
    expect(drill.stdout).toMatch(/design files ok \(1 referenced, all present\)/);
    expect(drill.stdout).toMatch(/financial attachments ok \(1 referenced, all present\)/);
    expect(drill.stdout).toMatch(/accounting check: booked costs [\d.]+ \/ stock movements 30\.000 \/ invoices 5000\.00 \/ closed months 1/);
    expect(drill.stdout).toMatch(/RESTORE DRILL PASSED/);

    const scratch = /restoring into (benuuprint_restore_\d+)/.exec(drill.stdout)?.[1];
    expect(scratch).toBeTruthy();
    // Table-by-table content fingerprints: restored = source.
    expect(await fingerprint(urlFor(scratch!))).toEqual(await fingerprint(urlFor(dbName)));
    // Derived balances recomputed on the restored copy equal the source.
    const restored = new PrismaClient({ adapter: new PrismaPg({ connectionString: urlFor(scratch!) }) });
    try {
      const [a, b] = await Promise.all([supplierTotals(db), supplierTotals(restored)]);
      expect([...b.values()]).toEqual([...a.values()]);
      expect([...a.values()][0]).toMatchObject({ obligations: 450_000n, paid: 100_000n, balance: 350_000n });
    } finally {
      await restored.$disconnect();
    }
  }, 240_000);
});
