// Renders the Storage Sense storage manager from fixture states (the shape GET /state returns), in a popover-like frame.
import React from "react";
import ReactDOM from "react-dom/client";
import "@/index.css";
import "./font-shim";
import { StorageSenseView, type Report, type StorageSenseState } from "@/plugins/storage-sense/view";

const GB = 1024 ** 3, MB = 1024 ** 2;
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const report = (dryRun: boolean, agoMs: number): Report => ({
  at: iso(agoMs), dryRun, trigger: dryRun ? "manual" : "schedule", durationMs: 4200, partial: false, freedBytes: dryRun ? 0 : 2.4 * GB, scanned: 31,
  byCategory: { worktree: { count: 3, bytes: 6.1 * GB }, history: { count: 9, bytes: 5.2 * GB }, build: { count: 2, bytes: 3.3 * GB }, pkgcache: { count: 2, bytes: 3.1 * GB }, scratchpad: { count: 5, bytes: 820 * MB }, attachment: { count: 4, bytes: 140 * MB } },
  counts: { removed: 14, kept: 17, failed: 0, attention: 1 },
  entries: [
    { category: "worktree", label: ".floq/worktrees/3f2a…", action: "would-remove", reason: "eligible", detail: "Merged into main, clean, idle 41 days", bytes: 2.4 * GB },
    { category: "worktree", label: ".floq/worktrees/9b1c…", action: "kept", reason: "unsaved_work", detail: "Has uncommitted changes", attention: true },
    { category: "orphan", label: ".floq/worktrees/c0de…", action: "kept", reason: "unpushed", detail: "Has unsaved work: 2 commit(s) on its floq branch are not on any remote", attention: true, bytes: 310 * MB },
    { category: "build", label: ".floq/projects/p1/target", action: "would-remove", reason: "eligible", detail: "Cargo build output unused for 20 days", bytes: 3 * GB },
  ],
});
const base: StorageSenseState = {
  mode: "clean", awake: true, freePercent: 11.8, disk: { totalBytes: 250 * GB, freeBytes: 29.5 * GB }, lastRunAt: now - 5 * 3600_000, nextRunAt: now + 19 * 3600_000,
  report: report(false, 5 * 3600_000), analysis: { at: iso(12 * 60_000), report: report(true, 12 * 60_000) },
  usage: { at: now - 12 * 60_000, totalBytes: 150 * GB, items: [
    { key: "projects", label: "Projects and checkouts", bytes: 61 * GB, protected: true },
    { key: "worktrees", label: "Agent worktrees", bytes: 38 * GB, protected: false },
    { key: "caches", label: "Caches and package stores", bytes: 21 * GB, protected: true },
    { key: "transcripts", label: "Transcripts and agent history", bytes: 12.4 * GB, protected: true },
    { key: "artifacts", label: "Artifacts", bytes: 9.2 * GB, protected: true },
    { key: "scratchpads", label: "Agent scratchpads", bytes: 3.1 * GB, protected: false },
    { key: "uploads", label: "Uploaded attachments", bytes: 640 * MB, protected: false },
  ] },
  history: [
    { at: iso(5 * 3600_000), trigger: "schedule", dryRun: false, status: "ok", durationMs: 4200, scanned: 31, removed: 14, failed: 0, freedBytes: 2.4 * GB, freeBefore: 11.2, freeAfter: 11.8 },
    { at: iso(29 * 3600_000), trigger: "schedule", dryRun: false, status: "ok", durationMs: 3900, scanned: 28, removed: 3, failed: 0, freedBytes: 410 * MB, freeBefore: 12, freeAfter: 12.1 },
    { at: iso(53 * 3600_000), trigger: "low-space", dryRun: false, status: "partial", durationMs: 90000, scanned: 40, removed: 6, failed: 1, freedBytes: 1.1 * GB, freeBefore: 12.4, freeAfter: 12.9 },
  ],
  config: { worktreeDays: 30, branchDays: 30, scratchpadDays: 7, buildDays: 14, attachmentDays: 60, tmpDays: 3, historyDays: 60, checkpointDays: 30, cacheMaxMB: 2048, orphanDays: 0, siblingDays: 7, gradleDays: 30, lowSpacePercent: 15 },
  folders: { at: now - 12 * 60_000, partial: false, unreadable: 0, durationMs: 21000, entries: [
    { label: "~/.floq/projects", path: ".floq/projects", bytes: 61 * GB, root: "home" },
    { label: "~/.floq/worktrees", path: ".floq/worktrees", bytes: 38 * GB, root: "home" },
    { label: "~/.cache/ms-playwright", path: ".cache/ms-playwright", bytes: 6.4 * GB, root: "home" },
    { label: "~/.floq/codex", path: ".floq/codex", bytes: 6.9 * GB, root: "home" },
    { label: "~/.claude/projects", path: ".claude/projects", bytes: 3.4 * GB, root: "home" },
    { label: "~/.npm/_cacache", path: ".npm/_cacache", bytes: 3.3 * GB, root: "home" },
    { label: "/tmp/skills-4f9a2c", path: ".floq/tmp/skills-4f9a2c", bytes: 680 * MB, root: "tmp" },
    { label: "/tmp/robolectric-nativeruntime", path: ".floq/tmp/robolectric-nativeruntime", bytes: 640 * MB, root: "tmp" },
    { label: "~/.floq/checkpoints", path: ".floq/checkpoints", bytes: 1.7 * GB, root: "home" },
    { label: "~/.npm/_npx", path: ".npm/_npx", bytes: 1.2 * GB, root: "home" },
  ].sort((a, b) => b.bytes - a.bytes) },
  lastError: null, activity: null, lowSpace: true,
};
const cases: Record<string, StorageSenseState> = {
  rich: base,
  healthy: { ...base, freePercent: 62, disk: { totalBytes: 250 * GB, freeBytes: 155 * GB }, lowSpace: false },
  nothing: { ...base, lowSpace: false, analysis: { at: iso(60_000), report: { ...report(true, 60_000), byCategory: {}, counts: { removed: 0, kept: 9, failed: 0, attention: 0 }, entries: [] } } },
  error: { ...base, lowSpace: false, lastRunAt: null, report: null, nextRunAt: now + 40 * 60_000, lastError: { at: iso(14 * 60_000), trigger: "schedule", message: "Storage Sense stopped after 150 s without finishing (a git command or the filesystem is not responding)" }, history: [{ at: iso(14 * 60_000), trigger: "schedule", dryRun: false, status: "error", durationMs: 150000, scanned: 0, removed: 0, failed: 0, freedBytes: 0, freeBefore: 19.8, freeAfter: null, error: "Storage Sense stopped after 150 s without finishing (a git command or the filesystem is not responding)" }] },
  partial: { ...base, folders: { ...base.folders!, partial: true, unreadable: 2 } },
  runningCleaning: { ...base, activity: { kind: "clean", trigger: "schedule", startedAt: now - 40_000, progress: { tmp: { status: "done", scanned: 12, removed: 5, kept: 7, bytes: 2.5 * GB, ms: 8000 }, checkpoint: { status: "done", scanned: 40, removed: 30, kept: 10, bytes: 2.3 * GB, ms: 6000 } } }, usage: { at: now, totalBytes: 9 * GB, pending: ["projects", "caches"], items: [{ key: "transcripts", label: "Transcripts and agent history", bytes: 4.3 * GB, protected: false }, { key: "projects", label: "Projects and checkouts", bytes: 4.7 * GB, protected: true, partial: true }, { key: "caches", label: "Caches and package stores", bytes: 0, protected: false, partial: true }] } },
  // a stale activity (the run ended long ago without clearing it) must not keep the panel on "Cleaning…"
  staleActivity: { ...base, activity: { kind: "clean", trigger: "schedule", startedAt: now - 3 * 3600_000 } },
  partialRun: { ...base, lowSpace: true, lowSpaceUnfixable: true, report: { ...report(false, 20 * 60_000), partial: true, freedBytes: 2.5 * GB, progress: { tmp: { status: "done", scanned: 12, removed: 5, kept: 7, bytes: 2.5 * GB, ms: 8000 }, checkpoint: { status: "partial", scanned: 40, removed: 30, kept: 10, bytes: 2.3 * GB, ms: 20000 }, sibling: { status: "timeout", scanned: 0, removed: 0, kept: 0, bytes: 0, ms: 60000 }, gradle: { status: "skipped", scanned: 0, removed: 0, kept: 0, bytes: 0, ms: 0 }, build: { status: "off", scanned: 0, removed: 0, kept: 0, bytes: 0, ms: 0 } } } },
  failedOnly: { ...base, lowSpace: false, report: null, lastRunAt: null, history: [{ at: iso(14 * 60_000), trigger: "schedule", dryRun: false, status: "partial", durationMs: 90000, scanned: 16, removed: 0, failed: 0, freedBytes: 0, freeBefore: 5.5, freeAfter: 5.4 }] },
  running: { ...base, activity: { kind: "scan", trigger: "manual", startedAt: now - 8000 } },
  asleep: { ...base, awake: false, freePercent: null, disk: null, lowSpace: false },
  fresh: { ...base, lowSpace: false, freePercent: 19.8, disk: { totalBytes: 250 * GB, freeBytes: 49.5 * GB }, report: null, lastRunAt: null, analysis: null, usage: null, history: [], nextRunAt: now },
};
const params = new URLSearchParams(location.search);
const key = params.get("case") ?? "rich";
(window as unknown as { __cleaned: string[][] }).__cleaned = [];
(window as unknown as { __scans: number }).__scans = 0;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ padding: 16 }}>
    <div className="w-[440px] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md" data-testid="frame">
      <StorageSenseView state={cases[key]} busy={null} expanded={params.get("expanded") === "1"} now={now}
        onScan={() => { (window as unknown as { __scans: number }).__scans++; }}
        onClean={(c) => { (window as unknown as { __cleaned: string[][] }).__cleaned.push(c); }} />
    </div>
  </div>,
);
