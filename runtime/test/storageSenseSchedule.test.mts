import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManifest } from "../src/plugins/manifest.js";
import { storageSenseManifest } from "../src/plugins/storage-sense/index.js";
import { DAY_MS, DEFAULT_CONFIG } from "../src/storageSense/plan.js";
import { HOUR_MS, dueTrigger, effectiveConfig, nextRunAt, restrictConfig } from "../src/storageSense/schedule.js";

test("the manifest is valid", () => { assert.equal(parseManifest(storageSenseManifest).id, "storage-sense"); });

test("effectiveConfig: defaults, clamping and 0 = off; unknown mode is report-only, unset mode cleans", () => {
  assert.deepEqual(effectiveConfig({}), { mode: "clean", config: DEFAULT_CONFIG });
  const r = effectiveConfig({ mode: "clean", worktreeDays: -5, branchDays: "x", scratchpadDays: 0, attachmentDays: 99999, lowSpacePercent: 500 });
  assert.equal(r.mode, "clean");
  assert.equal(r.config.worktreeDays, 0);
  assert.equal(r.config.branchDays, DEFAULT_CONFIG.branchDays);
  assert.equal(r.config.scratchpadDays, 0);
  assert.equal(r.config.attachmentDays, 3650);
  assert.equal(r.config.lowSpacePercent, 90);
  assert.equal(effectiveConfig({ mode: "delete-everything" }).mode, "report");
});

test("dueTrigger: daily, low space at most hourly, never otherwise", () => {
  const now = 1_000_000_000_000;
  assert.equal(dueTrigger({ now, lastRunAt: null, freePercent: 80, lowSpacePercent: 10 }), "schedule");
  assert.equal(dueTrigger({ now, lastRunAt: now - DAY_MS, freePercent: 80, lowSpacePercent: 10 }), "schedule");
  assert.equal(dueTrigger({ now, lastRunAt: now - 2 * HOUR_MS, freePercent: 80, lowSpacePercent: 10 }), null);
  assert.equal(dueTrigger({ now, lastRunAt: now - 2 * HOUR_MS, freePercent: 4, lowSpacePercent: 10 }), "low-space");
  assert.equal(dueTrigger({ now, lastRunAt: now - 10 * 60_000, freePercent: 4, lowSpacePercent: 10 }), null);
  assert.equal(dueTrigger({ now, lastRunAt: now - 2 * HOUR_MS, freePercent: 4, lowSpacePercent: 0 }), null);
  assert.equal(dueTrigger({ now, lastRunAt: now - 2 * HOUR_MS, freePercent: null, lowSpacePercent: 10 }), null);
});

test("restrictConfig switches off every category the user did not tick", () => {
  const r = restrictConfig(DEFAULT_CONFIG, ["tmp", "build"]);
  assert.equal(r.tmpDays, DEFAULT_CONFIG.tmpDays);
  assert.equal(r.buildDays, DEFAULT_CONFIG.buildDays);
  assert.equal(r.worktreeDays, 0); assert.equal(r.branchDays, 0); assert.equal(r.scratchpadDays, 0); assert.equal(r.attachmentDays, 0);
  assert.equal(restrictConfig(DEFAULT_CONFIG, undefined), DEFAULT_CONFIG);
});

test("nextRunAt and the retry back-off after a failed attempt", () => {
  const now = 1_000_000_000_000;
  assert.equal(nextRunAt({ now, mode: "off", lastRunAt: null }), null);
  assert.equal(nextRunAt({ now, mode: "clean", lastRunAt: null }), now);
  assert.equal(nextRunAt({ now, mode: "clean", lastRunAt: now - HOUR_MS }), now - HOUR_MS + DAY_MS);
  assert.equal(dueTrigger({ now, lastRunAt: null, lastAttemptAt: now - 10 * 60_000, freePercent: 80, lowSpacePercent: 10 }), null);
  assert.equal(dueTrigger({ now, lastRunAt: null, lastAttemptAt: now - 2 * HOUR_MS, freePercent: 80, lowSpacePercent: 10 }), "schedule");
});
