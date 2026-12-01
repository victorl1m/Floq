import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HttpError } from "./errors.js";

/** Largest file the host accepts for any plugin (WhatsApp documents: 2 GiB). A plugin applies its own, lower cap per kind. */
export const PLUGIN_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** A finished upload nobody claimed is deleted after this long. */
export const PLUGIN_UPLOAD_TTL_MS = 30 * 60 * 1000;
/** Per user: uploads in flight at once, files kept at once, and bytes (declared) kept or in flight. */
export const PLUGIN_UPLOAD_MAX_ACTIVE = 4;
export const PLUGIN_UPLOAD_MAX_FILES = 24;
export const PLUGIN_UPLOAD_MAX_TOTAL_BYTES = 6 * 1024 * 1024 * 1024;

export interface UploadMeta { id: string; pluginId: string; userId: string; filename: string; mime: string; size: number }
interface Entry extends UploadMeta { path: string; at: number; done: boolean; reserved: number }

export const cleanFilename = (raw: unknown, fallback = "file"): string => {
  let s = typeof raw === "string" ? raw : "";
  try { s = decodeURIComponent(s); } catch { /* keep the raw text */ }
  return s.replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 150) || fallback;
};
export const cleanMime = (raw: unknown): string => {
  const m = typeof raw === "string" ? raw.trim() : "";
  return /^[\w.+-]+\/[\w.+-]+(;[\w\s=.+"-]+)*$/.test(m) ? m.slice(0, 100) : "application/octet-stream";
};

/**
 * Temp files for plugin uploads (a streamed binary body, never JSON or base64). The body goes straight from the socket to a 0600 file under a
 * per-process directory, counted and capped on the way, so nothing is ever held whole in memory. Entries live in memory only: the directory is
 * emptied at start, an upload that fails or is cancelled is deleted at once, a claimed one by its plugin after use, and the rest by a timer.
 */
export class PluginUploads {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ready: Promise<void> | null = null;

  constructor(readonly dir: string = process.env.FLOQ_UPLOAD_DIR?.trim() || join(tmpdir(), "floq-plugin-uploads"), private readonly opts: { ttlMs?: number; maxBytes?: number; totalBytes?: number; now?: () => number } = {}) {}

  private now() { return (this.opts.now ?? Date.now)(); }
  private get cap() { return this.opts.maxBytes ?? PLUGIN_UPLOAD_MAX_BYTES; }

  /** Empties the directory (files of a previous process) and starts the sweep timer. */
  start(): Promise<void> {
    if (!this.timer) { this.timer = setInterval(() => void this.sweep(), 60_000); this.timer.unref?.(); }
    return (this.ready ??= (async () => {
      await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
    })());
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private usage(userId: string) {
    let active = 0, files = 0, bytes = 0;
    for (const e of this.entries.values()) if (e.userId === userId) { files++; bytes += e.done ? e.size : e.reserved; if (!e.done) active++; }
    return { active, files, bytes };
  }

  /** Streams the request body into a new upload. Throws HttpError (413 over the cap, 429 over the per-user quota, 400 empty). */
  async receive(i: { userId: string; pluginId: string; req: IncomingMessage; filename?: unknown; mime?: unknown; maxBytes?: number }): Promise<UploadMeta> {
    await this.start();
    const cap = Math.min(i.maxBytes ?? this.cap, this.cap);
    const declared = Number(i.req.headers["content-length"]);
    const known = Number.isFinite(declared) && declared >= 0;
    const gb = (n: number) => (n >= 1024 ** 3 ? `${+(n / 1024 ** 3).toFixed(1)} GB` : `${Math.floor(n / 1024 ** 2)} MB`);
    const tooBig = () => new HttpError(413, "file_too_large", `Files up to ${gb(cap)} can be sent from Floq.`);
    if (known && declared > cap) throw tooBig();
    if (known && declared === 0) throw new HttpError(400, "invalid_file", "The file is empty.");
    const use = this.usage(i.userId);
    const reserved = known ? declared : cap;
    if (use.active >= PLUGIN_UPLOAD_MAX_ACTIVE || use.files >= PLUGIN_UPLOAD_MAX_FILES || use.bytes + reserved > (this.opts.totalBytes ?? PLUGIN_UPLOAD_MAX_TOTAL_BYTES))
      throw new HttpError(429, "too_many_uploads", "Too many files are waiting to be sent. Send or remove some first.");
    const id = randomBytes(16).toString("hex");
    const path = join(this.dir, id);
    const entry: Entry = { id, pluginId: i.pluginId, userId: i.userId, filename: cleanFilename(i.filename), mime: cleanMime(i.mime), size: 0, path, at: this.now(), done: false, reserved };
    this.entries.set(id, entry);
    let size = 0;
    const counter = new Transform({ transform(chunk: Buffer, _enc, cb) { size += chunk.length; if (size > cap) cb(tooBig()); else cb(null, chunk); } });
    try {
      await pipeline(i.req, counter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
      if (i.req.aborted || (i.req.destroyed && !i.req.complete)) throw new HttpError(400, "upload_aborted", "The upload was interrupted.");
      if (size === 0) throw new HttpError(400, "invalid_file", "The file is empty.");
      if (known && size !== declared) throw new HttpError(400, "upload_incomplete", "The upload was incomplete.");
    } catch (error) {
      await this.drop(id);
      throw error instanceof HttpError ? error : new HttpError(400, "upload_failed", "The upload failed.");
    }
    entry.size = size; entry.done = true; entry.at = this.now();
    return this.meta(entry);
  }

  private meta(e: Entry): UploadMeta { return { id: e.id, pluginId: e.pluginId, userId: e.userId, filename: e.filename, mime: e.mime, size: e.size }; }

  /** A finished upload of this user and plugin, or null. */
  get(userId: string, pluginId: string, id: string): (UploadMeta & { path: string }) | null {
    const e = this.entries.get(id);
    if (!e || !e.done || e.userId !== userId || e.pluginId !== pluginId) return null;
    return { ...this.meta(e), path: e.path };
  }

  stream(userId: string, pluginId: string, id: string, range?: { start: number; end: number }) {
    const e = this.get(userId, pluginId, id);
    return e ? createReadStream(e.path, range) : null;
  }

  /** Deletes the upload (and its file) if it belongs to the user and plugin. */
  async remove(userId: string, pluginId: string, id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e || e.userId !== userId || e.pluginId !== pluginId) return false;
    await this.drop(id);
    return true;
  }

  private async drop(id: string) {
    const e = this.entries.get(id);
    this.entries.delete(id);
    if (e) await rm(e.path, { force: true }).catch(() => undefined);
  }

  /** Deletes finished uploads nobody claimed in time, and any file in the directory the table does not know. */
  async sweep(): Promise<void> {
    const now = this.now(), ttl = this.opts.ttlMs ?? PLUGIN_UPLOAD_TTL_MS;
    for (const e of [...this.entries.values()]) if (e.done && now - e.at > ttl) await this.drop(e.id);
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const n of names) {
      if (this.entries.has(n)) continue;
      const s = await stat(join(this.dir, n)).catch(() => null);
      if (s && now - s.mtimeMs > ttl) await rm(join(this.dir, n), { force: true }).catch(() => undefined);
    }
  }

  count() { return this.entries.size; }
}
