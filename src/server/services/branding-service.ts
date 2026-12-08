import { cache } from "react";
import type { PrismaClient } from "@/generated/prisma/client";
import { isOwner } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { prisma } from "@/lib/db/prisma";
import { MAX_UPLOAD_BYTES, readStoredFile, sniffFileType, storeFile } from "@/server/storage/file-storage";
import type { Actor } from "./actor";
import { AUDIT_ACTIONS, recordAudit } from "./audit-service";

/**
 * Company branding («هوية النظام»), owner only. Stored in system_settings
 * (database) and the permanent upload directory, so it survives restarts and
 * deploys and needs no rebuild. Every change bumps `version`, which is part of
 * every asset URL (`?v=`) — browsers and installed PWAs fetch the new image
 * instead of a cached one. Finalized documents keep the identity printed on them.
 */

export type Branding = {
  systemName: string;
  companyName: string;
  logoKey: string | null;
  iconKey: string | null;
  faviconKey: string | null;
  version: number;
};

export const DEFAULT_BRANDING: Branding = { systemName: "Benuuprint ERP", companyName: "Benuuprint", logoKey: null, iconKey: null, faviconKey: null, version: 0 };
const KEY = "branding";
export const BRANDING_ASSETS = ["logo", "icon", "favicon"] as const;
export type BrandingAsset = (typeof BRANDING_ASSETS)[number];

export async function loadBranding(db: DbClient): Promise<Branding> {
  try {
    const row = await db.systemSetting.findUnique({ where: { key: KEY } });
    return row ? { ...DEFAULT_BRANDING, ...(row.value as Partial<Branding>) } : DEFAULT_BRANDING;
  } catch {
    // Settings table unreachable (e.g. during a migration): the default identity, never a broken page.
    return DEFAULT_BRANDING;
  }
}

/** Per-request cached branding for layouts and metadata. */
export const getBranding = cache(() => loadBranding(prisma));

/** URL of a branding image (null = use the built-in default). */
export function brandingAssetUrl(b: Branding, asset: BrandingAsset): string | null {
  const key = asset === "logo" ? b.logoKey : asset === "icon" ? b.iconKey : b.faviconKey;
  return key ? `/api/branding/${asset}?v=${b.version}` : null;
}

function bad(field: string, message: string): never {
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

/** Owner only: names and (optionally) new images. PNG / JPEG / WebP, ≤ 2 MB each. */
export async function updateBranding(
  db: PrismaClient,
  actor: Actor,
  input: { systemName?: unknown; companyName?: unknown; files?: Partial<Record<BrandingAsset, Uint8Array>>; reset?: BrandingAsset[] },
) {
  if (!isOwner(actor)) throw new AppError("FORBIDDEN");
  const before = await loadBranding(db);
  const next: Branding = { ...before, version: before.version + 1 };
  const text = (v: unknown, field: string) => {
    if (v === undefined) return undefined;
    const s = typeof v === "string" ? v.trim() : "";
    if (s.length < 2 || s.length > 60) bad(field, "الاسم لازم يكون من 2 لـ 60 حرف");
    return s;
  };
  next.systemName = text(input.systemName, "systemName") ?? before.systemName;
  next.companyName = text(input.companyName, "companyName") ?? before.companyName;
  for (const asset of BRANDING_ASSETS) {
    const bytes = input.files?.[asset];
    if (!bytes || bytes.byteLength === 0) continue;
    if (bytes.byteLength > Math.min(MAX_UPLOAD_BYTES, 2 * 1024 * 1024)) bad(asset, "الصورة لازم تكون أقل من 2 ميجا");
    const type = sniffFileType(bytes);
    if (!type || !["image/png", "image/jpeg", "image/webp"].includes(type.mime)) bad(asset, "اختار صورة PNG أو JPG أو WebP");
    const { key } = await storeFile(bytes, type);
    if (asset === "logo") next.logoKey = key;
    else if (asset === "icon") next.iconKey = key;
    else next.faviconKey = key;
  }
  for (const asset of input.reset ?? []) {
    if (asset === "logo") next.logoKey = null;
    else if (asset === "icon") next.iconKey = null;
    else if (asset === "favicon") next.faviconKey = null;
  }
  await db.$transaction(async (tx) => {
    await tx.systemSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: next }, update: { value: next } });
    await recordAudit(tx, { userId: actor.id, action: AUDIT_ACTIONS.BRANDING_UPDATED, entityType: "SystemSetting", entityId: KEY, metadata: { before, after: next } });
  });
  return next;
}

/** Storage keys branding uses (a data reset must keep these files). */
export async function brandingKeys(db: DbClient): Promise<string[]> {
  const b = await loadBranding(db);
  return [b.logoKey, b.iconKey, b.faviconKey].filter((k): k is string => k !== null);
}

/** Name and logo for NEW PDF documents (WebP logos fall back to the default — the PDF engine reads PNG / JPEG only). */
export async function documentBrand(): Promise<{ name: string; logo: Buffer | null }> {
  const b = await loadBranding(prisma);
  let logo: Buffer | null = null;
  if (b.logoKey && !b.logoKey.endsWith(".webp")) {
    try {
      logo = await readStoredFile(b.logoKey);
    } catch {
      logo = null;
    }
  }
  return { name: b.companyName, logo };
}
