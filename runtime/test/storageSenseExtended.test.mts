import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, DEFAULT_CONFIG, decideFs, decideOrphan, decidePkgCaches, isAllowedFsPath, type FsCandidate, type OrphanCandidate, type PkgCacheCandidate, type StorageSenseConfig } from "../src/storageSense/plan.js";
import { effectiveConfig, restrictConfig } from "../src/storageSense/schedule.js";
import { alertLevel, nextAlert, EMPTY_ALERT_STATE } from "../src/storageSense/diskAlerts.js";
import { parseDu, pickBiggest, topFolders, type DuRunner } from "../src/storageSense/folders.js";
import { differsFromTree, parseLsTree } from "../src/storageSense/orphans.js";
import { isHeld, pathAliases } from "../src/storageSense/procUse.js";

const NOW = Date.UTC(2026, 11, 5, 12);
const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const MB = 1024 * 1024;
const old = NOW - 90 * DAY_MS;

const fs = (over: Partial<FsCandidate>): FsCandidate => ({ category: "history", path: `.floq/codex/${ID}`, isSymlink: false, isDirectory: true, sameDevice: true, newestMs: old, hasLock: false, bytes: 500 * MB, topMs: old, session: { state: "ended", lastActiveMs: old }, inUse: false, ...over });

test("history: a live (running or sleeping) session is always kept, even with ancient files", () => {
  const d = decideFs(fs({ session: { state: "live", lastActiveMs: old } }), DEFAULT_CONFIG, NOW);
  assert.equal(d.action, "keep"); assert.equal(d.reason, "agent_live");
});
test("history: an ended session idle past the threshold is removed; a recent one is kept", () => {
  assert.equal(decideFs(fs({}), DEFAULT_CONFIG, NOW).action, "remove");
  const recent = decideFs(fs({ newestMs: NOW - 2 * DAY_MS, session: { state: "ended", lastActiveMs: NOW - 70 * DAY_MS } }), DEFAULT_CONFIG, NOW);
  assert.equal(recent.reason, "too_recent");
  const activeAgain = decideFs(fs({ session: { state: "ended", lastActiveMs: NOW - 5 * DAY_MS } }), DEFAULT_CONFIG, NOW);
  assert.equal(activeAgain.reason, "too_recent", "the session's own last activity counts");
});
test("history: threshold 0 turns the category off; a session folder too large to walk is kept when its session is unknown", () => {
  assert.equal(decideFs(fs({}), { ...DEFAULT_CONFIG, historyDays: 0 }, NOW).reason, "disabled");
  assert.equal(decideFs(fs({ newestMs: null, session: { state: "missing", lastActiveMs: null }, topMs: old }), DEFAULT_CONFIG, NOW).action, "remove", "a missing session is judged by the folder's own times");
  assert.equal(decideFs(fs({ newestMs: null, session: undefined }), DEFAULT_CONFIG, NOW).reason, "walk_incomplete");
});
test("history: in-use, symlink, other device and lock files keep; a lock stops protecting only when nobody holds the folder", () => {
  assert.equal(decideFs(fs({ inUse: true }), DEFAULT_CONFIG, NOW).reason, "in_use");
  assert.equal(decideFs(fs({ isSymlink: true }), DEFAULT_CONFIG, NOW).reason, "symlink");
  assert.equal(decideFs(fs({ sameDevice: false }), DEFAULT_CONFIG, NOW).reason, "other_device");
  assert.equal(decideFs(fs({ hasLock: true, inUse: undefined }), DEFAULT_CONFIG, NOW).reason, "lock_file");
  assert.equal(decideFs(fs({ hasLock: true, inUse: false }), DEFAULT_CONFIG, NOW).action, "remove");
});
test("history allow-list: codex session homes and claude transcripts only, never memory/ or traversal", () => {
  assert.equal(isAllowedFsPath("history", `.floq/codex/${ID}`), true);
  assert.equal(isAllowedFsPath("history", `.claude/projects/-home-agent-x/${ID}.jsonl`), true);
  assert.equal(isAllowedFsPath("history", `.claude/projects/-home-agent-x/${ID}`), true);
  assert.equal(isAllowedFsPath("history", ".claude/projects/-home-agent-x/memory"), false);
  assert.equal(isAllowedFsPath("history", ".claude/projects/-home-agent-x"), false);
  assert.equal(isAllowedFsPath("history", ".claude/settings.json"), false);
  assert.equal(isAllowedFsPath("history", `.floq/codex/${ID}/../x`), false);
  assert.equal(isAllowedFsPath("history", ".floq/codex"), false);
  assert.equal(decideFs(fs({ path: ".claude/projects/p/memory" }), DEFAULT_CONFIG, NOW).reason, "protected_path");
});

const ck = (over: Partial<FsCandidate>): FsCandidate => fs({ category: "checkpoint", path: `.floq/checkpoints/${ID}`, ...over });
test("checkpoints: a superseded generation goes even for a live session; the folder of an existing session stays", () => {
  const gen = ck({ path: `.floq/checkpoints/${ID}/${ID}.g1.jsonl`, isDirectory: false, staleGeneration: true, session: { state: "live", lastActiveMs: NOW } });
  assert.equal(decideFs(gen, DEFAULT_CONFIG, NOW).action, "remove", "its own age (not the session's activity) decides");
  assert.equal(decideFs({ ...gen, newestMs: NOW - DAY_MS, topMs: NOW - DAY_MS }, DEFAULT_CONFIG, NOW).reason, "too_recent");
  assert.equal(decideFs(ck({ session: { state: "ended", lastActiveMs: old } }), DEFAULT_CONFIG, NOW).reason, "agent_exists");
  assert.equal(decideFs(ck({ session: { state: "live", lastActiveMs: old } }), DEFAULT_CONFIG, NOW).reason, "agent_live");
  assert.equal(decideFs(ck({ session: { state: "missing", lastActiveMs: null } }), DEFAULT_CONFIG, NOW).action, "remove");
  assert.equal(decideFs(ck({ session: { state: "missing", lastActiveMs: null } }), { ...DEFAULT_CONFIG, checkpointDays: 0 }, NOW).reason, "disabled");
});
test("checkpoint allow-list: the folder or a .g<N> file, never the current .jsonl or the meta file", () => {
  assert.equal(isAllowedFsPath("checkpoint", `.floq/checkpoints/${ID}`), true);
  assert.equal(isAllowedFsPath("checkpoint", `.floq/checkpoints/${ID}/${ID}.g2.jsonl`), true);
  assert.equal(isAllowedFsPath("checkpoint", `.floq/checkpoints/${ID}/${ID}.meta.json`), false);
  assert.equal(isAllowedFsPath("checkpoint", ".floq/checkpoints"), false);
  assert.equal(isAllowedFsPath("checkpoint", `.floq/checkpoints/${ID}/../../keys`), false);
});

const pk = (path: string, mb: number, over: Partial<PkgCacheCandidate> = {}): PkgCacheCandidate => ({ category: "pkgcache", path, isSymlink: false, isDirectory: true, sameDevice: true, newestMs: NOW, hasLock: false, bytes: mb * MB, topMs: NOW - DAY_MS, inUse: false, ...over });
const cap = (mb: number): StorageSenseConfig => ({ ...DEFAULT_CONFIG, cacheMaxMB: mb });
test("package caches: under the cap nothing is removed", () => {
  const out = decidePkgCaches([pk(".npm/_cacache", 800), pk(".npm/_npx/abc", 200)], cap(2048), NOW);
  assert.deepEqual(out.map((d) => [d.action, d.reason]), [["keep", "under_cap"], ["keep", "under_cap"]]);
});
test("package caches: over the cap, npx entries (oldest first) go before the npm cache, and only as much as needed", () => {
  const items = [pk(".npm/_cacache", 3000), pk(".npm/_npx/new", 400, { topMs: NOW - DAY_MS }), pk(".npm/_npx/old", 600, { topMs: NOW - 30 * DAY_MS })];
  let out = decidePkgCaches(items, cap(3200), NOW); // 4000 total: dropping the old npx (600) leaves 3400, still over; the new npx (400) leaves 3000
  assert.equal(out[2].action, "remove"); assert.equal(out[1].action, "remove"); assert.equal(out[0].action, "keep");
  out = decidePkgCaches(items, cap(3500), NOW); // dropping the old npx alone fits
  assert.deepEqual(out.map((d) => d.action), ["keep", "keep", "remove"]);
  out = decidePkgCaches(items, cap(1000), NOW);
  assert.deepEqual(out.map((d) => d.action), ["remove", "remove", "remove"]);
});
test("package caches: in use or unknown use is kept, 0 turns the cap off, a bad path or link is kept", () => {
  assert.equal(decidePkgCaches([pk(".npm/_cacache", 5000, { inUse: true })], cap(10), NOW)[0].reason, "in_use");
  assert.equal(decidePkgCaches([pk(".npm/_cacache", 5000, { inUse: undefined })], cap(10), NOW)[0].reason, "unknown_state");
  assert.equal(decidePkgCaches([pk(".npm/_cacache", 5000)], cap(0), NOW)[0].reason, "disabled");
  assert.equal(decidePkgCaches([pk(".ssh", 5000)], cap(10), NOW)[0].reason, "protected_path");
  assert.equal(decidePkgCaches([pk(".npm/_cacache", 5000, { isSymlink: true })], cap(10), NOW)[0].reason, "symlink");
  // an in-use cache still counts towards the total, so a free one is removed when the pair is over the cap
  const mixed = decidePkgCaches([pk(".npm/_cacache", 900, { inUse: true }), pk(".cache/pip", 900)], cap(1000), NOW);
  assert.deepEqual(mixed.map((d) => d.action), ["keep", "remove"]);
});

const orphan = (over: Partial<OrphanCandidate> = {}): OrphanCandidate => ({ category: "orphan", path: `.floq/worktrees/${ID}`, isSymlink: false, sameDevice: true, newestMs: old, bytes: 100 * MB, referenced: false, branch: { tip: "a".repeat(40), unpushed: 0 }, differsFromTip: false, ...over });
test("orphaned worktree folders: removed only when idle, every commit is on a remote and the files match the branch", () => {
  assert.equal(decideOrphan(orphan(), DEFAULT_CONFIG, NOW).action, "remove");
});
test("orphaned worktree folders: commits not on any remote are kept and flagged for attention", () => {
  const d = decideOrphan(orphan({ branch: { tip: "a".repeat(40), unpushed: 3 } }), DEFAULT_CONFIG, NOW);
  assert.equal(d.action, "keep"); assert.equal(d.reason, "unpushed"); assert.equal(d.attention, true);
  assert.match(d.detail, /3 commit/);
  assert.equal(decideOrphan(orphan({ branch: { tip: "a".repeat(40), unpushed: null } }), DEFAULT_CONFIG, NOW).attention, true);
});
test("orphaned worktree folders: uncommitted files, unknown comparison, no branch, recent, referenced, link, off are all kept", () => {
  assert.equal(decideOrphan(orphan({ differsFromTip: true }), DEFAULT_CONFIG, NOW).reason, "unsaved_work");
  assert.equal(decideOrphan(orphan({ differsFromTip: null }), DEFAULT_CONFIG, NOW).action, "keep");
  assert.equal(decideOrphan(orphan({ branch: null }), DEFAULT_CONFIG, NOW).reason, "unverifiable");
  assert.equal(decideOrphan(orphan({ newestMs: NOW - DAY_MS }), DEFAULT_CONFIG, NOW).reason, "too_recent");
  assert.equal(decideOrphan(orphan({ newestMs: null }), DEFAULT_CONFIG, NOW).reason, "walk_incomplete");
  assert.equal(decideOrphan(orphan({ referenced: true }), DEFAULT_CONFIG, NOW).reason, "agent_exists");
  assert.equal(decideOrphan(orphan({ isSymlink: true }), DEFAULT_CONFIG, NOW).reason, "symlink");
  assert.equal(decideOrphan(orphan({ path: ".floq/worktrees/not-an-id" }), DEFAULT_CONFIG, NOW).reason, "protected_path");
  assert.equal(decideOrphan(orphan(), { ...DEFAULT_CONFIG, orphanDays: 0 }, NOW).reason, "disabled");
});
test("orphan comparison: files not in the branch tree or with another size are unsaved work; deleted ones are not", () => {
  const tree = parseLsTree("100644 blob abc     12\tsrc/a.ts\r\n100644 blob def      5\tREADME.md\n120000 blob 123      7\tlink\n160000 commit 999      -\tsub");
  assert.equal(tree.get("src/a.ts"), 12); assert.equal(tree.get("sub"), -1);
  const same = new Map([["src/a.ts", { size: 12, link: false }]]);
  assert.equal(differsFromTree(tree, same), false);
  assert.equal(differsFromTree(tree, new Map([["src/a.ts", { size: 13, link: false }]])), true);
  assert.equal(differsFromTree(tree, new Map([["notes.md", { size: 1, link: false }]])), true);
  assert.equal(differsFromTree(tree, new Map([["link", { size: 99, link: true }]])), false);
});

test("config: new categories have defaults, clamp, and restrictConfig switches the others off", () => {
  const { config } = effectiveConfig({});
  assert.deepEqual([config.historyDays, config.checkpointDays, config.cacheMaxMB, config.orphanDays, config.tmpDays], [60, 30, 2048, 14, 3]);
  assert.equal(effectiveConfig({ historyDays: -5, cacheMaxMB: "x" }).config.historyDays, 0);
  assert.equal(effectiveConfig({ cacheMaxMB: 512 }).config.cacheMaxMB, 512);
  const only = restrictConfig(config, ["history"]);
  assert.equal(only.historyDays, 60); assert.equal(only.cacheMaxMB, 0); assert.equal(only.orphanDays, 0); assert.equal(only.checkpointDays, 0);
});

test("disk alerts: warning at 80, error at 90, once per day per level, again after a drop and a new crossing next day", () => {
  assert.equal(alertLevel(79.9), "none"); assert.equal(alertLevel(80), "warning"); assert.equal(alertLevel(89.9), "warning"); assert.equal(alertLevel(90), "error"); assert.equal(alertLevel(null), "none");
  const t0 = Date.UTC(2026, 11, 5, 8);
  let r = nextAlert(EMPTY_ALERT_STATE, 75, t0); assert.equal(r.notify, null);
  r = nextAlert(r.state, 81, t0); assert.equal(r.notify?.level, "warning");
  let s = r.state;
  r = nextAlert(s, 82, t0 + 3600_000); assert.equal(r.notify, null, "same level, same day: silent"); s = r.state;
  r = nextAlert(s, 91, t0 + 2 * 3600_000); assert.equal(r.notify?.level, "error", "crossing into error announces at once"); s = r.state;
  r = nextAlert(s, 92, t0 + 3 * 3600_000); assert.equal(r.notify, null); s = r.state;
  r = nextAlert(s, 85, t0 + 4 * 3600_000); assert.equal(r.notify, null, "back to warning the same day: already announced"); s = r.state;
  r = nextAlert(s, 70, t0 + 5 * 3600_000); assert.equal(r.notify, null); s = r.state;
  r = nextAlert(s, 83, t0 + 6 * 3600_000); assert.equal(r.notify, null, "crossed again, but the warning already went out today"); s = r.state;
  r = nextAlert(s, 83, t0 + 24 * 3600_000); assert.equal(r.notify?.level, "warning", "next day, still above: reminded"); s = r.state;
  r = nextAlert(s, null, t0 + 25 * 3600_000); assert.equal(r.notify, null); assert.equal(r.state.level, "warning", "an unreadable disk changes nothing");
  assert.match(nextAlert(EMPTY_ALERT_STATE, 95, t0).notify!.body, /95% full/);
});

test("processes: a held path or anything inside it means in use; an incomplete scan never proves 'not in use'", () => {
  const use = { packageToolRunning: false, held: new Set(["/home/agent/.floq/codex/x/sessions/r.jsonl", "/tmp/claude-1/p/s"]), complete: true };
  assert.equal(isHeld(use, "/mnt/host", ".floq/codex/x"), true, "sandbox view of the home");
  assert.equal(isHeld(use, "/mnt/host", ".floq/tmp/claude-1/p/s"), true, "/tmp is the persistent .floq/tmp");
  assert.equal(isHeld(use, "/mnt/host", ".floq/codex/y"), false);
  assert.equal(isHeld({ ...use, complete: false }, "/mnt/host", ".floq/codex/y"), undefined);
  assert.ok(pathAliases("/mnt/host", ".floq/tmp/a").includes("/tmp/a"));
});

test("biggest folders: parse du, keep the useful row (a child holding most of its parent replaces it), top n", () => {
  assert.deepEqual(parseDu("10\t/h/a\nbad\n5\t/h/b c"), [{ path: "/h/a", bytes: 10 }, { path: "/h/b c", bytes: 5 }]);
  const picked = pickBiggest([{ path: ".floq", bytes: 100 }, { path: ".floq/codex", bytes: 70 }, { path: ".cache", bytes: 60 }, { path: ".cache/pip", bytes: 10 }, { path: "x", bytes: 1 }], 3);
  assert.deepEqual(picked.map((e) => e.path), [".floq/codex", ".cache", ".cache/pip"]);
  assert.equal(pickBiggest([{ path: "a", bytes: 5 }, { path: "b", bytes: 9 }], 1)[0].path, "b");
});
test("biggest folders: home (hidden dirs included) and /tmp are listed, the persistent /tmp is not counted twice, a timeout is flagged partial", async () => {
  const home = "/h";
  const calls: string[][] = [];
  const du: DuRunner = async (args) => {
    calls.push(args);
    const target = args[args.length - 1];
    const rows: Record<string, string> = {
      "/h": "900\t/h/.npm\n500\t/h/.floq\n50\t/h/src\n1450\t/h",
      "/h/.floq/tmp": "400\t/h/.floq/tmp/skills-1\n20\t/h/.floq/tmp/small\n420\t/h/.floq/tmp",
      "/h/.npm": "880\t/h/.npm/_cacache\n15\t/h/.npm/_npx\n900\t/h/.npm",
      "/h/.floq": "300\t/h/.floq/checkpoints\n200\t/h/.floq/codex\n500\t/h/.floq",
      "/h/.floq/tmp/skills-1": "400\t/h/.floq/tmp/skills-1",
    };
    return { stdout: rows[target] ?? "", stderr: target === "/h" ? "du: cannot read directory '/h/root': Permission denied" : "", timedOut: target === "/h/src" };
  };
  const r = await topFolders(home, { budgetMs: 10_000, du, n: 5 });
  assert.ok(calls[0].some((a) => a === "--exclude=/h/.floq/tmp"), "home du skips the persistent /tmp");
  assert.deepEqual(r.entries.map((e) => [e.label, e.bytes]), [["~/.npm/_cacache", 880], ["/tmp/skills-1", 400], ["~/.floq/checkpoints", 300], ["~/.floq/codex", 200], ["~/src", 50]]);
  assert.equal(r.unreadable, 1);
  const timedOut = await topFolders(home, { budgetMs: 10_000, du: async () => ({ stdout: "5\t/h/a", stderr: "", timedOut: true }) });
  assert.equal(timedOut.partial, true);
});
