import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { openHomeDir, removeHomeTree } from "../shard.js";
import type { FsCandidate, PkgCacheCandidate } from "./plan.js";
import { isHeld, type ProcUse } from "./procUse.js";
import { duBytes } from "./usage.js";

/** Bounds for one candidate's inspection; hitting either keeps the candidate (never deletes on a partial view). */
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 10;
const LOCK_NAME = /(^|\.)(lock|pid)$|^\.?lock$|^lockfile$/i;

export interface WalkResult { newestMs: number | null; hasLock: boolean; bytes: number; sameDevice: boolean; isSymlink: boolean; isDirectory: boolean }

const yieldLoop = () => new Promise<void>((done) => setImmediate(done));

/**
 * Inspect one entry without following any link: newest of mtime and ctime anywhere inside (tmpfiles.d ages an entry by its most recent
 * timestamp; ctime catches renames and chmods), whether a lock or pid file lives in it, its size, and whether the whole tree stays on
 * `device`. A nested symlink is counted as a leaf and never entered.
 */
export async function inspectEntry(path: string, device: number, deadline: number): Promise<WalkResult> {
  let top;
  try { top = await lstat(path); } catch { return { newestMs: null, hasLock: false, bytes: 0, sameDevice: true, isSymlink: false, isDirectory: false }; }
  const result: WalkResult = { newestMs: Math.max(top.mtimeMs, top.ctimeMs), hasLock: false, bytes: 0, sameDevice: top.dev === device, isSymlink: top.isSymbolicLink(), isDirectory: top.isDirectory() };
  if (result.isSymlink || !result.sameDevice || !result.isDirectory) { result.bytes = result.isDirectory ? 0 : top.size; if (!result.isDirectory && !result.isSymlink && LOCK_NAME.test(path.split("/").pop() ?? "")) result.hasLock = true; return result; }
  let left = MAX_ENTRIES;
  const visit = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > MAX_DEPTH || Date.now() > deadline) return false;
    let names: string[];
    try { names = await readdir(dir); } catch { return false; }
    for (const name of names) {
      if (--left < 0) return false;
      if (left % 200 === 0) await yieldLoop();
      const child = join(dir, name);
      let st;
      try { st = await lstat(child); } catch { return false; }
      if (st.dev !== device) { result.sameDevice = false; return false; }
      result.newestMs = Math.max(result.newestMs ?? 0, st.mtimeMs, st.ctimeMs);
      if (LOCK_NAME.test(name)) result.hasLock = true;
      if (st.isDirectory()) { if (!(await visit(child, depth + 1))) return false; }
      else result.bytes += st.size;
    }
    return true;
  };
  if (!(await visit(path, 0))) result.newestMs = null;
  return result;
}

export interface ScanContext {
  home: string;
  /** session id -> state, for scratchpads. */
  sessions: Map<string, { live: boolean; lastActiveMs: number; /** Sleeping (resumable, nothing running): live for history, but its scratch data may go once idle long enough. */ sleeping?: boolean }>;
  deadline: number;
  attachmentsEnabled: boolean;
  tmpEnabled: boolean;
  scratchpadsEnabled: boolean;
  buildEnabled?: boolean;
  historyEnabled?: boolean;
  checkpointEnabled?: boolean;
  pkgcacheEnabled?: boolean;
  /** What processes hold open right now (see procUse.ts); without it nothing is judged in use. */
  use?: ProcUse;
}

const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
/** Newest mtime of a folder and its entries two levels down (cargo touches target/<profile>/.fingerprint on every build). */
async function shallowNewest(path: string): Promise<number> {
  let newest = 0;
  const walk = async (dir: string, depth: number) => {
    let names: string[] = [];
    try { const st = await lstat(dir); newest = Math.max(newest, st.mtimeMs); if (!st.isDirectory() || depth >= 2) return; names = await readdir(dir); } catch { return; }
    for (const n of names.slice(0, 500)) await walk(join(dir, n), depth + 1);
  };
  await walk(path, 0);
  return newest;
}

async function children(home: string, rel: string): Promise<{ names: string[]; device: number; dir: string } | null> {
  let held;
  try { held = openHomeDir(home, join(home, rel)); } catch { return null; }
  if (!held) return null;
  try {
    // stat, not lstat: held.path is a /proc/self/fd link to the pinned directory, and its device is the directory's own.
    const st = await stat(held.path);
    return { names: (await readdir(held.path)).sort(), device: st.dev, dir: join(home, rel) };
  } catch { return null; } finally { held.close(); }
}

async function candidate(category: FsCandidate["category"], home: string, rel: string, device: number, deadline: number, session?: FsCandidate["session"], use?: ProcUse): Promise<FsCandidate> {
  const w = await inspectEntry(join(home, rel), device, deadline);
  let topMs: number | undefined;
  try { topMs = (await lstat(join(home, rel))).mtimeMs; } catch { /* gone */ }
  return { category, path: rel, isSymlink: w.isSymlink, isDirectory: w.isDirectory, sameDevice: w.sameDevice, newestMs: w.newestMs, hasLock: w.hasLock, bytes: w.bytes, session, topMs, inUse: use ? isHeld(use, home, rel) : undefined };
}

function sessionOf(sessions: ScanContext["sessions"], id: string, scratch = false): NonNullable<FsCandidate["session"]> {
  const known = sessions.get(id.toLowerCase());
  if (!known) return { state: "missing", lastActiveMs: null };
  return { state: known.live && !(scratch && known.sleeping) ? "live" : "ended", lastActiveMs: known.lastActiveMs };
}

/** Everything under the persistent /tmp, attachments and agent scratchpads that could be cleaned, as plain facts. */
export async function scanFs(ctx: ScanContext): Promise<FsCandidate[]> {
  const out: FsCandidate[] = [];
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (ctx.attachmentsEnabled) {
    const root = await children(ctx.home, ".floq/attachments");
    for (const name of root?.names ?? []) {
      if (Date.now() > ctx.deadline) break;
      if (UUID.test(name)) out.push(await candidate("attachment", ctx.home, `.floq/attachments/${name}`, root!.device, ctx.deadline, undefined, ctx.use));
    }
  }
  const tmp = await children(ctx.home, ".floq/tmp");
  if (tmp) {
    for (const name of tmp.names) {
      if (Date.now() > ctx.deadline) break;
      if (/^claude-\d+$/.test(name)) {
        if (!ctx.scratchpadsEnabled) continue;
        const projects = await children(ctx.home, `.floq/tmp/${name}`);
        for (const project of projects?.names ?? []) {
          const sessions = await children(ctx.home, `.floq/tmp/${name}/${project}`);
          for (const id of sessions?.names ?? []) {
            if (Date.now() > ctx.deadline) break;
            if (!UUID.test(id)) continue;
            const session = sessionOf(ctx.sessions, id, true);
            out.push(await candidate("scratchpad", ctx.home, `.floq/tmp/${name}/${project}/${id}`, tmp.device, ctx.deadline, session, ctx.use));
          }
        }
      } else if (ctx.tmpEnabled && !name.startsWith(".")) {
        out.push(await candidate("tmp", ctx.home, `.floq/tmp/${name}`, tmp.device, ctx.deadline, undefined, ctx.use));
      }
    }
  }
  if (ctx.buildEnabled) {
    // Build folders marked with a CACHEDIR.TAG (Rust target/, and other tools that follow the convention), up to 3 levels into each
    // project checkout and workspace. Only the folder holding the tag is a candidate.
    for (const base of [".floq/projects", "workspace"]) {
      const roots = await children(ctx.home, base);
      for (const project of roots?.names ?? []) {
        const queue: { rel: string; depth: number }[] = [{ rel: `${base}/${project}`, depth: 0 }];
        while (queue.length && Date.now() <= ctx.deadline) {
          const { rel, depth } = queue.shift()!;
          const dir = await children(ctx.home, rel);
          if (!dir) continue;
          if (depth > 0 && dir.names.includes("CACHEDIR.TAG")) {
            let tagged = false;
            try { tagged = (await readFile(join(ctx.home, rel, "CACHEDIR.TAG"), "utf8")).startsWith(CACHEDIR_SIGNATURE); } catch { /* unreadable */ }
            if (tagged) {
              const c = await candidate("build", ctx.home, rel, roots!.device, Math.min(ctx.deadline, Date.now() + 2_000), undefined, ctx.use);
              c.cacheTag = true;
              c.newestMs = c.newestMs ?? null;
              c.topMs = await shallowNewest(join(ctx.home, rel));
              out.push(c);
              continue;
            }
          }
          if (depth >= 3) continue;
          for (const name of dir.names) if (!name.startsWith(".") && name !== "node_modules") {
            try { if ((await lstat(join(ctx.home, rel, name))).isDirectory()) queue.push({ rel: `${rel}/${name}`, depth: depth + 1 }); } catch { /* gone */ }
          }
        }
      }
    }
  }
  if (ctx.historyEnabled) await scanHistory(ctx, out);
  if (ctx.checkpointEnabled) await scanCheckpoints(ctx, out);
  if (ctx.pkgcacheEnabled) out.push(...(await scanPackageCaches(ctx)));
  return out;
}

const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Saved agent history: a Codex session's CODEX_HOME and Claude Code conversations (<id>.jsonl plus its <id>/ folder). Never a project's memory/ folder. */
async function scanHistory(ctx: ScanContext, out: FsCandidate[]): Promise<void> {
  const codex = await children(ctx.home, ".floq/codex");
  for (const name of codex?.names ?? []) {
    if (Date.now() > ctx.deadline) return;
    if (UUID_NAME.test(name)) out.push(await candidate("history", ctx.home, `.floq/codex/${name}`, codex!.device, ctx.deadline, sessionOf(ctx.sessions, name), ctx.use));
  }
  const projects = await children(ctx.home, ".claude/projects");
  for (const project of projects?.names ?? []) {
    const dir = await children(ctx.home, `.claude/projects/${project}`);
    for (const entry of dir?.names ?? []) {
      if (Date.now() > ctx.deadline) return;
      const id = entry.endsWith(".jsonl") ? entry.slice(0, -6) : entry;
      if (!UUID_NAME.test(id)) continue;
      out.push(await candidate("history", ctx.home, `.claude/projects/${project}/${entry}`, dir!.device, ctx.deadline, sessionOf(ctx.sessions, id), ctx.use));
    }
  }
}

/** Checkpoints: a whole folder when its session no longer exists, and superseded generation files (below the generation recorded in the meta file) of the others. */
async function scanCheckpoints(ctx: ScanContext, out: FsCandidate[]): Promise<void> {
  const root = await children(ctx.home, ".floq/checkpoints");
  for (const id of root?.names ?? []) {
    if (Date.now() > ctx.deadline) return;
    if (!UUID_NAME.test(id)) continue;
    const session = sessionOf(ctx.sessions, id);
    const rel = `.floq/checkpoints/${id}`;
    if (session.state === "missing") { out.push(await candidate("checkpoint", ctx.home, rel, root!.device, ctx.deadline, session, ctx.use)); continue; }
    const dir = await children(ctx.home, rel);
    const generation = new Map<string, number>();
    for (const name of dir?.names ?? []) {
      const m = /^([A-Za-z0-9_-]+)\.meta\.json$/.exec(name);
      if (!m) continue;
      try { const g = JSON.parse(await readFile(join(ctx.home, rel, name), "utf8"))?.generation; if (Number.isInteger(g) && g > 0) generation.set(m[1], g); } catch { /* unreadable meta: nothing is stale */ }
    }
    for (const name of dir?.names ?? []) {
      const m = /^([A-Za-z0-9_-]+)(?:\.snapshot)?(?:\.g(\d+))?\.(?:jsonl|json)$/.exec(name);
      if (!m) continue;
      const current = generation.get(m[1]);
      if (current === undefined || Number(m[2] ?? 0) >= current) continue;
      const c = await candidate("checkpoint", ctx.home, `${rel}/${name}`, dir!.device, ctx.deadline, session, ctx.use);
      c.staleGeneration = true;
      out.push(c);
    }
  }
}

/** npm's cache, each npx install and pip's cache, sized with du (they hold far more files than a bounded walk may visit). */
async function scanPackageCaches(ctx: ScanContext): Promise<PkgCacheCandidate[]> {
  const rels: string[] = [];
  const npm = await children(ctx.home, ".npm");
  if (npm?.names.includes("_cacache")) rels.push(".npm/_cacache");
  const npx = await children(ctx.home, ".npm/_npx");
  for (const n of npx?.names ?? []) if (/^[A-Za-z0-9]+$/.test(n)) rels.push(`.npm/_npx/${n}`);
  const cache = await children(ctx.home, ".cache");
  if (cache?.names.includes("pip")) rels.push(".cache/pip");
  const out: PkgCacheCandidate[] = [];
  for (const rel of rels) {
    if (Date.now() > ctx.deadline) break;
    let st;
    try { st = await lstat(join(ctx.home, rel)); } catch { continue; }
    const held = ctx.use ? (ctx.use.packageToolRunning ? true : isHeld(ctx.use, ctx.home, rel)) : undefined;
    const size = st.isDirectory() && !st.isSymbolicLink() ? await duBytes(join(ctx.home, rel), Math.max(1000, Math.min(20_000, ctx.deadline - Date.now()))) : { bytes: 0, partial: false };
    const top = await shallowNewest(join(ctx.home, rel));
    out.push({ category: "pkgcache", path: rel, isSymlink: st.isSymbolicLink(), isDirectory: st.isDirectory(), sameDevice: true, newestMs: top, hasLock: false, bytes: size.bytes, topMs: top, inUse: size.partial ? true : held });
  }
  return out;
}

/** Remove one verified entry through descriptor-pinned unlinks; a swapped link can only make this unlink the link itself. */
export function removeFsEntry(home: string, rel: string): boolean {
  return removeHomeTree(home, join(home, rel));
}
