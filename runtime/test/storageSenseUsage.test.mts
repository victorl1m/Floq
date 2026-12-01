import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UsageCache, duBytes, measureUsage } from "../src/storageSense/usage.js";

test("measureUsage sizes each category, sorts by size, subtracts scratchpads from temp and flags what is protected", async () => {
  const home = mkdtempSync(join(tmpdir(), "floq-usage-"));
  try {
    const put = (rel: string, n: number) => { mkdirSync(join(home, rel, ".."), { recursive: true }); writeFileSync(join(home, rel), Buffer.alloc(n, 1)); };
    put("Artifacts/a/report.html", 300_000);
    put(".floq/attachments/x/up.bin", 100_000);
    put(".floq/tmp/claude-1000/p/s/out.log", 200_000);
    put(".floq/tmp/other/file", 50_000);
    const u = await measureUsage(home, { budgetMs: 10_000 });
    const by = Object.fromEntries(u.items.map((i) => [i.key, i]));
    assert.ok(by.artifacts.bytes >= 300_000 && by.artifacts.protected);
    assert.ok(by.scratchpads.bytes >= 200_000 && !by.scratchpads.protected);
    assert.ok(by.temp.bytes >= 50_000 && by.temp.bytes < 200_000, "scratchpads are not counted twice");
    assert.ok(by.uploads.bytes >= 100_000);
    assert.deepEqual(u.items.map((i) => i.bytes), [...u.items.map((i) => i.bytes)].sort((a, b) => b - a));
    assert.equal(by.worktrees, undefined, "empty categories are left out");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a missing path is 0 bytes and a time budget that is already spent marks the result partial instead of hanging", async () => {
  assert.deepEqual(await duBytes("/definitely/not/here", 1000), { bytes: 0, partial: false });
  const home = mkdtempSync(join(tmpdir(), "floq-usage-"));
  try {
    mkdirSync(join(home, "Artifacts"), { recursive: true });
    const u = await measureUsage(home, { budgetMs: 0 });
    assert.ok(u.items.every((i) => i.partial));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("UsageCache serves the last value at once and refreshes one at a time", async () => {
  let calls = 0;
  const cache = new UsageCache(async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return { at: Date.now(), items: [], totalBytes: calls, durationMs: 20 }; }, 1000);
  assert.equal(cache.peek("u"), null);
  const [a, b] = await Promise.all([cache.refresh("u", "/h"), cache.refresh("u", "/h")]);
  assert.equal(calls, 1); assert.equal(a, b);
  assert.equal(cache.peek("u")!.totalBytes, 1);
  assert.equal(cache.isStale("u", Date.now() + 5000), true);
});
