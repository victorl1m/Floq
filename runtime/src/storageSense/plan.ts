/**
 * Storage Sense: pure selection rules. Candidates (facts gathered elsewhere) in, decisions (remove | keep + reason) out.
 * Nothing here touches the disk, git or the clock, so every safety rule is unit-testable. The executor re-verifies the
 * facts right before acting; this module only decides what is *eligible*.
 *
 * A category threshold of 0 days switches that category off. Anything not positively proven safe is kept.
 */

export const DAY_MS = 24 * 3600 * 1000;

export type Category = "worktree" | "branch" | "scratchpad" | "attachment" | "tmp" | "build" | "history" | "checkpoint" | "pkgcache" | "orphan" | "sibling" | "gradle";
export const CATEGORIES: readonly Category[] = ["worktree", "branch", "scratchpad", "attachment", "tmp", "build", "history", "checkpoint", "pkgcache", "orphan", "sibling", "gradle"];

export interface StorageSenseConfig {
  /** Days of inactivity before an ended agent's clean, merged worktree is removed. */
  worktreeDays: number;
  /** Days before a merged orphan floq/<agentId> branch is deleted. */
  branchDays: number;
  /** Days before the scratchpad / task output of an ended session is removed. */
  scratchpadDays: number;
  /** Days a build-output folder (marked with a CACHEDIR.TAG, e.g. Rust target/) may sit unused before it is removed; it is rebuilt on the next build. */
  buildDays: number;
  /** Days before an upload under .floq/attachments is removed. */
  attachmentDays: number;
  /** Days before other stale entries directly under the persistent /tmp are removed. */
  tmpDays: number;
  /** Days before the saved history of an agent session that is not running or sleeping is removed (Codex session folders, Claude Code transcripts). 0 = never. */
  historyDays: number;
  /** Days before superseded checkpoint generations, and checkpoints of sessions that no longer exist, are removed. The newest generation of an existing session is always kept. 0 = never. */
  checkpointDays: number;
  /** Size cap in MB for the package caches together (npm, npx, pip); they are emptied when over it and not in use. 0 = never. */
  cacheMaxMB: number;
  /** Days before a leftover folder in .floq/worktrees that git no longer knows is removed (never with commits that are not on a remote). 0 = never. */
  orphanDays: number;
  /** Days a linked git worktree beside the project checkouts (wt-*, *-wt-*, markets-*) must sit idle before it is removed, when it is clean and its commits are merged or pushed. 0 = never. */
  siblingDays: number;
  /** Days before superseded Gradle cache generations, old daemon folders and old wrapper distributions are removed (the newest of each kind is kept). 0 = never. */
  gradleDays: number;
  /** Run an extra cleanup when the home's free space drops below this percentage (0 = never). */
  lowSpacePercent: number;
}

export const DEFAULT_CONFIG: StorageSenseConfig = { worktreeDays: 30, branchDays: 30, scratchpadDays: 7, buildDays: 14, attachmentDays: 60, tmpDays: 3, historyDays: 60, checkpointDays: 30, cacheMaxMB: 2048, orphanDays: 14, siblingDays: 7, gradleDays: 30, lowSpacePercent: 15 };

export type ReasonCode =
  | "eligible"
  | "disabled"
  | "too_recent"
  | "agent_live"
  | "agent_exists"
  | "unsaved_work"
  | "not_merged"
  | "unknown_state"
  | "symlink"
  | "other_device"
  | "walk_incomplete"
  | "lock_file"
  | "protected_path"
  | "checked_out"
  | "in_use"
  | "under_cap"
  | "unpushed"
  | "unverifiable"
  | "newest_kept"
  | "deferred";

export interface Decision<T = unknown> {
  category: Category;
  /** Display label: path relative to the home, or the branch name. */
  label: string;
  action: "remove" | "keep";
  reason: ReasonCode;
  /** Human sentence for the report. */
  detail: string;
  /** Anything that is kept because the user may still need it ("has unsaved work"): worth a notification. */
  attention: boolean;
  bytes?: number;
  item: T;
}

export interface WorktreeCandidate {
  category: "worktree";
  workspaceId: string;
  projectId: string;
  /** Home-relative path. */
  path: string;
  /** Sessions attached to the workspace that are running, starting or sleeping (they can be resumed or are working). */
  activeSessions: number;
  /** Newest sign of activity: sessions' last activity, the workspace row, the directory. */
  lastActivityMs: number;
  /** Null when git could not be inspected. */
  git: { uncommittedFiles: number; /** Commits whose patch is not in the base branch (git cherry '+'). null: no base to compare with. */ unmergedPatches: number | null; missing: boolean } | null;
}

export interface BranchCandidate {
  category: "branch";
  projectId: string;
  branch: string;
  /** The agent id embedded in floq/<id>. */
  agentId: string;
  /** A session row (any state) with this id still exists. */
  sessionExists: boolean;
  checkedOutSomewhere: boolean;
  lastCommitMs: number;
  unmergedPatches: number | null;
}

export interface FsCandidate {
  category: "scratchpad" | "attachment" | "tmp" | "build" | "history" | "checkpoint" | "pkgcache" | "gradle";
  /** Home-relative path. */
  path: string;
  /** true: a process holds this open or has it as its working directory (or, for a package cache, a package manager is running). false: checked, nobody does. undefined: not checked. Only a verified false lets a stale lock file stop protecting an old entry. */
  inUse?: boolean;
  /** Superseded checkpoint generation file (not the newest generation of its session). */
  staleGeneration?: boolean;
  isSymlink: boolean;
  isDirectory: boolean;
  sameDevice: boolean;
  /** Newest mtime/ctime anywhere inside; null when the bounded walk was cut short. */
  newestMs: number | null;
  hasLock: boolean;
  bytes: number;
  /** mtime of the entry itself (always known, even when the walk was cut short). */
  topMs?: number;
  /** The deep walk was skipped or cut short: `newestMs` comes from the entry's own and its top-level entries' times only, and `bytes` is a lower bound or 0 (unknown). Removal then needs a verified "nobody uses it". */
  approx?: boolean;
  /** Gradle generations: the newest entry of its family, always kept. */
  newestOfFamily?: boolean;
  /** Build folders only: holds a valid CACHEDIR.TAG (the standard "safe to delete, can be regenerated" marker). */
  cacheTag?: boolean;
  /** Scratchpads, session history, checkpoints: the owning session (live = running, starting or sleeping). */
  session?: { state: "live" | "ended" | "missing"; lastActiveMs: number | null };
}

export type Candidate = WorktreeCandidate | BranchCandidate | FsCandidate | SiblingCandidate;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ALLOWED_FS: Record<FsCandidate["category"], RegExp> = {
  scratchpad: new RegExp(`^\\.floq/tmp/claude-\\d+/[^/]+/${UUID}$`, "i"),
  attachment: new RegExp(`^\\.floq/attachments/${UUID}$`, "i"),
  tmp: /^\.floq\/tmp\/(?!claude-\d+$)[^/.][^/]*$/,
  build: /^(\.floq\/projects|workspace)\/[^/]+(\/[^/.][^/]*){1,3}$/,
  // A Codex session's private CODEX_HOME, or a Claude Code conversation (<id>.jsonl and its <id>/ folder). Never the project's memory/ folder.
  history: new RegExp(`^(\\.floq/codex/${UUID}|\\.claude/projects/[^/]+/${UUID}(\\.jsonl)?)$`, "i"),
  // A whole checkpoint folder, or one superseded generation file inside it (<id>.g<N>.jsonl / .json).
  checkpoint: new RegExp(`^\\.floq/checkpoints/${UUID}(/[A-Za-z0-9_-]+(\\.snapshot)?(\\.g[1-9][0-9]*)?\\.(jsonl|json))?$`, "i"),
  pkgcache: /^(\.npm\/_cacache|\.npm\/_npx\/[A-Za-z0-9]+|\.cache\/pip)$/,
  // Generated, re-downloadable Gradle folders: versioned/generation folders under caches/, old daemon folders and old wrapper distributions.
  gradle: /^\.gradle\/(caches\/(transforms-\d+|jars-\d+|build-cache-\d+|\d+\.\d+(\.\d+)?(-[A-Za-z0-9.]+)?)|daemon\/\d+\.\d+(\.\d+)?(-[A-Za-z0-9.]+)?|wrapper\/dists\/gradle-[A-Za-z0-9.-]+)$/,
};

/** A linked git worktree directly under .floq/projects, or inside a project folder there, named like a worktree (wt-*, *-wt-*, *-wt, markets-*). */
const SIBLING_PATH = /^\.floq\/projects\/(?:[^/]+\/)?(?:wt-[^/]+|[^/]+-wt-[^/]+|[^/]+-wt|markets-[^/]+|cockpit-wt-[^/]+)$/;
export function isSiblingWorktreePath(rel: string): boolean {
  if (rel.includes("\0") || rel.split("/").some((part) => part === ".." || part === "." || part === "")) return false;
  return SIBLING_PATH.test(rel);
}
const FLOQ_BRANCH = new RegExp(`^floq/(${UUID})$`, "i");
const WORKTREE_PATH = new RegExp(`^\\.floq/worktrees/${UUID}$`, "i");

/** The only home-relative locations Storage Sense may ever delete from. Artifacts, transcripts, checkpoints, the vault and checkouts are not on this list. */
export function isAllowedFsPath(category: FsCandidate["category"], rel: string): boolean {
  if (rel.includes("\0") || rel.split("/").some((part) => part === ".." || part === "." || part === "")) return false;
  return ALLOWED_FS[category].test(rel);
}
export function isFloqBranch(name: string): boolean { return FLOQ_BRANCH.test(name); }
export function isManagedWorktreePath(rel: string): boolean { return WORKTREE_PATH.test(rel); }
/** The leftover-worktree folders Storage Sense may judge: only directly under .floq/worktrees, named like the agent id. */
export const isOrphanWorktreePath = isManagedWorktreePath;

function days(ms: number): number { return Math.floor(ms / DAY_MS); }
function keep<T extends Candidate | OrphanCandidate>(item: T, label: string, reason: ReasonCode, detail: string, attention = false, bytes?: number): Decision<T> {
  return { category: item.category, label, action: "keep", reason, detail, attention, bytes, item };
}
function remove<T extends Candidate | OrphanCandidate>(item: T, label: string, detail: string, bytes?: number): Decision<T> {
  return { category: item.category, label, action: "remove", reason: "eligible", detail, attention: false, bytes, item };
}

function threshold(config: StorageSenseConfig, category: Category): number {
  const value = { worktree: config.worktreeDays, branch: config.branchDays, scratchpad: config.scratchpadDays, build: config.buildDays, attachment: config.attachmentDays, tmp: config.tmpDays, history: config.historyDays, checkpoint: config.checkpointDays, pkgcache: config.cacheMaxMB > 0 ? 1 : 0, orphan: config.orphanDays, sibling: config.siblingDays, gradle: config.gradleDays }[category];
  return Number.isFinite(value) && value > 0 ? value * DAY_MS : 0;
}

export function decideWorktree(c: WorktreeCandidate, config: StorageSenseConfig, now: number): Decision<WorktreeCandidate> {
  const limit = threshold(config, "worktree");
  if (!limit) return keep(c, c.path, "disabled", "Worktree cleanup is off");
  if (!isManagedWorktreePath(c.path)) return keep(c, c.path, "protected_path", "Not a Floq-created worktree");
  if (c.activeSessions > 0) return keep(c, c.path, "agent_live", "An agent in this worktree is running or sleeping");
  if (!c.git) return keep(c, c.path, "unknown_state", "Git could not inspect this worktree");
  if (now - c.lastActivityMs < limit) return keep(c, c.path, "too_recent", `Active ${days(now - c.lastActivityMs)} days ago (threshold ${days(limit)})`);
  if (c.git.missing) return remove(c, c.path, "Directory is already gone; drops the stale git entry");
  if (c.git.uncommittedFiles > 0) return keep(c, c.path, "unsaved_work", `Has unsaved work: ${c.git.uncommittedFiles} uncommitted file(s)`, true);
  if (c.git.unmergedPatches === null) return keep(c, c.path, "unknown_state", "No base branch to compare with", true);
  if (c.git.unmergedPatches > 0) return keep(c, c.path, "not_merged", `Has unsaved work: ${c.git.unmergedPatches} commit(s) not in the base branch`, true);
  return remove(c, c.path, "Clean, merged into the base branch and idle");
}

export function decideBranch(c: BranchCandidate, config: StorageSenseConfig, now: number): Decision<BranchCandidate> {
  const limit = threshold(config, "branch");
  if (!limit) return keep(c, c.branch, "disabled", "Branch cleanup is off");
  if (!isFloqBranch(c.branch)) return keep(c, c.branch, "protected_path", "Not a Floq-created branch");
  if (c.sessionExists) return keep(c, c.branch, "agent_exists", "Its agent still exists");
  if (c.checkedOutSomewhere) return keep(c, c.branch, "checked_out", "Checked out in a worktree");
  if (now - c.lastCommitMs < limit) return keep(c, c.branch, "too_recent", `Last commit ${days(now - c.lastCommitMs)} days ago (threshold ${days(limit)})`);
  if (c.unmergedPatches === null) return keep(c, c.branch, "unknown_state", "No base branch to compare with", true);
  if (c.unmergedPatches > 0) return keep(c, c.branch, "not_merged", `Has unsaved work: ${c.unmergedPatches} commit(s) not in the base branch`, true);
  return remove(c, c.branch, "Orphan branch whose content is in the base branch");
}

export function decideFs(c: FsCandidate, config: StorageSenseConfig, now: number): Decision<FsCandidate> {
  const limit = threshold(config, c.category);
  if (!limit) return keep(c, c.path, "disabled", "This category is off", false, c.bytes);
  if (!isAllowedFsPath(c.category, c.path)) return keep(c, c.path, "protected_path", "Outside the locations Storage Sense may clean", false, c.bytes);
  if (c.isSymlink) return keep(c, c.path, "symlink", "Symbolic links are never followed or removed");
  if (!c.sameDevice) return keep(c, c.path, "other_device", "On another filesystem", false, c.bytes);
  if (c.inUse) return keep(c, c.path, "in_use", "A running process is using it", false, c.bytes);
  if (c.session?.state === "live" && !(c.category === "checkpoint" && c.staleGeneration)) return keep(c, c.path, "agent_live", "Its session is running or sleeping", false, c.bytes);
  if (c.category === "checkpoint" && !c.staleGeneration && c.session?.state !== "missing") return keep(c, c.path, "agent_exists", "Its session still exists; only superseded generations are cleaned", false, c.bytes);
  if (c.category === "pkgcache") return keep(c, c.path, "protected_path", "Package caches are judged together against the size cap", false, c.bytes);
  if (c.category === "build" && !c.cacheTag) return keep(c, c.path, "protected_path", "No CACHEDIR.TAG marker", false, c.bytes);
  // A scratchpad of an ended or deleted session too large to walk is still judged by when its session (or the folder) was last used;
  // a build folder is judged by its top-level times (the scanner reads them to depth 2), since it is regenerated anyway.
  if (c.category === "gradle" && c.newestOfFamily) return keep(c, c.path, "newest_kept", "The newest of its kind is kept", false, c.bytes);
  // A walk that was skipped or cut short is judged by the entry's own and its top-level times, and only once nothing is proven to use it.
  if (c.approx && c.inUse !== false) return keep(c, c.path, "walk_incomplete", "Too large to verify in one pass and not proven unused", false, c.bytes);
  if (c.newestMs === null && !(((c.category === "scratchpad" || c.category === "history") && c.session !== undefined) || c.category === "build" || c.category === "gradle")) return keep(c, c.path, "walk_incomplete", "Too large to verify in one pass", false, c.bytes);
  if (c.hasLock && c.inUse !== false) return keep(c, c.path, "lock_file", "Contains a lock or pid file", false, c.bytes);
  const idleSince = Math.max(c.newestMs ?? c.topMs ?? now, c.staleGeneration ? 0 : c.session?.lastActiveMs ?? 0);
  if (now - idleSince < limit) return keep(c, c.path, "too_recent", `Used ${days(now - idleSince)} days ago (threshold ${days(limit)})`, false, c.bytes);
  if (c.category === "gradle") return remove(c, c.path, "Generated Gradle data, not the newest of its kind (re-created on demand)", c.bytes);
  return remove(c, c.path, c.category === "build" ? "Build output (rebuilt on the next build)" : c.category === "history" ? (c.session?.state === "ended" ? "Saved history of an ended session" : "Saved history of a session that no longer exists") : c.category === "checkpoint" ? (c.staleGeneration ? "Superseded checkpoint generation (the newest is kept)" : "Checkpoint of a session that no longer exists") : c.session ? "Scratch data of an ended session" : "Unused", c.bytes);
}

/** Where one package cache stands against the shared cap. Pure: the executor removes only what is "remove". */
export interface PkgCacheCandidate extends FsCandidate { category: "pkgcache" }

/**
 * Package caches (npm _cacache, npx _npx/*, pip) share one size cap. Under the cap nothing is touched. Over it, entries are removed
 * oldest-first (npx entries before the npm cache, pip last) until the remainder fits; anything in use stays. Caches are rebuilt on demand.
 */
export function decidePkgCaches(items: PkgCacheCandidate[], config: StorageSenseConfig, now: number): Decision<FsCandidate>[] {
  const cap = config.cacheMaxMB > 0 ? config.cacheMaxMB * 1024 * 1024 : 0;
  if (!cap) return items.map((c) => keep(c, c.path, "disabled", "Package cache cleanup is off", false, c.bytes));
  const total = items.reduce((s, c) => s + c.bytes, 0);
  const out = new Map<FsCandidate, Decision<FsCandidate>>();
  const bad = (c: PkgCacheCandidate): Decision<FsCandidate> | null => {
    if (!isAllowedFsPath("pkgcache", c.path)) return keep(c, c.path, "protected_path", "Outside the locations Storage Sense may clean", false, c.bytes);
    if (c.isSymlink) return keep(c, c.path, "symlink", "Symbolic links are never followed or removed");
    if (!c.sameDevice) return keep(c, c.path, "other_device", "On another filesystem", false, c.bytes);
    if (c.inUse) return keep(c, c.path, "in_use", "npm, npx or pip is running or holds files here", false, c.bytes);
    if (c.inUse === undefined) return keep(c, c.path, "unknown_state", "Could not tell whether it is in use", false, c.bytes);
    return null;
  };
  let left = total;
  const order = [...items].sort((a, b) => rankPkg(a) - rankPkg(b) || (a.topMs ?? 0) - (b.topMs ?? 0));
  for (const c of order) {
    const blocked = bad(c);
    if (blocked) { out.set(c, blocked); continue; }
    if (left <= cap) { out.set(c, keep(c, c.path, "under_cap", `Package caches use ${formatBytes(total)}, under the ${formatBytes(cap)} cap`, false, c.bytes)); continue; }
    left -= c.bytes;
    out.set(c, remove(c, c.path, `Package caches use ${formatBytes(total)}, over the ${formatBytes(cap)} cap; rebuilt on demand`, c.bytes));
  }
  return items.map((c) => out.get(c)!);
}
const rankPkg = (c: FsCandidate): number => (c.path.startsWith(".npm/_npx/") ? 0 : c.path === ".npm/_cacache" ? 1 : 2);

/** A leftover folder in .floq/worktrees that git no longer lists as a working tree. */
export interface OrphanCandidate {
  category: "orphan";
  /** Home-relative path (.floq/worktrees/<id>). */
  path: string;
  isSymlink: boolean;
  sameDevice: boolean;
  /** Newest mtime inside, ignoring dependency and build folders; null when the walk was cut short. */
  newestMs: number | null;
  bytes: number;
  /** A workspace row or a live session still points at it. */
  referenced: boolean;
  /** Null when no project has a floq/<id> branch (nothing to verify against). */
  branch: { tip: string; /** Commits on the branch that no remote-tracking ref contains. null: unknown. */ unpushed: number | null } | null;
  /** The folder holds files that differ from the branch tip (or are not in it): uncommitted work. null: could not compare. */
  differsFromTip: boolean | null;
}

export function decideOrphan(c: OrphanCandidate, config: StorageSenseConfig, now: number): Decision<OrphanCandidate> {
  const limit = threshold(config, "orphan");
  const bytes = c.bytes;
  if (!limit) return keep(c, c.path, "disabled", "Orphaned worktree cleanup is off", false, bytes);
  if (!isOrphanWorktreePath(c.path)) return keep(c, c.path, "protected_path", "Not a Floq-created worktree folder", false, bytes);
  if (c.isSymlink) return keep(c, c.path, "symlink", "Symbolic links are never followed or removed");
  if (!c.sameDevice) return keep(c, c.path, "other_device", "On another filesystem", false, bytes);
  if (c.referenced) return keep(c, c.path, "agent_exists", "A workspace or agent still uses this folder", false, bytes);
  if (c.newestMs === null) return keep(c, c.path, "walk_incomplete", "Too large to verify in one pass", false, bytes);
  if (now - c.newestMs < limit) return keep(c, c.path, "too_recent", `Changed ${days(now - c.newestMs)} days ago (threshold ${days(limit)})`, false, bytes);
  if (!c.branch) return keep(c, c.path, "unverifiable", "No floq/<id> branch to check its work against; kept", false, bytes);
  if (c.branch.unpushed === null) return keep(c, c.path, "unknown_state", "Could not check the branch against the remotes", true, bytes);
  if (c.branch.unpushed > 0) return keep(c, c.path, "unpushed", `Has unsaved work: ${c.branch.unpushed} commit(s) on its floq branch are not on any remote`, true, bytes);
  if (c.differsFromTip === null) return keep(c, c.path, "unknown_state", "Could not compare the files with its branch", true, bytes);
  if (c.differsFromTip) return keep(c, c.path, "unsaved_work", "Has unsaved work: files that are not committed on its branch", true, bytes);
  return remove(c, c.path, "Not a working tree any more; every commit is on a remote and the files match the branch", bytes);
}

/** A linked git worktree beside the project checkouts (not created by Floq's worktree manager). */
export interface SiblingCandidate {
  category: "sibling";
  /** Home-relative path. */
  path: string;
  isSymlink: boolean;
  sameDevice: boolean;
  /** Its .git is a file (a linked worktree); a primary checkout (.git folder) is never touched. */
  linked: boolean;
  /** A Floq workspace, project or live session points at it. */
  referenced: boolean;
  /** A process holds files or its working directory there (undefined: not checked). */
  inUse?: boolean;
  /** Newest sign of life: folder, top-level entries, last commit. */
  lastActivityMs: number | null;
  /** Null when git could not inspect it. */
  git: { uncommittedFiles: number | null; /** Commits of HEAD that no remote-tracking ref contains. null: unknown. */ unpushed: number | null; /** Commits of HEAD whose patch is not in the base branch. null: no base to compare with. */ unmerged: number | null; /** The main repository this worktree belongs to, relative to the home; null if it cannot be located. */ mainRepo: string | null } | null;
  bytes?: number;
}

export function decideSibling(c: SiblingCandidate, config: StorageSenseConfig, now: number): Decision<SiblingCandidate> {
  const limit = threshold(config, "sibling");
  const bytes = c.bytes;
  if (!limit) return keep(c, c.path, "disabled", "Sibling worktree cleanup is off", false, bytes);
  if (!isSiblingWorktreePath(c.path)) return keep(c, c.path, "protected_path", "Not a worktree location Storage Sense may clean", false, bytes);
  if (c.isSymlink) return keep(c, c.path, "symlink", "Symbolic links are never followed or removed");
  if (!c.sameDevice) return keep(c, c.path, "other_device", "On another filesystem", false, bytes);
  if (!c.linked) return keep(c, c.path, "protected_path", "Not a linked git worktree (primary checkouts are never removed)", false, bytes);
  if (c.referenced) return keep(c, c.path, "agent_exists", "A Floq project, workspace or agent still uses this folder", false, bytes);
  if (c.inUse !== false) return keep(c, c.path, "in_use", c.inUse ? "A running process is using it" : "Could not tell whether it is in use", false, bytes);
  if (!c.git) return keep(c, c.path, "unknown_state", "Git could not inspect this worktree", true, bytes);
  if (c.lastActivityMs === null) return keep(c, c.path, "unknown_state", "Could not tell when it was last used", false, bytes);
  if (now - c.lastActivityMs < limit) return keep(c, c.path, "too_recent", `Active ${days(now - c.lastActivityMs)} days ago (threshold ${days(limit)})`, false, bytes);
  if (c.git.uncommittedFiles === null) return keep(c, c.path, "unknown_state", "Could not check for uncommitted files", true, bytes);
  if (c.git.uncommittedFiles > 0) return keep(c, c.path, "unsaved_work", `Has unsaved work: ${c.git.uncommittedFiles} uncommitted file(s)`, true, bytes);
  if (!c.git.mainRepo) return keep(c, c.path, "unverifiable", "Could not locate the repository this worktree belongs to", true, bytes);
  const pushed = c.git.unpushed === 0, merged = c.git.unmerged === 0;
  if (c.git.unpushed === null && c.git.unmerged === null) return keep(c, c.path, "unknown_state", "Could not check its commits against the remotes or the base branch", true, bytes);
  if (!pushed && !merged) return keep(c, c.path, "unpushed", `Has unsaved work: ${c.git.unpushed ?? c.git.unmerged} commit(s) are neither pushed nor merged`, true, bytes);
  return remove(c, c.path, pushed ? "Clean, every commit is on a remote, and idle" : "Clean, merged into the base branch, and idle", bytes);
}

export function decide(c: Candidate, config: StorageSenseConfig, now: number): Decision {
  switch (c.category) {
    case "worktree": return decideWorktree(c, config, now);
    case "branch": return decideBranch(c, config, now);
    case "sibling": return decideSibling(c, config, now);
    default: return decideFs(c, config, now);
  }
}

export function planCleanup(candidates: Candidate[], config: StorageSenseConfig, now: number): Decision[] {
  return candidates.map((c) => decide(c, config, now));
}

export interface ReportEntry { category: Category; label: string; action: "removed" | "would-remove" | "kept" | "failed"; reason: ReasonCode | "error"; detail: string; bytes?: number; /** The size is a lower bound or unknown (not measured in full). */ bytesApprox?: boolean; attention?: boolean }
export interface StorageSenseReport {
  at: string;
  dryRun: boolean;
  trigger: "schedule" | "low-space" | "manual";
  durationMs: number;
  /** The run stopped at its time budget; the rest is picked up next time. */
  partial: boolean;
  freedBytes: number;
  freePercentBefore: number | null;
  counts: { removed: number; kept: number; failed: number; attention: number };
  /** Everything the run looked at (before the entry list is trimmed). */
  scanned?: number;
  /** Per category: what was (or, in a preview, would be) removed, with sizes. Kept even when the entry list is trimmed. */
  byCategory?: Partial<Record<Category, { count: number; bytes: number }>>;
  entries: ReportEntry[];
  /** Per category: how far the run got. A category the run never reached is "skipped". */
  progress?: Partial<Record<Category, CategoryProgress>>;
}

export interface CategoryProgress { status: "done" | "partial" | "skipped" | "off" | "timeout"; scanned: number; removed: number; kept: number; bytes: number; ms: number }

/** Sums removed / would-remove entries per category. */
export function summarizeByCategory(entries: ReportEntry[]): NonNullable<StorageSenseReport["byCategory"]> {
  const out: NonNullable<StorageSenseReport["byCategory"]> = {};
  for (const e of entries) {
    if (e.action !== "removed" && e.action !== "would-remove") continue;
    const slot = (out[e.category] ??= { count: 0, bytes: 0 });
    slot.count++;
    slot.bytes += e.bytes ?? 0;
  }
  return out;
}

/** Notification text, or null when there is nothing worth interrupting the user for. */
export function summarize(report: StorageSenseReport): { title: string; body: string; level: "info" | "warning" } | null {
  if (report.dryRun) return null;
  const { removed, attention, failed } = report.counts;
  if (!removed && !attention && !failed) return null;
  const parts: string[] = [];
  if (removed) parts.push(`Removed ${removed} item${removed === 1 ? "" : "s"}${report.freedBytes ? ` (${formatBytes(report.freedBytes)} freed)` : ""}.`);
  if (attention) parts.push(`${attention} kept because ${attention === 1 ? "it has" : "they have"} unsaved work.`);
  if (failed) parts.push(`${failed} could not be cleaned.`);
  return { title: "Storage Sense", body: parts.join(" "), level: attention || failed ? "warning" : "info" };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

/** Cap the report so it stays small enough to store and send: keeps every attention entry first, then removals, then the rest. */
export function trimEntries(entries: ReportEntry[], max = 200): ReportEntry[] {
  if (entries.length <= max) return entries;
  const rank = (e: ReportEntry) => (e.attention ? 0 : e.action === "failed" ? 1 : e.action === "removed" || e.action === "would-remove" ? 2 : 3);
  return [...entries].sort((a, b) => rank(a) - rank(b)).slice(0, max);
}
