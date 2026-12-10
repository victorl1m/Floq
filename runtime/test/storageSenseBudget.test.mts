import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DAY_MS, DEFAULT_CONFIG, decideSibling, isSiblingWorktreePath, type SiblingCandidate } from "../src/storageSense/plan.js";
import { scanFs } from "../src/storageSense/scan.js";
import { StorageSense, type SessionRow, type StorageSenseHost, type WorkspaceRow } from "../src/storageSense/service.js";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const FUTURE = Date.now() + 120 * DAY_MS;
const OLD = new Date(Date.now() - 200 * DAY_MS);
const UUID1 = "aaaaaaaa-0000-4000-8000-000000000001";
const PROJECT = "11111111-0000-4000-8000-000000000001";

function fixture(opts: { hangGit?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "floq-ssb-")));
  const workspaces: WorkspaceRow[] = [];
  const sessions: SessionRow[] = [];
  const host: StorageSenseHost = {
    awakeUserIds: () => ["u"], homeOf: () => home,
    sessions: async () => sessions, workspaces: async () => workspaces,
    git: async (_u, cwd, args) => {
      if (opts.hangGit) return new Promise(() => undefined);
      try { return { stdout: execFileSync("git", args, { cwd: join(home, cwd), env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), exitCode: 0 }; }
      catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { stdout: String(err.stdout ?? "") + String(err.stderr ?? ""), exitCode: err.status ?? 1 }; }
    },
    withProject: (_u, _p, fn) => fn(), withActivity: (_u, fn) => fn(),
    markWorkspaceUnavailable: async () => undefined, freePercent: async () => 50, disk: async () => ({ totalBytes: 100, freeBytes: 50 }),
  };
  return { home, workspaces, sessions, host, svc: new StorageSense(host) };
}
const old = (path: string) => utimesSync(path, OLD, OLD);
const run = (f: ReturnType<typeof fixture>, over: Partial<typeof DEFAULT_CONFIG> = {}, o: Record<string, unknown> = {}) => f.svc.run("u", { ...DEFAULT_CONFIG, ...over }, { dryRun: false, trigger: "manual", now: FUTURE, ...o } as never);
const find = (r: NonNullable<Awaited<ReturnType<typeof run>>>, label: string) => r.entries.find((e) => e.label.includes(label));

test("a huge old temp entry is judged by its top-level times (no deep walk) and removed, and every category is reached with progress", async () => {
  const f = fixture();
  try {
    const big = join(f.home, ".floq/tmp/huge-build");
    mkdirSync(big, { recursive: true });
    // 100 folders of 40 files: more than one entry's walk may visit (3000)
    for (let d = 0; d < 100; d++) { const dir = join(big, "d" + d); mkdirSync(dir); for (let i = 0; i < 40; i++) writeFileSync(join(dir, "f" + i), "x"); }
    for (let d = 0; d < 100; d++) { for (let i = 0; i < 40; i++) old(join(big, "d" + d, "f" + i)); old(join(big, "d" + d)); }
    old(big);
    mkdirSync(join(f.home, ".floq/checkpoints", UUID1), { recursive: true }); old(join(f.home, ".floq/checkpoints", UUID1));
    const r = (await run(f))!;
    const e = find(r, "huge-build")!;
    assert.equal(e.action, "removed", JSON.stringify(e));
    assert.equal(e.bytesApprox, true, "its size is flagged as not measured in full");
    assert.equal(existsSync(big), false);
    assert.equal(find(r, "checkpoints")!.action, "removed", "a later category is reached too");
    for (const c of ["tmp", "checkpoint", "attachment", "gradle", "pkgcache"] as const) assert.ok(r.progress?.[c], "progress for " + c);
    assert.equal(r.progress!.tmp!.status, "done");
    assert.equal(r.progress!.tmp!.removed, 1);
    assert.equal(r.partial, false);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("an entry younger than its limit is never walked, even when it is huge", async () => {
  const f = fixture();
  try {
    const big = join(f.home, ".floq/tmp/busy");
    mkdirSync(big, { recursive: true });
    writeFileSync(join(big, "a"), "x");
    const found = await scanFs({ home: f.home, sessions: new Map(), deadline: Date.now() + 5000, attachmentsEnabled: false, tmpEnabled: true, scratchpadsEnabled: false, limits: { tmp: 3 * DAY_MS } });
    assert.equal(found.length, 1);
    assert.equal(found[0].approx, true);
    assert.equal(found[0].bytes, 0, "size unknown, not measured");
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("a scan whose time is already spent returns at once, flags every category partial and never hangs", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.home, ".floq/tmp/x"), { recursive: true });
    const stats: Record<string, { partial: boolean }> = {};
    const t = Date.now();
    await scanFs({ home: f.home, sessions: new Map(), deadline: Date.now() - 1, attachmentsEnabled: true, tmpEnabled: true, scratchpadsEnabled: true, checkpointEnabled: true, historyEnabled: true, stats: stats as never });
    assert.ok(Date.now() - t < 2000);
    assert.deepEqual(Object.keys(stats).sort(), ["attachment", "checkpoint", "history", "tmp"]);
    assert.ok(Object.values(stats).every((s) => s.partial));
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("a group that hangs (stuck git) is abandoned and marked timeout; groups before and after it still act", async () => {
  const f = fixture({ hangGit: true });
  try {
    const stale = join(f.home, ".floq/tmp/old-stuff"); mkdirSync(stale, { recursive: true }); old(stale);
    const ck = join(f.home, ".floq/checkpoints", UUID1); mkdirSync(ck, { recursive: true }); old(ck);
    // a workspace worktree makes the worktree group call git, which never answers
    mkdirSync(join(f.home, ".floq/worktrees", UUID1), { recursive: true });
    f.workspaces.push({ id: "w1", projectId: "p1", cwd: ".floq/worktrees/" + UUID1, projectCwd: ".floq/projects/p1", isWorktree: true, available: true, createdMs: 1 });
    const t = Date.now();
    const r = (await run(f, {}, { budgetMs: 4000, minSliceMs: 300, sectionGraceMs: 200, hardTimeoutMs: 20_000 }))!;
    assert.ok(Date.now() - t < 15_000, "the run finishes");
    assert.equal(find(r, ".floq/tmp/old-stuff")!.action, "removed");
    assert.equal(r.progress!.worktree!.status, "timeout");
    assert.equal(r.progress!.tmp!.status, "done");
    assert.equal(r.partial, true);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("a run that is cancelled by its hard timeout stops acting: nothing is removed after the lock is released", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 5; i++) { const p = join(f.home, ".floq/tmp/e" + i); mkdirSync(p, { recursive: true }); old(p); }
    const first = run(f, {}, { hardTimeoutMs: 1 }).catch((e) => e);
    const result = await first;
    assert.match(String(result?.message ?? ""), /stopped after/);
    assert.equal(f.svc.isRunning("u"), false);
    await new Promise((r) => setTimeout(r, 300));
    // whatever the abandoned run managed before the cut, it does not keep going behind the next run's back
    const left = [0, 1, 2, 3, 4].filter((i) => existsSync(join(f.home, ".floq/tmp/e" + i))).length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal([0, 1, 2, 3, 4].filter((i) => existsSync(join(f.home, ".floq/tmp/e" + i))).length, left);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("gradle: older generations, old daemon folders and old wrapper distributions go; the newest of each kind and modules-2 stay", async () => {
  const f = fixture();
  try {
    const mk = (rel: string) => { const p = join(f.home, rel); mkdirSync(p, { recursive: true }); writeFileSync(join(p, "x"), "x"); old(join(p, "x")); old(p); };
    for (const rel of [".gradle/caches/transforms-3", ".gradle/caches/transforms-4", ".gradle/caches/8.5", ".gradle/caches/8.10", ".gradle/caches/modules-2", ".gradle/daemon/8.5", ".gradle/daemon/8.10", ".gradle/wrapper/dists/gradle-8.5-bin", ".gradle/wrapper/dists/gradle-8.10-bin"]) mk(rel);
    const r = (await run(f))!;
    for (const gone of [".gradle/caches/transforms-3", ".gradle/caches/8.5", ".gradle/daemon/8.5", ".gradle/wrapper/dists/gradle-8.5-bin"]) { assert.equal(find(r, gone)!.action, "removed", gone); assert.equal(existsSync(join(f.home, gone)), false); }
    for (const kept of [".gradle/caches/transforms-4", ".gradle/caches/8.10", ".gradle/daemon/8.10", ".gradle/wrapper/dists/gradle-8.10-bin"]) { assert.equal(existsSync(join(f.home, kept)), true, kept); assert.equal(find(r, kept)!.reason, "newest_kept"); }
    assert.equal(existsSync(join(f.home, ".gradle/caches/modules-2")), true);
    assert.equal(find(r, "modules-2"), undefined, "the dependency store is not a candidate");
    const off = (await run(f, { gradleDays: 0 }))!;
    assert.equal(off.progress!.gradle!.status, "off");
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

function siblingFixture(now = FUTURE) {
  const f = fixture();
  const remote = join(f.home, "remote.git");
  mkdirSync(remote); git(remote, "init", "-q", "--bare", "-b", "main");
  const repo = join(f.home, ".floq/projects", PROJECT);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", remote); git(repo, "push", "-q", "origin", "main");
  const add = (rel: string, branch: string) => { const p = join(f.home, rel); git(repo, "worktree", "add", "-q", "-b", branch, p, "main"); return p; };
  const commit = (p: string, file: string) => { writeFileSync(join(p, file), file + "\n"); git(p, "add", "."); git(p, "commit", "-qm", file); };
  const r = () => run(f, {}, { now })!;
  return { f, repo, add, commit, r };
}

test("sibling worktrees: clean + merged or pushed and idle are removed with git worktree remove; unpushed, dirty, in-use and primary checkouts are kept", async () => {
  const s = siblingFixture();
  try {
    const merged = s.add(".floq/projects/wt-merged", "b-merged"); // nothing new: identical to main
    const pushed = s.add(".floq/projects/cockpit-wt-pushed", "b-pushed"); s.commit(pushed, "p.txt"); git(pushed, "push", "-q", "origin", "b-pushed");
    const unpushed = s.add(".floq/projects/markets-unpushed", "b-unpushed"); s.commit(unpushed, "u.txt");
    const dirty = s.add(".floq/projects/" + PROJECT + "/markets-dirty", "b-dirty"); writeFileSync(join(dirty, "wip.txt"), "wip\n");
    const mergedInProject = s.add(".floq/projects/" + PROJECT + "/markets-ui", "b-ui");
    mkdirSync(join(s.f.home, ".floq/projects/markets"), { recursive: true }); git(join(s.f.home, ".floq/projects/markets"), "init", "-q"); // a primary checkout named like one
    const r = (await s.r())!;
    assert.equal(find(r, "wt-merged")!.action, "removed", JSON.stringify(find(r, "wt-merged")));
    assert.equal(existsSync(merged), false);
    assert.equal(find(r, "cockpit-wt-pushed")!.action, "removed"); assert.equal(existsSync(pushed), false);
    assert.equal(find(r, "markets-ui")!.action, "removed"); assert.equal(existsSync(mergedInProject), false);
    const u = find(r, "markets-unpushed")!;
    assert.equal(u.reason, "unpushed"); assert.equal(u.attention, true); assert.equal(existsSync(join(unpushed, "u.txt")), true);
    const d = find(r, "markets-dirty")!;
    assert.equal(d.reason, "unsaved_work"); assert.equal(d.attention, true); assert.equal(existsSync(join(dirty, "wip.txt")), true);
    assert.equal(find(r, ".floq/projects/markets")?.label === ".floq/projects/markets", false, "a primary checkout is not even a candidate");
    assert.equal(r.progress!.sibling!.status, "done");
    assert.equal(r.progress!.sibling!.removed, 3);
    assert.ok(git(s.repo, "worktree", "list").includes("markets-unpushed"));
  } finally { rmSync(s.f.home, { recursive: true, force: true }); }
});

test("sibling worktrees: a preview removes nothing, and one idle less than 7 days is kept", async () => {
  const s = siblingFixture(Date.now());
  try {
    const p = s.add(".floq/projects/wt-fresh", "b-fresh");
    const r = (await s.r())!;
    assert.equal(find(r, "wt-fresh")!.reason, "too_recent");
    assert.equal(existsSync(p), true);
    const later = siblingFixture();
    try {
      const q = later.add(".floq/projects/wt-q", "b-q");
      const dry = (await run(later.f, {}, { now: FUTURE, dryRun: true }))!;
      assert.equal(find(dry, "wt-q")!.action, "would-remove");
      assert.equal(existsSync(q), true);
    } finally { rmSync(later.f.home, { recursive: true, force: true }); }
  } finally { rmSync(s.f.home, { recursive: true, force: true }); }
});

test("sibling worktrees: one a Floq workspace uses is kept; the path rules", () => {
  const base: SiblingCandidate = { category: "sibling", path: ".floq/projects/wt-x", isSymlink: false, sameDevice: true, linked: true, referenced: false, inUse: false, lastActivityMs: 0, git: { uncommittedFiles: 0, unpushed: 0, unmerged: 5, mainRepo: ".floq/projects/p" } };
  assert.equal(decideSibling(base, DEFAULT_CONFIG, FUTURE).action, "remove");
  assert.equal(decideSibling({ ...base, referenced: true }, DEFAULT_CONFIG, FUTURE).reason, "agent_exists");
  assert.equal(decideSibling({ ...base, inUse: undefined }, DEFAULT_CONFIG, FUTURE).reason, "in_use");
  assert.equal(decideSibling({ ...base, linked: false }, DEFAULT_CONFIG, FUTURE).reason, "protected_path");
  assert.equal(decideSibling({ ...base, git: { ...base.git!, unpushed: 2, unmerged: 2 } }, DEFAULT_CONFIG, FUTURE).reason, "unpushed");
  assert.equal(decideSibling({ ...base, git: { ...base.git!, unpushed: null, unmerged: null } }, DEFAULT_CONFIG, FUTURE).reason, "unknown_state");
  assert.equal(decideSibling(base, { ...DEFAULT_CONFIG, siblingDays: 0 }, FUTURE).reason, "disabled");
  for (const ok of [".floq/projects/wt-a", ".floq/projects/cockpit-wt-auto", ".floq/projects/x-wt-y", ".floq/projects/" + PROJECT + "/markets-ui"]) assert.equal(isSiblingWorktreePath(ok), true, ok);
  for (const no of [".floq/projects/" + PROJECT, ".floq/projects/markets", ".floq/projects/a/b/wt-c", "workspace/wt-a", ".floq/projects/../wt-a"]) assert.equal(isSiblingWorktreePath(no), false, no);
  void readFileSync;
});

import { measureUsage, duBytes } from "../src/storageSense/usage.js";

test("usage: results are published folder by folder (not 'Measuring…' until the end), big trees are measured per subfolder, and one stuck folder only makes its own sum partial", async () => {
  const f = fixture();
  try {
    for (const rel of [".floq/projects/a", ".floq/projects/stuck", ".floq/tmp/t", ".gradle/caches"]) mkdirSync(join(f.home, rel), { recursive: true });
    const seen: string[] = []; const snaps: { pending?: string[]; keys: string[] }[] = [];
    const final = await measureUsage(f.home, {
      budgetMs: 10_000, concurrency: 1,
      measure: async (p) => { seen.push(p.replace(f.home, "")); return p.endsWith("stuck") ? { bytes: 10, partial: true } : { bytes: 1000, partial: false }; },
      onProgress: (u) => snaps.push({ pending: u.pending, keys: u.items.map((i) => i.key) }),
    });
    assert.ok(seen.includes("/.floq/projects/a") && seen.includes("/.floq/projects/stuck"), "each project folder on its own");
    assert.ok(snaps.length >= 4);
    assert.ok(snaps[0].pending!.includes("projects") || snaps[0].pending!.includes("temp"), "early snapshots list what is still pending");
    assert.equal(final.pending, undefined);
    const projects = final.items.find((i) => i.key === "projects")!;
    assert.equal(projects.partial, true); assert.equal(projects.bytes, 1010);
    assert.equal(final.items.find((i) => i.key === "temp")!.partial, undefined);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("duBytes accepts a fractional time limit (it used to throw 'timeout out of range')", async () => {
  const r = await duBytes(tmpdir(), 15980.800000000001);
  assert.equal(typeof r.bytes, "number");
});
