import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The desktop app (tauri://localhost) is cross-origin: every custom request header it sends must be in the preflight allow-list,
// or the browser blocks the request before it reaches the runtime (a 14 MB WhatsApp upload failed this way: X-Floq-Filename).
test("every custom header the frontend sends is allowed by CORS", () => {
  const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const allow = /Access-Control-Allow-Headers",\s*"([^"]+)"/.exec(server)?.[1].split(",").map((h) => h.trim().toLowerCase()) ?? [];
  const client = readFileSync(new URL("../../src/lib/runtime/client.ts", import.meta.url), "utf8");
  const sent = new Set<string>();
  for (const m of client.matchAll(/setRequestHeader\(\s*"([^"]+)"/g)) sent.add(m[1].toLowerCase());
  for (const m of client.matchAll(/["']((?:X-Floq-|Idempotency-|If-None-)[A-Za-z-]+)["']\s*:/g)) sent.add(m[1].toLowerCase());
  assert.ok(sent.has("x-floq-filename"), "found the upload header in the client");
  for (const h of sent) assert.ok(allow.includes(h), `${h} is sent by the app but not in Access-Control-Allow-Headers`);
});
