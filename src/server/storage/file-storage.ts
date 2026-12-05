import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Private file storage for the design archive. Files live OUTSIDE `public/`
 * (never served directly): every read goes through an authorized route.
 *
 * - Directory: UPLOAD_DIR (production: a persistent, backed-up path such as
 *   /var/lib/benuuprint/uploads — see docs/multi-department-orders.md);
 *   default ./storage/uploads for development.
 * - Content-addressed and immutable: the key is the file's SHA-256, written
 *   once (temp file + rename) and never overwritten or deleted by the app, so
 *   an archived design never breaks an old order.
 */

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export type SniffedType = { mime: string; ext: string };

/** Allowed file types, identified by their magic bytes (the browser's type and name are not trusted). */
export function sniffFileType(bytes: Uint8Array): SniffedType | null {
  const b = (i: number) => bytes[i] ?? -1;
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (b(0) === 0x89 && ascii(1, 4) === "PNG") return { mime: "image/png", ext: "png" };
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { mime: "image/webp", ext: "webp" };
  if (ascii(0, 4) === "GIF8") return { mime: "image/gif", ext: "gif" };
  if (ascii(0, 5) === "%PDF-") return { mime: "application/pdf", ext: "pdf" };
  return null;
}

// The upload directory is chosen at runtime (UPLOAD_DIR, outside the project in
// production): the ignore comments keep the build from tracing the whole project
// (and the private uploads) into the server output for these calls.
export function uploadDir(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.env.UPLOAD_DIR || path.join(process.cwd(), "storage", "uploads"));
}

const KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}\.(png|jpg|webp|gif|pdf)$/;

function resolveKey(key: string): string {
  if (!KEY_RE.test(key)) throw new Error("invalid storage key");
  return path.join(/*turbopackIgnore: true*/ uploadDir(), key);
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Stores the bytes (idempotent: the same content is written once). Returns the storage key. */
export async function storeFile(bytes: Uint8Array, type: SniffedType): Promise<{ key: string; sha256: string }> {
  const hash = sha256(bytes);
  const key = `${hash.slice(0, 2)}/${hash}.${type.ext}`;
  const target = resolveKey(key);
  try {
    await stat(target);
    return { key, sha256: hash };
  } catch {
    // not stored yet
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, bytes, { mode: 0o640, flag: "wx" });
  await rename(temp, target);
  return { key, sha256: hash };
}

export async function readStoredFile(key: string): Promise<Buffer> {
  return readFile(/*turbopackIgnore: true*/ resolveKey(key));
}
