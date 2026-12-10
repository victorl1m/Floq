import { execFile } from "node:child_process";
import { join } from "node:path";

/** The biggest folders under the home and the persistent /tmp, so the user sees where space goes (hidden folders included). Sizes come from du, bounded by a time budget. */
export interface FolderEntry {
  /** What the user sees: "~/.npm/_cacache" or "/tmp/skills-ab12". */
  label: string;
  /** Home-relative path (the persistent /tmp is .floq/tmp). */
  path: string;
  bytes: number;
  root: "home" | "tmp";
}
export interface TopFolders { at: number; entries: FolderEntry[]; /** du ran out of time: sizes are lower bounds and some folders may be missing. */ partial: boolean; /** Folders du could not read (permissions, vanished files). */ unreadable: number; durationMs: number }

export interface DuRun { stdout: string; stderr: string; timedOut: boolean }
export type DuRunner = (args: string[], timeoutMs: number) => Promise<DuRun>;

const realDu: DuRunner = (args, timeoutMs) => new Promise((resolve) => {
  execFile("du", args, { timeout: timeoutMs, maxBuffer: 8 << 20, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
    resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: Boolean(error && (error as { killed?: boolean }).killed) });
  });
});

/** "bytes<TAB>path" lines from du -B1. */
export function parseDu(stdout: string): { path: string; bytes: number }[] {
  const out: { path: string; bytes: number }[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line);
    if (m) out.push({ path: m[2], bytes: Number(m[1]) });
  }
  return out;
}

/**
 * The n biggest folders without listing a parent and its own contents twice: an entry is dropped when one of its children holds at
 * least half of it (the child is the more useful row). Entries are home-relative paths.
 */
export function pickBiggest<T extends { path: string; bytes: number }>(entries: T[], n: number): T[] {
  const unique = new Map<string, T>();
  for (const e of entries) { const prev = unique.get(e.path); if (!prev || e.bytes > prev.bytes) unique.set(e.path, e); }
  const all = [...unique.values()];
  const kept = all.filter((e) => !all.some((c) => c !== e && c.path.startsWith(e.path + "/") && c.bytes * 2 >= e.bytes));
  return kept.sort((a, b) => b.bytes - a.bytes).slice(0, n);
}

export interface TopFoldersOptions { budgetMs: number; n?: number; du?: DuRunner }

export async function topFolders(home: string, options: TopFoldersOptions): Promise<TopFolders> {
  const started = Date.now();
  const deadline = started + options.budgetMs;
  const du = options.du ?? realDu;
  const n = options.n ?? 15;
  let partial = false;
  let unreadable = 0;
  const tmpRel = ".floq/tmp";
  const roots: { rel: string; root: "home" | "tmp"; extra: string[] }[] = [
    { rel: "", root: "home", extra: [`--exclude=${join(home, tmpRel)}`] },
    { rel: tmpRel, root: "tmp", extra: [] },
  ];
  const run = async (rel: string, extra: string[], timeout: number): Promise<{ path: string; bytes: number }[]> => {
    const abs = rel ? join(home, rel) : home;
    const r = await du(["-x", "-B1", "-d1", ...extra, "--", abs], Math.max(500, Math.floor(timeout)));
    if (r.timedOut) partial = true;
    unreadable += r.stderr.split("\n").filter((l) => /Permission denied|cannot (read|access)/.test(l)).length;
    return parseDu(r.stdout).map((e) => ({ path: e.path === abs ? rel : e.path.startsWith(abs + "/") ? (rel ? `${rel}/` : "") + e.path.slice(abs.length + 1) : "", bytes: e.bytes })).filter((e) => e.path !== "" || e.bytes < 0);
  };
  // Stage 1: the top level of each root. Stage 2: look inside the biggest few of them.
  const stage1 = await Promise.all(roots.map(async (r) => ({ r, rows: await run(r.rel, r.extra, (deadline - Date.now()) * 0.4) })));
  const rows: { path: string; bytes: number; root: "home" | "tmp" }[] = [];
  const drill: { rel: string; root: "home" | "tmp" }[] = [];
  for (const { r, rows: found } of stage1) {
    const children = found.filter((e) => e.path !== r.rel && e.path !== "");
    for (const e of children) rows.push({ ...e, root: r.root });
    for (const e of [...children].sort((a, b) => b.bytes - a.bytes).slice(0, 6)) drill.push({ rel: e.path, root: r.root });
  }
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < drill.length) {
      const d = drill[next++];
      const left = deadline - Date.now();
      if (left < 500) { partial = true; return; }
      for (const e of await run(d.rel, [], Math.min(left, 12_000))) if (e.path !== d.rel) rows.push({ ...e, root: d.root });
    }
  }));
  const byRoot = (root: "home" | "tmp") => pickBiggest(rows.filter((r) => r.root === root), 1000);
  const merged = [...byRoot("home"), ...byRoot("tmp")].map((e) => ({
    label: e.root === "tmp" ? "/tmp" + e.path.slice(tmpRel.length) : "~/" + e.path,
    path: e.path, bytes: e.bytes, root: e.root,
  }));
  const entries = merged.sort((a, b) => b.bytes - a.bytes).slice(0, n);
  return { at: Date.now(), entries, partial, unreadable, durationMs: Date.now() - started };
}
