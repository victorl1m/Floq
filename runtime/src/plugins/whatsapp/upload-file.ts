// A file the user uploaded (raw streamed body, see PluginUploads) turned into what WAHA's send endpoints take, without base64 whenever WAHA can reach Floq.
import { readFile } from "node:fs/promises";
import type { Core } from "./core.js";
import { MEDIA_MAX_BYTES } from "./messages.js";

/**
 * What can be sent. WhatsApp itself: photos, videos and audio up to 100 MB, documents up to 2 GB (the apps cap media at 100 MB and documents at 2 GB;
 * WAHA passes the file on as it is). Floq's own cap is the same, so a bigger file is refused up front with a clear message.
 */
export const MEDIA_LIMIT_BYTES = 100 * 1024 * 1024;
export const DOCUMENT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
/** Only when WAHA cannot reach Floq (no internal/public address): the file goes as base64 in the request, so it must fit in memory. */
export const INLINE_FALLBACK_MAX_BYTES = 48 * 1024 * 1024;

/** How long a send may take: WAHA first pulls the file from Floq, then uploads it to WhatsApp. */
export const SEND_TIMEOUT_MS = 30 * 60 * 1000;

export const limitFor = (kind: string): number => (kind === "document" ? DOCUMENT_LIMIT_BYTES : MEDIA_LIMIT_BYTES);
export const limitLabel = (n: number): string => (n >= 1024 ** 3 ? `${n / 1024 ** 3} GB` : `${n / 1024 ** 2} MB`);
export const sizeLabel = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

export interface PreparedFile {
  mime: string;
  filename: string;
  size: number;
  /** The bytes, only when small enough to keep a copy for the chat (MEDIA_MAX_BYTES); undefined for a big upload. */
  bytes?: Buffer;
  /** The `file` object of a WAHA send: a signed url, or base64 data for a legacy body / the fallback. Call it once per attempt (the url is single-use). */
  fileField(extra?: { mimetype?: string }): Promise<Record<string, unknown>>;
  /** Deletes the temp file. Safe to call twice. */
  done(): Promise<void>;
}

/** An `uploadId` of this user, checked against the limit of `kind`. Null when the body has none (legacy base64 body). */
export async function prepareUpload(core: Core, userId: string, uploadId: unknown, kind: string, over: { mime?: string; filename?: string } = {}): Promise<PreparedFile | null> {
  if (uploadId === undefined || uploadId === null || uploadId === "") return null;
  const { ctx } = core;
  const up = typeof uploadId === "string" ? ctx.uploads.get(userId, uploadId) : null;
  if (!up) throw ctx.httpError(410, "upload_expired", "The file is no longer on Floq. Attach it again.");
  const limit = limitFor(kind);
  if (up.size > limit) {
    await ctx.uploads.remove(userId, up.id);
    throw ctx.httpError(413, "file_too_large", `${up.filename} is ${sizeLabel(up.size)}. WhatsApp allows up to ${limitLabel(limit)} for ${kind === "document" ? "documents" : "photos, videos and audio"}.`);
  }
  const mime = over.mime ?? up.mime, filename = over.filename ?? up.filename;
  let bytes: Buffer | undefined;
  if (up.size <= MEDIA_MAX_BYTES) bytes = await readFile(up.path).catch(() => undefined);
  let done = false;
  return {
    mime, filename, size: up.size, bytes,
    async fileField(extra) {
      const mimetype = extra?.mimetype ?? mime;
      const url = await ctx.uploads.url(userId, up.id);
      if (url) return { mimetype, filename, url };
      if (up.size > INLINE_FALLBACK_MAX_BYTES) throw ctx.httpError(409, "waha_cannot_reach_floq", `The WhatsApp server cannot reach Floq to fetch a file this big (${sizeLabel(up.size)}). Set Floq's public address, or send a file up to ${limitLabel(INLINE_FALLBACK_MAX_BYTES)}.`);
      return { mimetype, filename, data: (bytes ?? (await readFile(up.path))).toString("base64") };
    },
    async done() { if (done) return; done = true; await ctx.uploads.remove(userId, up.id).catch(() => undefined); },
  };
}
