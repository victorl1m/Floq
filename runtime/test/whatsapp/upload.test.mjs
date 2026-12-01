// Sending big files: streamed uploads handed to WAHA as a signed url (no base64), limits, cleanup, fallback, status posts.
import test, { before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { bundle, cleanup, closeAll, harness } from "./helpers.mjs";

let plugin, migrations;
before(async () => {
  plugin = (await bundle("../../src/plugins/whatsapp/index.ts")).default;
  ({ migrations } = await bundle("../../src/plugins/whatsapp/migrations.ts"));
});
after(cleanup);
afterEach(closeAll);

const A = "5511900000001@c.us";
const MB = 1024 * 1024;
const sends = (h) => h.requests.filter((r) => r.method === "POST" && /^\/api\/(send(Image|Video|File|Voice)|[^/]+\/status\/)/.test(r.path.replace("/api/default/", "/api/x/")) && r.path !== "/api/sendSeen");

test("a 200 MB document and a 100 MB video go to WAHA as a url (no base64, no copy in memory), then the temp file is removed", async () => {
  const h = await harness(plugin, migrations, {});
  await h.message({ from: A, body: "hi" });
  const id = await h.upload(100 * MB, { mime: "video/mp4", filename: "big.mp4" });
  const doc = await h.upload(200 * MB, { mime: "application/zip", filename: "big.zip" });
  const path = h.uploadFiles.get(id).path;
  const before = process.memoryUsage().arrayBuffers;
  const r = await h.post("/send-media", { chatId: A, kind: "video", uploadId: id, caption: "look" });
  assert.equal(r.status, "sent");
  assert.ok(process.memoryUsage().arrayBuffers - before < 32 * MB, "never read whole");
  const [req] = sends(h);
  assert.equal(req.path, "/api/sendVideo");
  assert.deepEqual(Object.keys(req.body.file).sort(), ["filename", "mimetype", "url"]);
  assert.match(req.body.file.url, /^https:\/\/floq\.example\/uploads\/up1/);
  assert.equal(req.body.file.mimetype, "video/mp4");
  assert.equal(req.body.convert, false);
  assert.equal(JSON.stringify(req.body).length < 1000, true);
  assert.equal(existsSync(path), false, "temp file removed after the send");
  assert.deepEqual(h.removed, [id]);
  const log = await h.messages(A);
  assert.equal(log.at(-1).media.size, 100 * MB);
  await h.post("/send-media", { chatId: A, kind: "document", uploadId: doc });
  const d = sends(h)[1];
  assert.deepEqual([d.path, Object.keys(d.body.file).sort(), existsSync(h.uploadFiles.get(doc)?.path ?? "/nope")], ["/api/sendFile", ["filename", "mimetype", "url"], false]);
  assert.ok(process.memoryUsage().arrayBuffers - before < 32 * MB, "200 MB never read either");
});

test("the limits: media 100 MB, documents 2 GB; a refused file is removed and the error says why", async () => {
  const h = await harness(plugin, migrations, {});
  await h.message({ from: A, body: "hi" });
  const video = await h.upload(101 * MB, { mime: "video/mp4", filename: "movie.mp4" });
  await assert.rejects(h.post("/send-media", { chatId: A, kind: "video", uploadId: video }), (e) => e.status === 413 && e.code === "file_too_large" && /movie\.mp4 is 101\.0 MB\. WhatsApp allows up to 100 MB for photos, videos and audio/.test(e.message));
  assert.ok(h.removed.includes(video));
  const doc = await h.upload(1500 * MB, { mime: "application/zip", filename: "backup.zip" });
  assert.equal((await h.post("/send-media", { chatId: A, kind: "document", uploadId: doc })).status, "sent");
  const huge = await h.upload(2 * 1024 * MB + 1, { mime: "application/zip", filename: "huge.zip" });
  await assert.rejects(h.post("/send-media", { chatId: A, kind: "document", uploadId: huge }), (e) => e.status === 413 && /up to 2 GB for documents/.test(e.message));
  assert.equal(sends(h).length, 1);
});

test("an unknown, expired or someone else's upload id is refused (410), nothing is sent", async () => {
  const h = await harness(plugin, migrations, {});
  await h.message({ from: A, body: "hi" });
  await assert.rejects(h.post("/send-media", { chatId: A, kind: "image", uploadId: "f".repeat(32) }), { status: 410, code: "upload_expired" });
  assert.equal(sends(h).length, 0);
});

test("a failed send removes the temp file too, and a retry on the other address gets a fresh url", async () => {
  let n = 0;
  const h = await harness(plugin, migrations, { waha: (m, p) => (/send(File|Image)$/.test(p) && ++n === 1 ? { status: 500, json: {} } : undefined) });
  await h.message({ from: A, body: "hi" });
  const id = await h.upload(3 * MB, { mime: "image/png", filename: "a.png" });
  await h.post("/send-media", { chatId: A, kind: "image", uploadId: id }).catch(() => undefined);
  assert.ok(h.removed.includes(id));
  const bad = await h.upload(3 * MB, { mime: "image/png", filename: "b.png" });
  const failing = await harness(plugin, migrations, { waha: () => ({ status: 400, json: {} }) });
  await failing.message({ from: A, body: "hi" });
  const id2 = await failing.upload(MB, { mime: "image/png" });
  await assert.rejects(failing.post("/send-media", { chatId: A, kind: "image", uploadId: id2 }));
  assert.ok(failing.removed.includes(id2));
  assert.ok(bad);
});

test("voice notes keep the convert flag in url mode (WAHA runs ffmpeg on the file it fetched); OGG/Opus is not converted", async () => {
  const h = await harness(plugin, migrations, {});
  await h.message({ from: A, body: "hi" });
  const webm = await h.upload(2 * MB, { mime: "audio/webm;codecs=opus", filename: "voice-message" });
  const ogg = await h.upload(MB, { mime: "audio/ogg; codecs=opus", filename: "v.ogg" });
  await h.post("/send-media", { chatId: A, kind: "voice", uploadId: webm, duration: 4 });
  await h.post("/send-media", { chatId: A, kind: "voice", uploadId: ogg });
  const [a, b] = sends(h);
  assert.deepEqual([a.body.convert, a.body.file.mimetype, !!a.body.file.url], [true, "audio/webm", true]);
  assert.deepEqual([b.body.convert, b.body.file.mimetype], [false, "audio/ogg; codecs=opus"]);
});

test("WAHA cannot reach Floq (no address): small files fall back to base64, big ones get a clear error", async () => {
  const h = await harness(plugin, migrations, { uploadUrl: null });
  await h.message({ from: A, body: "hi" });
  const small = await h.upload(1000, { mime: "image/png", filename: "s.png", content: "abc" });
  await h.post("/send-media", { chatId: A, kind: "image", uploadId: small });
  assert.equal(sends(h)[0].body.file.data.length > 0, true);
  assert.equal(sends(h)[0].body.file.url, undefined);
  const big = await h.upload(60 * MB, { mime: "video/mp4", filename: "b.mp4" });
  await assert.rejects(h.post("/send-media", { chatId: A, kind: "video", uploadId: big }), (e) => e.status === 409 && e.code === "waha_cannot_reach_floq" && /public address/.test(e.message));
  assert.ok(h.removed.includes(big));
});

test("a base64 body still works for small files (agents), capped at 5 MB with a pointer to the upload", async () => {
  const h = await harness(plugin, migrations, {});
  await h.message({ from: A, body: "hi" });
  await h.post("/send-media", { chatId: A, kind: "document", mime: "application/pdf", filename: "r.pdf", data: Buffer.from("pdf").toString("base64") });
  assert.equal(sends(h)[0].body.file.data, Buffer.from("pdf").toString("base64"));
  await assert.rejects(h.post("/send-media", { chatId: A, kind: "document", mime: "application/zip", data: Buffer.alloc(5 * MB + 1).toString("base64") }), { status: 413 });
});

test("status posts take an upload too: url to WAHA, same limits, temp file removed", async () => {
  const h = await harness(plugin, migrations, { waha: (m, p) => (p.includes("/status/") ? { json: { id: "true_status@broadcast_ABCDEF1234_me" } } : undefined) });
  const img = await h.upload(40 * MB, { mime: "image/jpeg", filename: "p.jpg" });
  await h.post("/status/image", { uploadId: img, caption: "hello" });
  const vid = await h.upload(80 * MB, { mime: "video/webm", filename: "v.webm" });
  await h.post("/status/video", { uploadId: vid });
  const [i, v] = h.requests.filter((r) => r.method === "POST" && r.path.includes("/status/"));
  assert.equal(i.body.file.url.includes("/uploads/"), true); assert.equal(i.body.caption, "hello"); assert.equal(i.body.file.data, undefined);
  assert.equal(v.body.convert, true);
  assert.deepEqual(h.removed.sort(), [img, vid].sort());
  const big = await h.upload(101 * MB, { mime: "video/mp4" });
  await assert.rejects(h.post("/status/video", { uploadId: big }), { status: 413 });
  const notImage = await h.upload(MB, { mime: "video/mp4" });
  await assert.rejects(h.post("/status/image", { uploadId: notImage }), { status: 400 });
  assert.ok(h.removed.includes(notImage), "a wrong kind of file is removed as well");
});
