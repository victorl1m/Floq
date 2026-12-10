import { definePlugin } from "../sdk.js";
import { CATEGORIES, summarize, trimEntries, type StorageSenseReport } from "../../storageSense/plan.js";
import { nextAlert, type AlertState } from "../../storageSense/diskAlerts.js";
import { dueTrigger, effectiveConfig, nextRunAt, nothingReclaimable, restrictConfig, type LastRunSummary } from "../../storageSense/schedule.js";

const CHECK_MS = 5 * 60_000;
/** A run that claims to still be going after this long is stale (its hard timeout is far shorter): the panel stops showing it. */
const ACTIVITY_MAX_MS = 15 * 60_000;
const FIRST_CHECK_MS = 20_000; // first automatic run soon after the runtime starts, not after a full interval
const MANUAL_BUDGET_MS = 60_000;

export const storageSenseManifest = {
  id: "storage-sense",
  name: "Storage Sense",
  version: "1.0.0",
  apiVersion: 1,
  tier: "core",
  description: "Automatically and safely removes what agents leave behind in your home: merged worktrees, orphan branches, old scratchpads, uploads, temp files, build output, history of ended sessions, package caches over a size cap and leftover worktree folders. Never touches Artifacts, running sessions or unsaved work (commits that are not on a remote are always kept). Warns you when the disk passes 80% and 90%.",
  icon: "IconTrash",
  scope: "user",
  settings: [
    { key: "mode", type: "select", label: "Mode", description: "Clean (default): removes what is safe to remove. Report only: lists it and deletes nothing.", options: [{ value: "clean", label: "Clean automatically" }, { value: "report", label: "Report only" }, { value: "off", label: "Off" }] },
    { key: "worktreeDays", type: "number", label: "Worktrees idle for (days)", description: "Of ended agents, only when clean and merged into the base branch. Default 30, 0 = never." },
    { key: "branchDays", type: "number", label: "Orphan branches idle for (days)", description: "floq/<agent> branches with no agent or worktree, only when merged. Default 30, 0 = never." },
    { key: "scratchpadDays", type: "number", label: "Agent scratchpads of ended sessions (days)", description: "Default 7, 0 = never." },
    { key: "buildDays", type: "number", label: "Build output unused for (days)", description: "Folders marked with a CACHEDIR.TAG, such as Rust target/, in projects and workspaces. They are rebuilt on the next build. Default 14, 0 = never." },
    { key: "attachmentDays", type: "number", label: "Uploaded attachments (days)", description: "Default 60, 0 = never." },
    { key: "tmpDays", type: "number", label: "Other temp files (days)", description: "Entries in your persistent /tmp that nothing is using. Default 3, 0 = never." },
    { key: "historyDays", type: "number", label: "History of sessions not running (days)", description: "Codex session folders and Claude Code transcripts of sessions that are not running or sleeping, idle this long. A removed session can no longer be resumed. Default 60, 0 = never." },
    { key: "checkpointDays", type: "number", label: "Old checkpoints (days)", description: "Superseded checkpoint generations, and checkpoints of sessions that no longer exist. The newest checkpoint of an existing session is always kept. Default 30, 0 = never." },
    { key: "cacheMaxMB", type: "number", label: "Package caches size cap (MB)", description: "npm, npx and pip caches together. Emptied (they refill on demand) only when over this size and not in use. Default 2048, 0 = never." },
    { key: "orphanDays", type: "number", label: "Leftover worktree folders (days)", description: "Folders in .floq/worktrees that git no longer lists, idle this long. Kept (and reported) when they hold commits that are not on a remote or uncommitted files. Also runs git worktree prune. Default 14, 0 = never." },
    { key: "siblingDays", type: "number", label: "Sibling git worktrees idle for (days)", description: "Linked git worktrees beside your checkouts (wt-*, *-wt-*, markets-*, cockpit-wt-*) that no Floq agent uses: removed with git worktree remove only when clean and every commit is pushed or merged; otherwise kept and flagged. Default 7, 0 = never." },
    { key: "gradleDays", type: "number", label: "Gradle caches idle for (days)", description: "Older generations of ~/.gradle caches, daemon logs and wrapper distributions (the newest of each is kept; the dependency store is left to Gradle). Default 30, 0 = never." },
    { key: "diskAlerts", type: "boolean", label: "Warn me when the disk is nearly full", description: "A warning at 80% used and an error at 90%, at most once a day each. Default on." },
    { key: "notify", type: "boolean", label: "Notify me after cleanups", description: "Send a notification when a run removes something or keeps something that needs your attention. Default off; the footer button always shows the last report." },
    { key: "lowSpacePercent", type: "number", label: "Also clean when free space is below (%)", description: "Checked every 5 minutes, at most one extra run per hour, and not repeated when the last complete run found nothing to remove (the disk may be shared with others). Default 15, 0 = never." },
  ],
  // No sidebar view: the app shows Storage Sense as a footer button next to memory usage.
  contributes: { routes: true },
};

const timers = new Set<ReturnType<typeof setTimeout>>();

const HISTORY_MAX = 20;
const ANALYSIS_STALE_MS = 30 * 60_000;
const USAGE_BUDGET_MS = 45_000;
const FOLDERS_BUDGET_MS = 40_000;

export interface HistoryItem { at: string; trigger: StorageSenseReport["trigger"]; dryRun: boolean; status: "ok" | "partial" | "failed" | "error"; durationMs: number; scanned: number; removed: number; failed: number; freedBytes: number; freeBefore: number | null; freeAfter: number | null; error?: string }
interface Activity { kind: "clean" | "preview" | "scan"; trigger: StorageSenseReport["trigger"]; startedAt: number; progress?: StorageSenseReport["progress"] }

const shortError = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 240);

export default definePlugin({
  manifest: storageSenseManifest,
  stop() { for (const t of timers) clearTimeout(t); timers.clear(); },
  start(ctx) {
    const activity = new Map<string, Activity>();
    const analyzing = new Map<string, Promise<void>>();
    const scannedAt = new Map<string, number>(); // when this process last scanned a user; stops a scan loop when a scan yields nothing storable

    // Scheduler state (last attempt, last run, alert days) is kept in memory as well as in the store: if the store ever fails to give back
    // what was written, the process still never repeats a run or an alert within its own lifetime.
    const mem = new Map<string, unknown>();
    const readKv = async (userId: string, key: string): Promise<unknown> => {
      const stored = await ctx.kv.get(userId, key);
      const mirrored = mem.get(userId + "\0" + key);
      return stored === undefined || stored === null ? mirrored : stored;
    };
    const writeKv = async (userId: string, key: string, value: unknown): Promise<void> => {
      mem.set(userId + "\0" + key, value);
      await ctx.kv.set(userId, key, value);
    };
    const history = async (userId: string): Promise<HistoryItem[]> => { const h = await ctx.kv.get(userId, "history"); return Array.isArray(h) ? (h as HistoryItem[]) : []; };
    const addHistory = async (userId: string, item: HistoryItem): Promise<void> => { await ctx.kv.set(userId, "history", [item, ...(await history(userId))].slice(0, HISTORY_MAX)); };

    /**
     * One run, start to finish, always leaving a trace: a log line when it starts and when it ends, a history entry (ok, partial or
     * the error text), the report of the last real run, and for previews the analysis the popover shows. Nothing here can end without
     * storing something the UI can show; the old code stored only a successful run, so a failing or hanging run was invisible.
     */
    const runFor = async (userId: string, trigger: StorageSenseReport["trigger"], opts: { dryRun?: boolean; categories?: string[] } = {}): Promise<StorageSenseReport | null> => {
      const { mode, config } = effectiveConfig(await ctx.settings.get(userId));
      if (mode === "off" && trigger !== "manual") return null;
      const dryRun = opts.dryRun ?? mode !== "clean";
      const startedAt = Date.now();
      if (activity.has(userId)) return null;
      activity.set(userId, { kind: dryRun ? "preview" : "clean", trigger, startedAt });
      ctx.log.info("storage sense run started", { trigger, dryRun, mode });
      ctx.events.publish(userId, "report", { running: true });
      const freeBefore = await ctx.storageSense.freePercent(userId).catch(() => null);
      try {
        if (trigger !== "manual") {
          await writeKv(userId, "lastAttemptAt", startedAt);
          if ((await ctx.kv.get(userId, "lastAttemptAt")) !== startedAt) ctx.log.error("storage sense state is not persisting; falling back to memory until restart", { key: "lastAttemptAt" });
        }
        const report = await ctx.storageSense.run(userId, restrictConfig(config, opts.categories), {
          dryRun, trigger, budgetMs: trigger === "manual" ? MANUAL_BUDGET_MS : undefined,
          onProgress: (progress) => { const a = activity.get(userId); if (a) { a.progress = progress; ctx.events.publish(userId, "report", { running: true }); } },
        });
        if (!report) {
          ctx.log.info("storage sense run skipped", { trigger, reason: "home asleep or a run is already in progress" });
          return null;
        }
        const freeAfter = await ctx.storageSense.freePercent(userId).catch(() => null);
        const stored = { ...report, entries: trimEntries(report.entries, 120) };
        // A preview is the analysis (what could be reclaimed); it never counts as the daily run, so pressing Preview cannot postpone cleaning.
        if (dryRun) await ctx.kv.set(userId, "analysis", { at: report.at, report: stored });
        if (!dryRun || trigger !== "manual") {
          // An automatic run counts as the daily run even when it only previewed (mode "report") or stopped at its time budget (partial):
          // the next one is due tomorrow, not in five minutes.
          await writeKv(userId, "lastRunAt", Date.parse(report.at)); await ctx.kv.set(userId, "report", stored);
          if (!dryRun) await writeKv(userId, "lastResult", { at: Date.parse(report.at), partial: report.partial, removed: report.counts.removed, failed: report.counts.failed } satisfies LastRunSummary);
        }
        await ctx.kv.set(userId, "lastError", null);
        await addHistory(userId, { at: report.at, trigger, dryRun, status: report.counts.failed ? "failed" : report.partial ? "partial" : "ok", durationMs: report.durationMs, scanned: report.scanned ?? report.entries.length, removed: report.counts.removed, failed: report.counts.failed, freedBytes: report.freedBytes, freeBefore: report.freePercentBefore ?? freeBefore, freeAfter });
        const note = !dryRun && (await ctx.settings.get(userId)).notify === true ? summarize(report) : null; // notifications are opt-in
        if (note) await ctx.storageSense.notify(userId, note).catch((e) => ctx.log.warn("notify failed", { error: String(e).slice(0, 120) }));
        ctx.log.info("storage sense run finished", { trigger, dryRun, scanned: report.scanned ?? report.entries.length, removed: report.counts.removed, kept: report.counts.kept, failed: report.counts.failed, freedBytes: report.freedBytes, durationMs: report.durationMs, partial: report.partial, freeBefore, freeAfter });
        return report;
      } catch (error) {
        const message = shortError(error);
        ctx.log.error("storage sense run failed", { trigger, dryRun, error: message, durationMs: Date.now() - startedAt });
        await ctx.kv.set(userId, "lastError", { at: new Date().toISOString(), trigger, message }).catch(() => undefined);
        await addHistory(userId, { at: new Date(startedAt).toISOString(), trigger, dryRun, status: "error", durationMs: Date.now() - startedAt, scanned: 0, removed: 0, failed: 0, freedBytes: 0, freeBefore, freeAfter: null, error: message }).catch(() => undefined);
        throw error;
      } finally {
        activity.delete(userId);
        ctx.events.publish(userId, "report", { at: new Date().toISOString() });
      }
    };

    /** Preview and size measurement in the background, stored for the popover. Needs an awake home; a locked home keeps its last analysis. */
    const analyze = (userId: string): Promise<void> => {
      const running = analyzing.get(userId);
      if (running) return running;
      scannedAt.set(userId, Date.now());
      const job = (async () => {
        ctx.log.info("storage sense scan started", {});
        let usageWrites: Promise<unknown> = Promise.resolve(); // partial results are written in order and never after the final one
        const [usage, folders] = await Promise.all([
          ctx.storageSense.measureUsage?.(userId, USAGE_BUDGET_MS, (partial) => { usageWrites = usageWrites.then(() => ctx.kv.set(userId, "usage", partial)).then(() => ctx.events.publish(userId, "report", { running: true })).catch(() => undefined); }).catch((e) => { ctx.log.warn("storage sense usage failed", { error: shortError(e) }); return null; }) ?? Promise.resolve(null),
          ctx.storageSense.topFolders?.(userId, FOLDERS_BUDGET_MS).catch((e) => { ctx.log.warn("storage sense folders failed", { error: shortError(e) }); return null; }) ?? Promise.resolve(null),
          runFor(userId, "manual", { dryRun: true }).catch(() => null),
        ]);
        await usageWrites;
        if (usage) await ctx.kv.set(userId, "usage", usage);
        if (folders) await ctx.kv.set(userId, "folders", folders);
        ctx.log.info("storage sense scan finished", { items: usage?.items.length ?? 0, totalBytes: usage?.totalBytes ?? 0, durationMs: usage?.durationMs ?? 0 });
      })().catch((e) => ctx.log.warn("storage sense scan failed", { error: shortError(e) })).finally(() => { analyzing.delete(userId); ctx.events.publish(userId, "report", { at: new Date().toISOString() }); });
      analyzing.set(userId, job);
      return job;
    };

    ctx.routes.get("/state", async ({ userId }) => {
      const settings = await ctx.settings.get(userId);
      const { mode, config } = effectiveConfig(settings);
      const awake = ctx.storageSense.awakeUserIds().includes(userId);
      const [disk, free, lastRunAt, report, analysis, usage, lastError, hist, folders] = await Promise.all([
        awake ? (ctx.storageSense.disk?.(userId) ?? Promise.resolve(null)).catch(() => null) : Promise.resolve(null),
        awake ? ctx.storageSense.freePercent(userId).catch(() => null) : Promise.resolve(null),
        readKv(userId, "lastRunAt"), ctx.kv.get(userId, "report"), ctx.kv.get(userId, "analysis"), ctx.kv.get(userId, "usage"), ctx.kv.get(userId, "lastError"), history(userId), ctx.kv.get(userId, "folders"),
      ]) as [{ totalBytes: number; freeBytes: number } | null, number | null, number | null | undefined, StorageSenseReport | null | undefined, { at: string; report: StorageSenseReport } | null | undefined, { at: number } | null | undefined, unknown, HistoryItem[], unknown];
      // Keep the analysis fresh without the user asking: first open, or older than half an hour, in the background.
      const analysisAt = analysis ? Date.parse(analysis.at) : 0;
      const usageAt = usage?.at ?? 0;
      const lastScan = Math.max(scannedAt.get(userId) ?? 0, Math.min(analysisAt, usageAt || analysisAt));
      if (awake && !activity.has(userId) && !analyzing.has(userId) && Date.now() - lastScan > ANALYSIS_STALE_MS) void analyze(userId);
      const current = activity.get(userId);
      const running = current && Date.now() - current.startedAt < ACTIVITY_MAX_MS ? current : analyzing.has(userId) ? { kind: "scan" as const, trigger: "manual" as const, startedAt: Date.now(), progress: undefined } : null;
      const last = (await readKv(userId, "lastResult")) as LastRunSummary | null | undefined;
      const lastRun = typeof lastRunAt === "number" ? lastRunAt : null;
      return {
        mode, config, awake, freePercent: free, disk,
        lastRunAt: lastRun, nextRunAt: nextRunAt({ now: Date.now(), mode, lastRunAt: lastRun }),
        report: report ?? null, analysis: analysis ?? null, usage: usage ?? null, history: hist, lastError: lastError ?? null, activity: running, folders: folders ?? null,
        lowSpace: free !== null && config.lowSpacePercent > 0 && free < Math.max(config.lowSpacePercent, 15),
        // The disk is low but a complete run found nothing of this user's to remove: the space is held by others (shared host disk) or by protected data.
        lowSpaceUnfixable: nothingReclaimable(last),
      };
    });

    // "Run now": a preview unless the body says dryRun:false (the UI asks for confirmation first; a confirmed click is consent).
    // An optional `categories` list limits a cleaning to what the user ticked.
    ctx.routes.post("/run", async ({ userId, body }) => {
      if (!ctx.storageSense.awakeUserIds().includes(userId)) throw ctx.httpError(409, "home_asleep", "Your workspace is asleep or locked; Storage Sense runs while it is awake");
      const b = (body && typeof body === "object" ? body : {}) as { dryRun?: unknown; categories?: unknown };
      const categories = Array.isArray(b.categories) ? b.categories.filter((c): c is string => typeof c === "string" && (CATEGORIES as readonly string[]).includes(c)) : undefined;
      const dryRun = b.dryRun !== false;
      if (dryRun) { await analyze(userId); const a = (await ctx.kv.get(userId, "analysis")) as { report: StorageSenseReport } | null; if (!a) throw ctx.httpError(409, "already_running", "A cleanup is already running"); return a.report; }
      const report = await runFor(userId, "manual", { dryRun: false, categories }).catch((e) => { throw ctx.httpError(500, "run_failed", shortError(e)); });
      if (!report) throw ctx.httpError(409, "already_running", "A cleanup is already running");
      void analyze(userId); // refresh what is left to reclaim and the sizes
      return report;
    });

    // Rescan in the background and return at once; the popover follows the "report" event.
    ctx.routes.post("/scan", async ({ userId }) => {
      if (!ctx.storageSense.awakeUserIds().includes(userId)) throw ctx.httpError(409, "home_asleep", "Your workspace is asleep or locked; Storage Sense runs while it is awake");
      void analyze(userId);
      return { started: true };
    });

    /** Warning at 80 % used, error at 90 %; each at most once per day (see diskAlerts.ts). Never wakes a sleeping home. */
    const checkDiskAlerts = async (userId: string): Promise<void> => {
      if ((await ctx.settings.get(userId)).diskAlerts === false) return;
      const free = await ctx.storageSense.freePercent(userId).catch(() => null);
      const used = free === null ? null : Math.round((100 - free) * 10) / 10;
      const prev = (await readKv(userId, "alerts")) as AlertState | null | undefined;
      const { notify, state } = nextAlert(prev, used, Date.now());
      // Store first, then announce: a crash between the two loses one alert instead of repeating it every check.
      await writeKv(userId, "alerts", state);
      if (notify) {
        try { await ctx.storageSense.notify(userId, notify); ctx.log.info("storage sense disk alert", { level: notify.level, usedPercent: used }); }
        catch (e) { ctx.log.warn("disk alert notify failed", { error: shortError(e) }); await writeKv(userId, "alerts", { ...state, sent: prev?.sent ?? {} }); } // not delivered: try again at the next check
      }
    };

    // Daily per awake shard, plus the low-space trigger. Never wakes a sleeping home. One user at a time; runs never overlap.
    // Checked every few minutes (a shard that wakes up is picked up quickly) and once shortly after start.
    const sweep = async (): Promise<void> => {
      const awake = new Set(ctx.storageSense.awakeUserIds());
      const users = await ctx.enabledUserIds();
      ctx.log.debug?.("storage sense check", { enabled: users.length, awake: users.filter((u) => awake.has(u)).length });
      for (const userId of users) {
        if (!awake.has(userId)) continue;
        try {
          await checkDiskAlerts(userId).catch((e) => ctx.log.warn("storage sense disk alert failed", { error: shortError(e) }));
          const { mode, config } = effectiveConfig(await ctx.settings.get(userId));
          if (mode === "off") continue;
          const lastRunAt = (await readKv(userId, "lastRunAt")) as number | null | undefined;
          const lastAttemptAt = (await readKv(userId, "lastAttemptAt")) as number | null | undefined;
          const last = (await readKv(userId, "lastResult")) as LastRunSummary | null | undefined;
          const free = await ctx.storageSense.freePercent(userId).catch(() => null);
          const trigger = dueTrigger({ now: Date.now(), lastRunAt: typeof lastRunAt === "number" ? lastRunAt : null, lastAttemptAt: typeof lastAttemptAt === "number" ? lastAttemptAt : null, freePercent: free, lowSpacePercent: config.lowSpacePercent, last: last ?? null });
          if (trigger) await runFor(userId, trigger).catch(() => undefined); // already logged and stored by runFor
        } catch (error) {
          ctx.log.warn("scheduled storage sense failed", { error: shortError(error) });
        }
        await new Promise<void>((r) => setImmediate(r));
      }
    };
    ctx.schedule(CHECK_MS, sweep);
    const first = setTimeout(() => { timers.delete(first); void sweep().catch((e) => ctx.log.warn("storage sense first check failed", { error: String(e).slice(0, 120) })); }, FIRST_CHECK_MS);
    first.unref?.();
    timers.add(first);
  },
});
