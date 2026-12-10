import { CATEGORIES, DAY_MS, DEFAULT_CONFIG, type Category, type StorageSenseConfig } from "./plan.js";

export type Mode = "off" | "report" | "clean";
export const HOUR_MS = 3600 * 1000;

function days(v: unknown, dflt: number, max = 3650): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return dflt;
  return Math.min(Math.max(Math.floor(v), 0), max);
}

export const CATEGORY_KEY: Record<Category, keyof StorageSenseConfig> = { worktree: "worktreeDays", branch: "branchDays", scratchpad: "scratchpadDays", build: "buildDays", attachment: "attachmentDays", tmp: "tmpDays", history: "historyDays", checkpoint: "checkpointDays", pkgcache: "cacheMaxMB", orphan: "orphanDays", sibling: "siblingDays", gradle: "gradleDays" };

/** The config with every category outside `only` switched off (0 days). A category that is already off stays off. */
export function restrictConfig(config: StorageSenseConfig, only: readonly string[] | undefined): StorageSenseConfig {
  if (!only) return config;
  const next = { ...config };
  for (const c of CATEGORIES) if (!only.includes(c)) (next as Record<string, number>)[CATEGORY_KEY[c]] = 0;
  return next;
}

/** When the next automatic run is due; null when automatic runs are off. */
export function nextRunAt(input: { now: number; mode: Mode; lastRunAt: number | null }): number | null {
  if (input.mode === "off") return null;
  return input.lastRunAt === null ? input.now : Math.max(input.now, input.lastRunAt + DAY_MS);
}

/** Saved plugin settings -> an effective, clamped config. Unset or invalid values fall back to the defaults; 0 turns a category off. */
export function effectiveConfig(settings: Record<string, unknown>): { mode: Mode; config: StorageSenseConfig } {
  const mode: Mode = settings.mode === "off" || settings.mode === "clean" || settings.mode === "report" ? settings.mode : settings.mode === undefined ? "clean" : "report"; // unset = clean (every category has strict keep rules); a garbled value only reports
  return {
    mode,
    config: {
      worktreeDays: days(settings.worktreeDays, DEFAULT_CONFIG.worktreeDays),
      branchDays: days(settings.branchDays, DEFAULT_CONFIG.branchDays),
      scratchpadDays: days(settings.scratchpadDays, DEFAULT_CONFIG.scratchpadDays),
      buildDays: days(settings.buildDays, DEFAULT_CONFIG.buildDays),
      attachmentDays: days(settings.attachmentDays, DEFAULT_CONFIG.attachmentDays),
      tmpDays: days(settings.tmpDays, DEFAULT_CONFIG.tmpDays),
      historyDays: days(settings.historyDays, DEFAULT_CONFIG.historyDays),
      checkpointDays: days(settings.checkpointDays, DEFAULT_CONFIG.checkpointDays),
      cacheMaxMB: days(settings.cacheMaxMB, DEFAULT_CONFIG.cacheMaxMB, 10_000_000),
      orphanDays: days(settings.orphanDays, DEFAULT_CONFIG.orphanDays),
      siblingDays: days(settings.siblingDays, DEFAULT_CONFIG.siblingDays),
      gradleDays: days(settings.gradleDays, DEFAULT_CONFIG.gradleDays),
      lowSpacePercent: days(settings.lowSpacePercent, DEFAULT_CONFIG.lowSpacePercent, 90),
    },
  };
}

/**
 * Which trigger (if any) is due: a daily run, or an extra run when free space is below the threshold (at most hourly, so a full
 * disk that cleanup cannot fix does not make it loop). Like Windows Storage Sense, whose cadence is "daily" or "when disk space is low".
 */
export function dueTrigger(input: { now: number; lastRunAt: number | null; freePercent: number | null; lowSpacePercent: number; /** Last start of an automatic run, successful or not: a failing run is retried at most hourly. */ lastAttemptAt?: number | null; /** The last finished cleaning run: when it was complete and found nothing to remove, a low disk is not something this user can fix, so low-space does not rerun until the daily run. */ last?: LastRunSummary | null }): "schedule" | "low-space" | null {
  if (input.lastAttemptAt != null && input.now - input.lastAttemptAt < HOUR_MS) return null;
  const since = input.lastRunAt === null ? Infinity : input.now - input.lastRunAt;
  if (since >= DAY_MS) return "schedule";
  if (input.lowSpacePercent > 0 && input.freePercent !== null && input.freePercent < input.lowSpacePercent && since >= HOUR_MS && !nothingReclaimable(input.last)) return "low-space";
  return null;
}

/** What the scheduler needs to remember about the last finished cleaning run. */
export interface LastRunSummary { at: number; partial: boolean; removed: number; failed: number }

/** A complete run that removed nothing and failed at nothing: the user's own reclaimable set is empty (the host disk may still be full, shared with others). */
export function nothingReclaimable(last: LastRunSummary | null | undefined): boolean {
  return Boolean(last && !last.partial && last.removed === 0 && last.failed === 0);
}
