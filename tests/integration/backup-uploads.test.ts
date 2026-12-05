import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDatabase, TEST_DATABASE_URL } from "../support/test-db";

/**
 * (50) Backup & attachment persistence, executed for real: deploy/backup.sh
 * writes the database dump AND the design-archive files; deploy/restore-drill.sh
 * restores the dump into a scratch database and proves every design file the
 * database references is in the uploads archive (and fails when one is missing).
 *
 * Runs the PostgreSQL tools inside the local Docker container through the
 * scripts' PG_CMD_PREFIX test hook. Skipped (and reported) without Docker.
 */
const CONTAINER = "benuuprint-postgres";
const ROOT = path.resolve(__dirname, "../..");
function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["inspect", CONTAINER], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const canRun = hasTestDatabase && dockerAvailable();
if (hasTestDatabase && !canRun) console.warn(`\n⚠ Docker container ${CONTAINER} not available — backup/restore test SKIPPED.\n`);

const urlFor = (name: string) => {
  const u = new URL(TEST_DATABASE_URL!);
  u.pathname = `/${name}`;
  return u.toString();
};

describe.skipIf(!canRun)("backup & restore with design files (real scripts)", () => {
  const dbName = `bp_backup_${process.pid}`;
  let work: string;
  let uploads: string;
  let backups: string;
  let admin: Client;
  const key = (sha: string) => `${sha.slice(0, 2)}/${sha}.png`;
  const sha = "ab".padEnd(64, "c");
  /** Phase 3: a payment proof in the same private storage. */
  const proofSha = "cd".padEnd(64, "e");

  beforeAll(async () => {
    admin = new Client({ connectionString: urlFor("postgres") });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
    execFileSync("npx", ["prisma", "migrate", "deploy"], { cwd: ROOT, env: { ...process.env, DATABASE_URL: urlFor(dbName) }, stdio: "pipe" });
    const c = new Client({ connectionString: urlFor(dbName) });
    await c.connect();
    const owner = randomUUID();
    await c.query(`INSERT INTO users (id, name, email, password_hash, role, permissions, updated_at) VALUES ($1,'مالك','o@x.test','x','OWNER_ADMIN','{}',now())`, [owner]);
    await c.query(`INSERT INTO design_assets (id, title, kind, storage_key, sha256, mime_type, size_bytes, original_name, uploaded_by_id) VALUES ($1,'لوجو','DESIGN',$2,$3,'image/png',12,'logo.png',$4)`, [randomUUID(), key(sha), sha, owner]);
    await c.query(`INSERT INTO financial_attachments (id, kind, storage_key, sha256, mime_type, size_bytes, original_name, uploaded_by_id) VALUES ($1,'PAYMENT_PROOF',$2,$3,'image/png',12,'proof.png',$4)`, [randomUUID(), key(proofSha), proofSha, owner]);
    await c.end();
    work = mkdtempSync(path.join(tmpdir(), "bp-backup-"));
    uploads = path.join(work, "uploads");
    backups = path.join(work, "backups");
    mkdirSync(path.join(uploads, sha.slice(0, 2)), { recursive: true });
    writeFileSync(path.join(uploads, key(sha)), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]));
    mkdirSync(path.join(uploads, proofSha.slice(0, 2)), { recursive: true });
    writeFileSync(path.join(uploads, key(proofSha)), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 5, 6, 7, 8]));
  });
  afterAll(async () => {
    await admin?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin?.end();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const pgPrefix = `docker exec -i -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE ${CONTAINER}`;
  const adminEnv = () => {
    const u = new URL(TEST_DATABASE_URL!);
    return { PGHOST: "localhost", PGPORT: "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: "postgres" };
  };

  it("backs up the database and the design files, and the restore drill finds every referenced file", () => {
    const backup = spawnSync("bash", [path.join(ROOT, "deploy/backup.sh")], {
      env: { ...process.env, DATABASE_URL: urlFor(dbName), UPLOAD_DIR: uploads, BACKUP_DIR: backups, BACKUP_ALLOW_UNENCRYPTED: "true", PG_CMD_PREFIX: pgPrefix, BACKUP_HEALTHCHECK_URL: "", BACKUP_RCLONE_REMOTE: "" },
      encoding: "utf8",
    });
    expect(backup.status, backup.stderr + backup.stdout).toBe(0);
    expect(backup.stdout).toMatch(/uploads\.tar\.gz \(2 files\)/);
    const files = readdirSync(backups);
    const dump = files.find((f) => /\.dump$/.test(f))!;
    const tar = files.find((f) => /\.uploads\.tar\.gz$/.test(f))!;
    expect(files).toEqual(expect.arrayContaining([`${dump}.sha256`, `${tar}.sha256`]));

    const drill = spawnSync("bash", [path.join(ROOT, "deploy/restore-drill.sh"), path.join(backups, dump), path.join(backups, tar)], { env: { ...process.env, ...adminEnv(), PG_CMD_PREFIX: pgPrefix }, encoding: "utf8" });
    expect(drill.status, drill.stderr + drill.stdout).toBe(0);
    expect(drill.stdout).toMatch(/design files ok \(1 referenced, all present\)/);
    expect(drill.stdout).toMatch(/financial attachments ok \(1 referenced, all present\)/);
    expect(drill.stdout).toMatch(/RESTORE DRILL PASSED/);
  });

  it("the restore drill FAILS when a referenced financial attachment is missing", () => {
    const partial = path.join(work, "partial");
    mkdirSync(path.join(partial, sha.slice(0, 2)), { recursive: true });
    writeFileSync(path.join(partial, key(sha)), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]));
    const tarFile = path.join(work, "no-proof.uploads.tar.gz");
    execFileSync("tar", ["-C", partial, "-czf", tarFile, "."]);
    const dump = readdirSync(backups).find((f) => /\.dump$/.test(f))!;
    const drill = spawnSync("bash", [path.join(ROOT, "deploy/restore-drill.sh"), path.join(backups, dump), tarFile], { env: { ...process.env, ...adminEnv(), PG_CMD_PREFIX: pgPrefix }, encoding: "utf8" });
    expect(drill.status).not.toBe(0);
    expect(drill.stderr).toMatch(/missing financial attachment/);
  });

  it("the restore drill FAILS when a referenced design file is missing from the uploads archive", () => {
    const empty = path.join(work, "empty");
    mkdirSync(empty, { recursive: true });
    const badTar = path.join(work, "missing.uploads.tar.gz");
    execFileSync("tar", ["-C", empty, "-czf", badTar, "."]);
    const dump = readdirSync(backups).find((f) => /\.dump$/.test(f))!;
    const drill = spawnSync("bash", [path.join(ROOT, "deploy/restore-drill.sh"), path.join(backups, dump), badTar], { env: { ...process.env, ...adminEnv(), PG_CMD_PREFIX: pgPrefix }, encoding: "utf8" });
    expect(drill.status).not.toBe(0);
    expect(drill.stderr).toMatch(/missing design file/);
  });
});
