import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { writeFile, mkdir } from "fs/promises";
import { join, extname, basename } from "path";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { audit, auditCtx } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { contentMatchesType, extensionFor } from "@/lib/files/account-files";
import { cleanUploadedImage, ImageRejected } from "@/lib/media/clean-image";

const UPLOADS_DIR = join(process.cwd(), "uploads");

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/3gpp",
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "audio/amr",
  "audio/ogg",
  "audio/opus",
  "application/pdf",
  "application/vnd.ms-powerpoint",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
]);

const MIME_CATEGORY: Record<string, string> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/3gpp": "video",
  "audio/aac": "audio",
  "audio/mp4": "audio",
  "audio/mpeg": "audio",
  "audio/amr": "audio",
  "audio/ogg": "audio",
  "audio/opus": "audio",
  "application/pdf": "pdf",
  "application/vnd.ms-powerpoint": "document",
  "application/msword": "document",
  "application/vnd.ms-excel": "document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "document",
  "text/plain": "document",
};

const MAX_SIZE = 16 * 1024 * 1024; // 16 MB

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRole("agent");
    const uploadLimit = checkRateLimit(`upload:${ctx.userId}`, RATE_LIMITS.upload)
    if (!uploadLimit.success) return rateLimitResponse(uploadLimit)

    const formData = await req.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    if (!ALLOWED_MIME_TYPES.has(file.type)) {
      return NextResponse.json({ error: "File type not allowed" }, { status: 400 });
    }

    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: "File exceeds 16 MB limit" }, { status: 400 });
    }

    let bytes = Buffer.from(await file.arrayBuffer());
    // The type a browser declares is the uploader's word; the first bytes
    // are the file's. A program renamed photo.jpg stops here.
    if (!contentMatchesType(file.type, bytes)) {
      return NextResponse.json({ error: "This file is not what its type says. Choose the original file." }, { status: 400 });
    }

    // A picture is stored as pixels only: no GPS/camera/owner metadata, nothing
    // hidden after its end. Never larger than what was sent.
    if (file.type.startsWith("image/")) {
      try {
        bytes = await cleanUploadedImage(bytes, file.type);
      } catch (err) {
        if (err instanceof ImageRejected) return NextResponse.json({ error: err.message }, { status: 400 });
        throw err;
      }
    }

    const ext = extname(file.name) || "";
    const safeName = basename(file.name, ext).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "file";
    // Named by its checked type, never by the extension the uploader typed,
    // and behind a random prefix — a timestamp could be guessed.
    const storedName = `${randomUUID()}-${safeName}${extensionFor(file.type)}`;
    const accountDir = join(UPLOADS_DIR, `account-${ctx.accountId}`);

    await mkdir(accountDir, { recursive: true });
    await writeFile(join(accountDir, storedName), bytes);

    const publicUrl = `/api/files/account-${ctx.accountId}/${storedName}`;
    const category = MIME_CATEGORY[file.type] ?? "other";

    // Save to FileUpload table so it appears in File Manager
    const record = await prisma.fileUpload.create({
      data: {
        account_id: ctx.accountId,
        original_name: file.name,
        stored_name: storedName,
        file_path: join(accountDir, storedName),
        url: publicUrl,
        mime_type: file.type,
        size: bytes.length,
        file_category: category,
        scan_status: "ok",
      },
    });

    await audit(auditCtx(req, ctx), {
      action: "file.uploaded",
      target: { type: "file", id: record.id, label: file.name },
      meta: { mime_type: file.type, size: bytes.length },
    });
    return NextResponse.json({ url: publicUrl, filename: storedName, id: record.id });
  } catch (err) {
    return toErrorResponse(err);
  }
}
