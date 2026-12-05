import { apiOk, withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { listDesigns, uploadDesign } from "@/server/services/design-service";
import { MAX_UPLOAD_BYTES } from "@/server/storage/file-storage";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/** Design archive search: GET /api/designs?q=&customerId=&kind=&page= */
export const GET = withApiHandler(async (request: Request) => {
  const user = await requireApiUser();
  const p = new URL(request.url).searchParams;
  const result = await listDesigns(prisma, user, {
    q: p.get("q") ?? undefined,
    customerId: p.get("customerId") ?? undefined,
    kind: p.get("kind") ?? undefined,
    page: Number(p.get("page") ?? "1") || 1,
  });
  return apiOk(result, NO_STORE);
});

/** Upload: POST /api/designs (multipart: file, title?, kind?, customerId?, notes?) */
export const POST = withApiHandler(async (request: Request) => {
  const user = await requireApiUser();
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_UPLOAD_BYTES + 64 * 1024) throw new AppError("VALIDATION_ERROR", "الملف أكبر من 8 ميجا", { fieldErrors: { file: ["الملف أكبر من 8 ميجا"] } });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new AppError("VALIDATION_ERROR", "صيغة البيانات المرسلة غير صحيحة");
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw new AppError("VALIDATION_ERROR", "اختار ملف", { fieldErrors: { file: ["اختار ملف"] } });
  if (file.size > MAX_UPLOAD_BYTES) throw new AppError("VALIDATION_ERROR", "الملف أكبر من 8 ميجا", { fieldErrors: { file: ["الملف أكبر من 8 ميجا"] } });
  const text = (key: string) => {
    const v = form.get(key);
    return typeof v === "string" ? v : undefined;
  };
  const result = await uploadDesign(prisma, user, { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name }, {
    title: text("title"),
    kind: text("kind") || undefined,
    customerId: text("customerId"),
    notes: text("notes"),
  });
  return apiOk(result, { status: result.created ? 201 : 200, ...NO_STORE });
});
