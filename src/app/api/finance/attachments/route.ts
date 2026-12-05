import { apiOk, withApiHandler } from "@/lib/api/handler";
import { requireApiUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors";
import { uploadFinancialAttachment } from "@/server/services/financial-attachment-service";
import { MAX_UPLOAD_BYTES } from "@/server/storage/file-storage";

/** Upload a payment proof / supplier document / expense receipt: POST multipart (file, kind). Returns its id to link. */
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
  const kind = form.get("kind");
  const result = await uploadFinancialAttachment(prisma, user, { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name }, typeof kind === "string" ? kind : undefined);
  return apiOk(result, { status: 201, headers: { "Cache-Control": "no-store" } });
});
