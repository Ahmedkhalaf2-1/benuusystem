import { prisma } from "@/lib/db/prisma";
import { BRANDING_ASSETS, loadBranding, type BrandingAsset } from "@/server/services/branding-service";
import { readStoredFile } from "@/server/storage/file-storage";

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/**
 * Company logo / icon / favicon (public: the login screen and the browser need
 * them before sign-in; they hold no private data). Versioned URLs (?v=) make
 * caching safe: a new upload is a new URL.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/branding/[asset]">) {
  const { asset } = await ctx.params;
  if (!(BRANDING_ASSETS as readonly string[]).includes(asset)) return new Response("not found", { status: 404 });
  const b = await loadBranding(prisma);
  const key = (asset as BrandingAsset) === "logo" ? b.logoKey : asset === "icon" ? b.iconKey : b.faviconKey;
  if (!key) return new Response("not found", { status: 404 });
  try {
    const bytes = await readStoredFile(key);
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": MIME[key.split(".").pop()!] ?? "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
  } catch {
    return new Response("not found", { status: 404 });
  }
}
