import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliModelCatalog, invalidModelMessage, judgeModel, modelAction, opencodeModelFromRows, parseAgyLog, parseAgyModels, parseOpencodeModels, readOpencodeModel } from "../src/modelCatalog.ts";
import { loadConfig } from "../src/config.ts";
import { resolveModel } from "../src/providers.ts";

const BASE_ENV = { BETTER_AUTH_SECRET: "s".repeat(32), BETTER_AUTH_URL: "https://floq.example", DATABASE_URL: "postgres://x", FLOQ_ENCRYPTION_KEY: "0".repeat(64) };
const OPENCODE_OUT = "google/gemini-3-pro-image\ngoogle/gemini-4-carbon\ngoogle/gemini-4-hydrogen\ngoogle/gemini-4-neon\n\nWarning: something\nopencode/big-pickle\n";
const AGY_OUT = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n";

test("parses the opencode model list and ignores noise", () => {
  const ids = parseOpencodeModels(OPENCODE_OUT).map((m) => m.id);
  assert.deepEqual(ids, ["google/gemini-3-pro-image", "google/gemini-4-carbon", "google/gemini-4-hydrogen", "google/gemini-4-neon", "opencode/big-pickle"]);
});

test("parses the agy model list into id and label", () => {
  assert.deepEqual(parseAgyModels(AGY_OUT), [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  ]);
});

test("catalog caches the CLI answer and falls back to the configured list when the CLI cannot run", async () => {
  let calls = 0;
  const fallback = [{ id: "x/y", label: "x/y" }];
  const live = new CliModelCatalog(async () => { calls++; return OPENCODE_OUT; }, parseOpencodeModels, fallback);
  assert.equal((await live.get()).length, 5);
  await live.get();
  assert.equal(calls, 1);
  assert.equal(live.live, true);
  const broken = new CliModelCatalog(async () => { throw new Error("ENOENT"); }, parseOpencodeModels, fallback);
  assert.deepEqual(await broken.get(), fallback);
  assert.equal(broken.live, false);
  const empty = new CliModelCatalog(async () => "nothing useful", parseOpencodeModels, fallback);
  assert.deepEqual(await empty.get(), fallback);
});

test("the bogus gemini-4-argon default is gone and the real Google ids are configured", () => {
  const config = loadConfig(BASE_ENV as never);
  const ids = config.models.opencode.map((m) => m.id);
  assert.ok(!ids.includes("google/gemini-4-argon"));
  assert.ok(ids.includes("google/gemini-4-hydrogen") && ids.includes("google/gemini-4-carbon") && ids.includes("google/gemini-4-neon"));
  assert.ok(!config.models.antigravity.some((m) => m.id === "gemini-4-argon"));
});

test("an unknown model id is rejected against the catalog and the error lists the valid ids", () => {
  const config = loadConfig(BASE_ENV as never);
  const catalog = parseOpencodeModels(OPENCODE_OUT);
  assert.equal(resolveModel(config, "opencode", "google/gemini-4-hydrogen", catalog), "google/gemini-4-hydrogen");
  assert.equal(resolveModel(config, "opencode", "google/gemini-4-argon", catalog), "invalid");
  const message = invalidModelMessage("opencode", "google/gemini-4-argon", catalog);
  assert.match(message, /"google\/gemini-4-argon" is not available for provider opencode/);
  assert.match(message, /nothing was started/);
  assert.match(message, /google\/gemini-4-hydrogen/);
  assert.equal(resolveModel(config, "antigravity", "gemini-4-argon", parseAgyModels(AGY_OUT)), "invalid");
});

test("opencode: the model in the newest message record is the one actually used", () => {
  const rows = [JSON.stringify({ role: "user", model: { providerID: "google", modelID: "gemini-4-argon" } }), JSON.stringify({ role: "assistant", providerID: "google", modelID: "gemini-3-pro-image" })];
  assert.equal(opencodeModelFromRows(rows), "google/gemini-3-pro-image");
  assert.equal(opencodeModelFromRows(["not json"]), null);
  const verdict = judgeModel("opencode", "google/gemini-4-argon", "google/gemini-3-pro-image", []);
  assert.deepEqual(verdict, { actual: "google/gemini-3-pro-image", mismatch: true });
  assert.equal(judgeModel("opencode", "google/gemini-4-hydrogen", "google/gemini-4-hydrogen", [])?.mismatch, false);
  assert.equal(judgeModel("opencode", null, "google/gemini-4-hydrogen", []), null);
});

test("opencode: reads the real opencode.db message table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-"));
  try {
    const sqlite = await import("node:sqlite" as string) as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void } };
    const db = new sqlite.DatabaseSync(join(dir, "opencode.db"));
    db.exec("CREATE TABLE message (id TEXT, time_created INTEGER, data TEXT)");
    db.prepare("INSERT INTO message VALUES (?, ?, ?)").run("1", 1, JSON.stringify({ role: "assistant", providerID: "google", modelID: "gemini-3-pro-image" }));
    db.close();
    assert.equal(await readOpencodeModel(join(dir, "opencode.db")), "google/gemini-3-pro-image");
    assert.equal(await readOpencodeModel(join(dir, "missing.db")), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("antigravity: the log shows a rejected id and the label that runs instead", () => {
  const logText = [
    "E1209 21:06:16.553348       1 common.go:381] failed to apply model override: failed to resolve model: model gemini-4-argon is not recognized as a known model or custom model in settings",
    'I1209 21:06:17.669971     135 model_config_manager.go:375] Propagating selected model override to backend: label="Orchestrator (Neon)"',
  ].join("\n");
  const parsed = parseAgyLog(logText, "gemini-4-argon");
  assert.deepEqual(parsed, { label: "Orchestrator (Neon)", rejected: true });
  const catalog = parseAgyModels(AGY_OUT);
  assert.deepEqual(judgeModel("antigravity", "gemini-4-argon", parsed, catalog), { actual: "Orchestrator (Neon)", mismatch: true });
  const ok = parseAgyLog('Propagating selected model override to backend: label="Gemini 4 Hydrogen (XHigh)"', "gemini-4-hydrogen-xhigh");
  assert.equal(judgeModel("antigravity", "gemini-4-hydrogen-xhigh", ok, catalog)?.mismatch, false);
  assert.equal(judgeModel("antigravity", "gemini-4-neon-high", ok, catalog)?.mismatch, true);
});

test("--fallback pause stops a session whose model is unavailable; otherwise it only warns", () => {
  const bad = { actual: "google/gemini-3-pro-image", mismatch: true };
  assert.equal(modelAction(bad, "pause"), "pause");
  assert.equal(modelAction(bad, "model"), "warn");
  assert.equal(modelAction(bad, null), "warn");
  assert.equal(modelAction({ actual: "a", mismatch: false }, "pause"), "ok");
  assert.equal(modelAction(null, "pause"), "ok");
});
