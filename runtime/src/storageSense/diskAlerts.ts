/**
 * Disk alerts: a warning when the home's filesystem passes 80 % used, an error at 90 %. Pure decision, so the de-duplication is testable:
 * a level is announced when the disk rises into it, or again on a later day while it is still there, and never twice on the same day.
 */
export const WARN_PERCENT = 80;
export const ERROR_PERCENT = 90;

export type AlertLevel = "none" | "warning" | "error";
export interface AlertState {
  /** Level seen at the last check. */
  level: AlertLevel;
  /** Day (UTC, YYYY-MM-DD) each level was last announced. */
  sent: { warning?: string; error?: string };
}

export const EMPTY_ALERT_STATE: AlertState = { level: "none", sent: {} };
const RANK: Record<AlertLevel, number> = { none: 0, warning: 1, error: 2 };

export function alertLevel(usedPercent: number | null): AlertLevel {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return "none";
  return usedPercent >= ERROR_PERCENT ? "error" : usedPercent >= WARN_PERCENT ? "warning" : "none";
}

export const dayKey = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** What to announce now (or null) and the state to store. A disk that drops below 80 % resets, so the next crossing announces again (once per day). */
export function nextAlert(state: AlertState | null | undefined, usedPercent: number | null, now: number): { notify: { level: "warning" | "error"; title: string; body: string } | null; state: AlertState } {
  const prev: AlertState = state && typeof state === "object" ? { level: state.level ?? "none", sent: { ...(state.sent ?? {}) } } : { level: "none", sent: {} };
  if (usedPercent === null) return { notify: null, state: prev }; // unreadable: change nothing
  const level = alertLevel(usedPercent);
  const next: AlertState = { level, sent: prev.sent };
  if (level === "none") return { notify: null, state: next };
  const today = dayKey(now);
  const rose = RANK[level] > RANK[prev.level];
  const newDay = prev.sent[level] !== today && prev.sent[level] !== undefined;
  const never = prev.sent[level] === undefined;
  if (prev.sent[level] === today || !(rose || newDay || never)) return { notify: null, state: next };
  next.sent = { ...prev.sent, [level]: today };
  const pct = Math.round(usedPercent * 10) / 10;
  return {
    notify: {
      level,
      title: level === "error" ? "Disk almost full" : "Disk filling up",
      body: `Your workspace disk is ${pct}% full. ${level === "error" ? "Agents may start failing to write files. " : ""}Open Storage Sense to see what uses the space and what can be cleaned.`,
    },
    state: next,
  };
}
