import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseWorktrees, type RunGit } from "../worktreeDelete.js";
import { isOrphanWorktreePath, type OrphanCandidate } from "./plan.js";
import { duBytes } from "./usage.js";

/** Dependency and build folders that are regenerated and never hold the only copy of anything; the comparison with the branch skips them. */
const SKIPPED_DIRS = new Set(["node_modules", ".git", "target", ".next", ".venv", "__pycache__", "dist"]);
const MAX_FILES = 60_000;

export interface FolderFacts { files: Map<string, { size: number; link: boolean }>; newestMs: number | null; sameDevice: boolean }

/** Every file below `root` (relative paths) except in dependency/build folders, with the newest mtime/ctime; newestMs is null when the limit or deadline cut the walk short. */
export async function walkFolder(root: string, device: number, deadline: number, limit = MAX_FILES): Promise<FolderFacts> {
  const facts: FolderFacts = { files: new Map(), newestMs: 0, sameDevice: true };
  let left = limit;
  let complete = true;
  const visit = async (dir: string, rel: string): Promise<void> => {
    if (!complete) return;
    let names: string[];
    try { names = await readdir(dir); } catch { complete = false; return; }
    for (const name of names) {
      if (--left < 0 || Date.now() > deadline) { complete = false; return; }
      const abs = join(dir, name);
      let st;
      try { st = await lstat(abs); } catch { complete = false; return; }
      if (st.dev !== device) { facts.sameDevice = false; complete = false; return; }
      const r = rel ? `${rel}/${name}` : name;
      facts.newestMs = Math.max(facts.newestMs ?? 0, st.mtimeMs, st.ctimeMs);
      if (st.isDirectory()) { if (!SKIPPED_DIRS.has(name)) await visit(abs, r); }
      else if (!(rel === "" && name === ".git")) facts.files.set(r, { size: st.size, link: st.isSymbolicLink() });
    }
  };
  await visit(root, "");
  if (!complete) facts.newestMs = null;
  return facts;
}

/** Parses `git ls-tree -r -l` output: path -> blob size. */
export function parseLsTree(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\d+ (?:blob|commit) [0-9a-f]+ +(-|\d+)\t(.+)$/.exec(line);
    if (m) out.set(m[2], m[1] === "-" ? -1 : Number(m[1]));
  }
  return out;
}

/** true when the folder holds a file that is not in the branch tree, or one whose size differs: uncommitted work. Deleted tracked files are not counted. */
export function differsFromTree(tree: Map<string, number>, files: FolderFacts["files"]): boolean {
  for (const [path, f] of files) {
    const size = tree.get(path);
    if (size === undefined) return true;
    if (!f.link && size >= 0 && size !== f.size) return true;
  }
  return false;
}

export interface OrphanContext {
  home: string;
  /** Home-relative project checkouts (the repos holding the floq/<id> branches). */
  projects: string[];
  /** Home-relative paths of workspace rows. */
  referenced: Set<string>;
  run: RunGit;
  deadline: number;
  /** Only this folder (re-check before removal). */
  only?: string;
}

/** Folders in .floq/worktrees that no project's `git worktree list` knows, with the facts the decision needs. */
export async function gatherOrphans(ctx: OrphanContext): Promise<OrphanCandidate[]> {
  const root = join(ctx.home, ".floq/worktrees");
  let names: string[];
  try {
    for (const part of [".floq", ".floq/worktrees"]) { const st = await lstat(join(ctx.home, part)); if (st.isSymbolicLink() || !st.isDirectory()) return []; }
    names = (await readdir(root)).sort();
  } catch { return []; }
  const registered: string[] = [];
  for (const p of ctx.projects) {
    const listed = await ctx.run(p, ["worktree", "list", "--porcelain"]).catch(() => null);
    if (listed && listed.exitCode === 0) for (const e of parseWorktrees(listed.stdout)) registered.push(e.path);
  }
  const out: OrphanCandidate[] = [];
  for (const name of names) {
    if (Date.now() > ctx.deadline) break;
    const rel = `.floq/worktrees/${name}`;
    if (ctx.only && ctx.only !== rel) continue;
    if (!isOrphanWorktreePath(rel)) continue;
    if (registered.some((p) => p.endsWith(`/${rel}`))) continue; // git knows it: the normal worktree cleanup handles it
    let st;
    try { st = await lstat(join(ctx.home, rel)); } catch { continue; }
    const base: OrphanCandidate = { category: "orphan", path: rel, isSymlink: st.isSymbolicLink(), sameDevice: true, newestMs: null, bytes: 0, referenced: ctx.referenced.has(rel), branch: null, differsFromTip: null };
    if (st.isSymbolicLink() || !st.isDirectory()) { out.push(base); continue; }
    const facts = await walkFolder(join(ctx.home, rel), st.dev, ctx.deadline);
    base.newestMs = facts.newestMs === null ? null : Math.max(facts.newestMs, st.mtimeMs);
    base.sameDevice = facts.sameDevice;
    base.bytes = (await duBytes(join(ctx.home, rel), Math.max(1000, Math.min(15_000, ctx.deadline - Date.now())))).bytes;
    for (const project of ctx.projects) {
      const ref = `refs/heads/floq/${name}`;
      const tip = await ctx.run(project, ["rev-parse", "--verify", "--quiet", ref]).catch(() => null);
      if (!tip || tip.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(tip.stdout.trim())) continue;
      const sha = tip.stdout.trim();
      const count = await ctx.run(project, ["rev-list", "--count", sha, "--not", "--remotes"]).catch(() => null);
      const unpushed = count && count.exitCode === 0 && /^\d+$/.test(count.stdout.trim()) ? Number(count.stdout.trim()) : null;
      base.branch = { tip: sha, unpushed };
      if (facts.newestMs !== null) {
        const tree = await ctx.run(project, ["ls-tree", "-r", "-l", sha]).catch(() => null);
        base.differsFromTip = tree && tree.exitCode === 0 ? differsFromTree(parseLsTree(tree.stdout), facts.files) : null;
      }
      break;
    }
    out.push(base);
  }
  return out;
}
