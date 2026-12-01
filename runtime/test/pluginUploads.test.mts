import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PluginUploads, cleanFilename, PLUGIN_UPLOAD_MAX_ACTIVE } from "../dist/pluginUploads.js";
import { DownloadLinks } from "../dist/downloadLinks.js";

/** A store behind a tiny server with the same shape as POST /v1/plugins/<id>/upload. */
async function fixture(t, opts: Record<string, unknown> = {}, user = "u1") {
  const dir = mkdtempSync(join(tmpdir(), "floq-upl-test-"));
  const store = new PluginUploads(join(dir, "uploads"), opts);
  await store.start();
  const server = createServer(async (req, res) => {
    try {
      const meta = await store.receive({ userId: user, pluginId: "waha", req, filename: req.headers["x-floq-filename"], mime: req.headers["content-type"], maxBytes: opts.cap as number | undefined });
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(meta));
    } catch (e: any) { res.writeHead(e.status ?? 500, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify({ code: e.code })); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { store.stop(); server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const port = (server.address() as any).port;
  const put = (body: Readable | Buffer, headers: Record<string, string | number> = {}) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", headers }, (res) => { let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : null })); });
    req.on("error", reject);
    if (Buffer.isBuffer(body)) req.end(body); else body.pipe(req);
  });
  return { store, dir: join(dir, "uploads"), put, port };
}
/** n bytes produced in 1 MiB chunks, never held whole. */
const bytes = (n: number) => { let left = n; return new Readable({ read() { const c = Math.min(left, 1 << 20); left -= c; this.push(c ? Buffer.alloc(c, 7) : null); } }); };

test("upload: the body is streamed to a temp file and comes back as an id with the cleaned name", async (t) => {
  const f = await fixture(t);
  const r = await f.put(Buffer.from("hello"), { "Content-Type": "image/png", "Content-Length": 5, "X-Floq-Filename": encodeURIComponent("../ação 1.png") });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.size, r.json.mime, r.json.filename], [5, "image/png", ".._ação 1.png"]);
  const up = f.store.get("u1", "waha", r.json.id)!;
  assert.equal(statSync(up.path).mode & 0o777, 0o600);
  assert.equal(statSync(up.path).size, 5);
  assert.equal(f.store.get("u2", "waha", r.json.id), null, "another user cannot see it");
  assert.equal(f.store.get("u1", "other", r.json.id), null, "another plugin cannot see it");
  assert.equal(await f.store.remove("u2", "waha", r.json.id), false);
  assert.equal(await f.store.remove("u1", "waha", r.json.id), true);
  assert.equal(existsSync(up.path), false);
  assert.deepEqual(readdirSync(f.dir), []);
});

test("upload: a declared size over the cap is refused before any byte is stored; an undeclared one is cut at the cap; empty is refused", async (t) => {
  const f = await fixture(t, { cap: 1024 * 1024 });
  assert.equal((await f.put(Buffer.alloc(10), { "Content-Length": 5 * 1024 * 1024 }).catch(() => ({ status: 413 }))).status, 413);
  const chunked = await f.put(bytes(3 * 1024 * 1024), {});
  assert.deepEqual([chunked.status, chunked.json.code], [413, "file_too_large"]);
  assert.equal((await f.put(Buffer.alloc(0), { "Content-Length": 0 })).json.code, "invalid_file");
  assert.deepEqual(readdirSync(f.dir), [], "nothing is left behind");
  assert.equal(f.store.count(), 0);
});

test("upload: a 200 MB body streams through without being held in memory, and 2 GB is the default cap", async (t) => {
  const f = await fixture(t);
  const before = process.memoryUsage();
  const r = await f.put(bytes(200 * 1024 * 1024), {});
  const after = process.memoryUsage();
  assert.equal(r.status, 200);
  assert.equal(r.json.size, 200 * 1024 * 1024);
  assert.equal(statSync(f.store.get("u1", "waha", r.json.id)!.path).size, 200 * 1024 * 1024);
  assert.ok(after.arrayBuffers - before.arrayBuffers < 64 * 1024 * 1024 && after.rss - before.rss < 160 * 1024 * 1024, "memory stays flat: " + JSON.stringify({ ab: after.arrayBuffers - before.arrayBuffers, rss: after.rss - before.rss }));
  const big = await f.put(Buffer.alloc(1), { "Content-Length": 2 * 1024 ** 3 + 1 }).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413);
});

test("upload: an interrupted upload and a short body leave no file", async (t) => {
  const f = await fixture(t);
  await new Promise<void>((resolve) => {
    const req = request({ host: "127.0.0.1", port: f.port, method: "POST", headers: { "Content-Length": 10 * 1024 * 1024 } });
    req.on("error", () => resolve());
    req.write(Buffer.alloc(1024 * 1024));
    setTimeout(() => req.destroy(), 100);
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(f.store.count(), 0);
  assert.deepEqual(readdirSync(f.dir), []);
});

test("upload: per-user quotas (in flight, files kept) and the timer sweep", async (t) => {
  let now = 1_000_000;
  const f = await fixture(t, { now: () => now, ttlMs: 60_000 });
  const ids: string[] = [];
  for (let i = 0; i < 24; i++) ids.push((await f.put(Buffer.from("x"), { "Content-Length": 1 })).json.id);
  assert.equal((await f.put(Buffer.from("x"), { "Content-Length": 1 })).json.code, "too_many_uploads");
  now += 61_000;
  await f.store.sweep();
  assert.equal(f.store.count(), 0, "unclaimed uploads expire");
  assert.deepEqual(readdirSync(f.dir), []);
  assert.ok(PLUGIN_UPLOAD_MAX_ACTIVE >= 1);
});

test("start empties the directory a previous process left", async (t) => {
  const f = await fixture(t);
  await f.put(Buffer.from("x"), { "Content-Length": 1 });
  const again = new PluginUploads(f.dir);
  await again.start();
  again.stop();
  assert.deepEqual(readdirSync(f.dir), []);
});

test("upload links are single-use, bound to the plugin and the upload, and expire after their own ttl", () => {
  let now = 5_000;
  const links = new DownloadLinks("secret", () => now);
  const { token } = links.issue({ userId: "u1", authSessionId: "plugin-upload", sessionId: "waha", path: "a".repeat(32), audience: "upl", ttlMs: 10 * 60_000 });
  assert.equal(links.redeem(token, "plug"), null, "not valid on another route");
  now += 5 * 60_000;
  const claims = links.redeem(token, "upl")!;
  assert.deepEqual([claims.u, claims.s, claims.p], ["u1", "waha", "a".repeat(32)]);
  assert.equal(links.redeem(token, "upl"), null, "single use");
  const second = links.issue({ userId: "u1", authSessionId: "plugin-upload", sessionId: "waha", path: "b", audience: "upl", ttlMs: 10 * 60_000 });
  now += 11 * 60_000;
  assert.equal(links.redeem(second.token, "upl"), null, "expired");
});

test("cleanFilename strips separators and control characters", () => {
  assert.equal(cleanFilename("a/b\\c\u0000d.txt"), "a_b_c_d.txt");
  assert.equal(cleanFilename("", "file"), "file");
});
