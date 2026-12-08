import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { readStoredFile } from "@/server/storage/file-storage";

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** A user's profile picture — signed-in accounts only (names and pictures appear across the app). */
export async function GET(_request: Request, ctx: RouteContext<"/api/account/avatar/[userId]">) {
  try {
    await requireApiUser();
  } catch {
    return new Response("unauthenticated", { status: 401 });
  }
  const { userId } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return new Response("not found", { status: 404 });
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { avatarKey: true } });
  if (!u?.avatarKey) return new Response("not found", { status: 404 });
  const bytes = await readStoredFile(u.avatarKey);
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": MIME[u.avatarKey.split(".").pop()!] ?? "application/octet-stream", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" } });
}
