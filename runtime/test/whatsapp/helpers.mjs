// Shared test harness: the bundled runtime on an in-memory Postgres (PGlite) with a fake PluginContext and a fake WAHA.
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { newDb } from "./_db.mjs";

let tmp, n = 0;
export async function bundle(src) {
  tmp ??= mkdtempSync(join(tmpdir(), "waha-test-"));
  const out = join(tmp, `b${++n}.mjs`);
  await build({ entryPoints: [new URL(src, import.meta.url).pathname], bundle: true, format: "esm", platform: "node", outfile: out, external: ["node:*"], logLevel: "silent",
    // Bundled CommonJS dependencies (yazl, in the export) call require("fs"): give the ESM bundle a real require.
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
  return import(pathToFileURL(out).href);
}
export const cleanup = () => { if (tmp) rmSync(tmp, { recursive: true, force: true }); tmp = undefined; };

const open = [];
/** Call in afterEach: lets background work finish, then closes every database a test opened. */
export async function closeAll() { for (const h of open.splice(0)) { await h.plugin.stop?.(); await h.db.close(); } }

/**
 * opts.waha(method, path, { query, body, url, headers }) -> { status?, json?, bytes?, headers? } | undefined (undefined = 404).
 * opts.seed runs before `opts.seedBefore` (a migration id; default: after all migrations). opts.settings / opts.phone / opts.owner / opts.approval.
 */
export async function harness(plugin, migrations, opts = {}) {
  const db = await newDb();
  for (const m of migrations) { if (opts.seed && opts.seedBefore === m.id) await db.exec(opts.seed); await db.exec(m.sql.replaceAll("{{p}}", "")); }
  if (opts.seed && !opts.seedBefore) await db.exec(opts.seed);
  const routes = {}, internal = {}, events = [], toasts = [], requests = [], approvals = [], kv = new Map(Object.entries(opts.kv ?? {}));
  if (opts.phone) kv.set("phone", opts.phone);
  let webhook, hmac = opts.hmac;
  const uploadFiles = new Map(), removed = [];
  const ticks = [];
  const secretWrites = [];
  // opts.notify: a Floq with ctx.notify (island notifications with actions). Left out: an older Floq (toasts).
  const notes = [], cleared = [];
  const respond = (r) => {
    const status = r?.status ?? (r ? 200 : 404), bytes = r?.bytes ?? Buffer.from(JSON.stringify(r?.json ?? {}));
    return { ok: status >= 200 && status < 300, status, headers: r?.headers ?? { "content-type": r?.bytes ? "application/octet-stream" : "application/json" }, bytes, text: () => Buffer.from(bytes).toString("utf8"), json: () => JSON.parse(Buffer.from(bytes).toString("utf8")) };
  };
  const ctx = {
    pluginId: "waha",
    httpError: (status, code, message) => Object.assign(new Error(message), { status, code }),
    installOwner: async () => opts.owner ?? "u1",
    settings: { get: async () => ({ baseUrl: "https://waha.example.com", ...(opts.settings ?? {}) }) },
    kv: { get: async (_u, k) => kv.get(k), set: async (_u, k, v) => { kv.set(k, v); } },
    // opts.webhookUrl: a new Floq (ctx.webhooks.url and ctx.secrets.setInstall exist; null = the host does not know its public address yet). Left out: an old Floq.
    secrets: { getInstall: async (name) => (name === "WAHA_API_KEY" ? "key" : hmac), ...(opts.webhookUrl !== undefined ? { setInstall: async (name, v) => { if (name === "WAHA_WEBHOOK_HMAC") hmac = v; secretWrites.push(name); } } : {}) },
    fetchUserUrl: async (_u, url, init = {}) => {
      const u = new URL(url), method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const req = { method, path: decodeURIComponent(u.pathname), query: Object.fromEntries(u.searchParams), body, url, headers: init.headers ?? {} };
      requests.push(req);
      if (opts.down) throw new Error("ECONNREFUSED");
      const answer = opts.waha ? await opts.waha(method, req.path, req) : undefined;
      // Sends succeed by default, with a WEBJS-style id.
      if (answer === undefined && method === "POST" && /^\/api\/(send[A-Z]\w*|forwardMessage)$/.test(req.path)) return respond({ json: { id: `true_${body?.chatId}_OUT${requests.length}` } });
      return respond(answer);
    },
    // Streamed uploads (ctx.uploads): temp files made with h.upload(); opts.uploadUrl: null = no address WAHA can reach (base64 fallback), else the url prefix.
    uploads: {
      get: (_u, id) => uploadFiles.get(id) ?? null,
      remove: async (_u, id) => { const f = uploadFiles.get(id); uploadFiles.delete(id); removed.push(id); if (f) await rm(f.path, { force: true }); },
      url: async (_u, id) => (opts.uploadUrl === null || !uploadFiles.has(id) ? null : (opts.uploadUrl ?? "https://floq.example/uploads/") + id + "?t=sig"),
    },
    fetch: async (url) => respond(opts.web ? await opts.web(url) : undefined),
    db: { query: async (sql, params) => { const r = await db.query(sql.replaceAll("{{p}}", ""), params); return { rows: r.rows, rowCount: r.rows.length || r.affectedRows || 0 }; } },
    events: { publish: (_u, name, data) => events.push({ name, ...(data ?? {}) }) },
    toast: (_u, t) => toasts.push(t),
    log: { warn(...a) { if (process.env.WAHA_TEST_LOG) console.log("WARN", ...a); }, info() {}, debug() {}, error(...a) { if (process.env.WAHA_TEST_LOG) console.log("ERROR", ...a); } },
    approvals: { request: async (a) => { approvals.push(a); return opts.approval ?? "approved"; } },
    routes: { get: (p, h) => (routes["GET " + p] = h), post: (p, h) => (routes["POST " + p] = h), put: (p, h) => (routes["PUT " + p] = h), delete: (p, h) => (routes["DELETE " + p] = h) },
    internalRoutes: { call: (p, h) => (internal[p] = h) },
    webhooks: { on: (_n, h) => { webhook = h; }, ...(opts.webhookUrl !== undefined ? { url: async () => opts.webhookUrl } : {}) },
    schedule: (_ms, fn) => { ticks.push(fn); return () => undefined; },
    ...(opts.notify ? { notify: async (userId, note) => { if (opts.notify === "fail") throw new Error("rate limited"); notes.push({ userId, ...note }); return { id: "n" + notes.length }; }, notifications: { clear: async (userId, tag) => { cleared.push(tag); } } } : {}),
  };
  plugin.start(ctx);
  let seq = 0;
  const h = {
    uploadFiles, removed,
    /** A temp upload of that many bytes (sparse file: a 200 MB upload costs no memory); `content` fills the start. */
    upload: async (size, { mime = "application/octet-stream", filename = "file.bin", content = "" } = {}) => {
      const id = "up" + (uploadFiles.size + removed.length + 1) + "0".repeat(20), path = join(await mkdtemp(join(tmpdir(), "floq-up-test-")), id);
      await writeFile(path, content); await truncate(path, size);
      uploadFiles.set(id, { id, size, filename, mime, path });
      return id;
    },
    plugin, db, ctx, secretWrites, notes, cleared, get hmac() { return hmac; }, set hmac(v) { hmac = v; }, routes, internal, events, toasts, requests, approvals, kv,
    get: (path, query = {}, userId = "u1") => routes["GET " + path]({ userId, query, params: {}, body: undefined }),
    post: (path, body = {}, userId = "u1") => routes["POST " + path]({ userId, query: {}, params: {}, body }),
    call: (path, body = {}, userId = "u1") => internal[path]({ userId, query: {}, params: {}, body }),
    /** Delivers a raw WAHA event. */
    event: (event, payload, extra = {}) => webhook({ json: () => ({ event, session: "default", payload, ...extra }), rawBody: new Uint8Array(), headers: {} }),
    /** Delivers a message event; ids and timestamps count up. */
    message: (payload, extra = {}) => { seq++; return h.event("message.any", { id: `${payload.fromMe ? "true" : "false"}_${payload.fromMe ? payload.to : payload.from}_M${seq}`, timestamp: 1700000000 + seq, body: "hi", hasMedia: false, fromMe: false, ...payload }, extra); },
    chats: async () => (await h.get("/chats")).chats,
    messages: async (chatId, query = {}) => (await h.get("/messages", { chatId, ...query })).messages,
    idle: () => plugin.stop?.(),
    /** Runs what the plugin scheduled (the host calls these on a timer). */
    tick: async () => { for (const fn of ticks.slice(-1)) await fn(); },
    sql: async (q, params) => (await db.query(q, params)).rows,
  };
  open.push(h);
  return h;
}
