import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { isRemoteWorkerMode } from "./runtimeMode";
import type { QrMediaType } from "./types";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEDIA_KEY_REGEX = /^[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i;

export const ALLOWED_QR_MEDIA_MIME: Record<string, { type: QrMediaType; ext: string }> = {
  "image/jpeg": { type: "image", ext: "jpg" },
  "image/png": { type: "image", ext: "png" },
  "image/webp": { type: "image", ext: "webp" },
  "video/mp4": { type: "video", ext: "mp4" },
  "video/3gpp": { type: "video", ext: "3gp" },
  "application/pdf": { type: "document", ext: "pdf" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    type: "document",
    ext: "docx",
  },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
    type: "document",
    ext: "xlsx",
  },
  "text/plain": { type: "document", ext: "txt" },
};

export const MAX_QR_MEDIA_BYTES = 16 * 1024 * 1024; // 16 MB WhatsApp safe limit

export function getDataRootDir(): string {
  const configured = (process.env.WA_DATA_DIR || ".data").trim();
  const resolved = path.isAbsolute(configured)
    ? configured
    : path.resolve(process.cwd(), configured);
  // Guard against read-only serverless directories (e.g. Vercel /var/task).
  if (resolved.startsWith("/var/task")) {
    return "/tmp/highreach-wa-data";
  }
  return resolved;
}

export function getSessionsRootDir(): string {
  return path.join(getDataRootDir(), "wa-sessions");
}

export function getMediaRootDir(): string {
  return path.join(getDataRootDir(), "qr-media");
}

/**
 * Returns the strictly isolated session directory for a single WhatsApp account UUID.
 * Rejects any non-UUID identifier to guarantee zero path traversal or cross-account leakage.
 */
export function getAccountSessionDir(accountId: string): string {
  if (!UUID_REGEX.test(accountId)) {
    throw new Error("Invalid WhatsApp account identifier.");
  }
  const root = getSessionsRootDir();
  const dir = path.resolve(root, accountId);
  if (!dir.startsWith(path.resolve(root) + path.sep)) {
    throw new Error("Invalid session directory path.");
  }
  return dir;
}

export async function ensureAccountSessionDir(accountId: string): Promise<string> {
  const dir = getAccountSessionDir(accountId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function hasSavedSession(accountId: string): Promise<boolean> {
  try {
    const dir = getAccountSessionDir(accountId);
    const credsPath = path.join(dir, "creds.json");
    const stat = await fs.stat(credsPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export async function deleteAccountSessionDir(accountId: string): Promise<void> {
  const dir = getAccountSessionDir(accountId);
  await fs.rm(dir, { recursive: true, force: true });
}

export interface SavedMediaAsset {
  storageKey: string;
  mediaType: QrMediaType;
  filename: string;
  mimeType: string;
  size: number;
}

export async function saveQrMediaFile(
  buffer: Buffer,
  originalName: string,
  mimeType: string
): Promise<SavedMediaAsset> {
  const info = ALLOWED_QR_MEDIA_MIME[mimeType];
  if (!info) {
    throw new Error(
      `Unsupported file type (${mimeType}). Supported: JPG, PNG, WebP, MP4, 3GP, PDF, DOCX, XLSX, TXT.`
    );
  }
  if (!buffer.length) {
    throw new Error("Uploaded file is empty.");
  }
  if (buffer.length > MAX_QR_MEDIA_BYTES) {
    throw new Error("File exceeds the 16 MB maximum size limit.");
  }

  const storageKey = `${crypto.randomUUID()}.${info.ext}`;
  const cleanName = path
    .basename(originalName || `attachment.${info.ext}`)
    .replace(/[^\w.\-() ]+/g, "_")
    .slice(0, 140);
  const finalName = cleanName || `attachment.${info.ext}`;

  // Store in Supabase `qr_media_assets` when configured (required on Vercel's read-only FS
  // and shared seamlessly with the Vercel Daemon worker).
  const db = supabaseAdmin();
  if (db) {
    const { error } = await (db.from("qr_media_assets") as any).insert({
      storage_key: storageKey,
      media_type: info.type,
      filename: finalName,
      mime_type: mimeType,
      data_base64: buffer.toString("base64"),
      size_bytes: buffer.length,
    });
    if (!error) {
      return {
        storageKey,
        mediaType: info.type,
        filename: finalName,
        mimeType,
        size: buffer.length,
      };
    }
    if (isRemoteWorkerMode()) {
      throw new Error(
        `Failed to store media in Supabase (run supabase/qr_vercel_daemon_upgrade.sql): ${error.message}`
      );
    }
  }

  const root = getMediaRootDir();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });

  const target = path.resolve(root, storageKey);
  await fs.writeFile(target, buffer, { mode: 0o600 });

  return {
    storageKey,
    mediaType: info.type,
    filename: finalName,
    mimeType,
    size: buffer.length,
  };
}

export function resolveQrMediaPath(storageKey: string): string {
  if (!SAFE_MEDIA_KEY_REGEX.test(storageKey)) {
    throw new Error("Invalid media storage key.");
  }
  const root = getMediaRootDir();
  const full = path.resolve(root, storageKey);
  if (!full.startsWith(path.resolve(root) + path.sep)) {
    throw new Error("Invalid media path.");
  }
  return full;
}

export async function readQrMediaBuffer(storageKey: string): Promise<Buffer> {
  if (!SAFE_MEDIA_KEY_REGEX.test(storageKey)) {
    throw new Error("Invalid media storage key.");
  }
  const db = supabaseAdmin();
  if (db) {
    const { data } = await (db.from("qr_media_assets") as any)
      .select("data_base64")
      .eq("storage_key", storageKey)
      .maybeSingle();
    if (data?.data_base64) {
      return Buffer.from(data.data_base64, "base64");
    }
  }
  const full = resolveQrMediaPath(storageKey);
  return fs.readFile(full);
}

export async function deleteQrMediaFile(storageKey: string): Promise<void> {
  if (!SAFE_MEDIA_KEY_REGEX.test(storageKey)) return;
  const db = supabaseAdmin();
  if (db) {
    try {
      await (db.from("qr_media_assets") as any).delete().eq("storage_key", storageKey);
    } catch {
      // Ignore missing table
    }
  }
  try {
    const full = resolveQrMediaPath(storageKey);
    await fs.rm(full, { force: true });
  } catch {
    // Ignore missing files
  }
}

export function guessMimeFromStorageKey(storageKey: string): string {
  const ext = storageKey.split(".").pop()?.toLowerCase() || "";
  for (const [mime, info] of Object.entries(ALLOWED_QR_MEDIA_MIME)) {
    if (info.ext === ext) return mime;
  }
  return "application/octet-stream";
}
