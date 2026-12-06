import { apiOk, withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { MAX_UPLOAD_BYTES } from "@/server/storage/file-storage";
import { attachStagePhoto } from "@/server/services/workflow-service";

/** Stage photo: POST /api/production/stages/{id}/photos (multipart: file, departmentId?) */
export const POST = withApiHandler(async (request: Request, context: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser();
  const { id } = await context.params;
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
  const departmentId = form.get("departmentId");
  const scope = typeof departmentId === "string" && departmentId ? { departmentId } : undefined;
  const result = await attachStagePhoto(prisma, user, id, { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name }, scope);
  return apiOk(result, { status: 201, headers: { "Cache-Control": "no-store" } });
});
