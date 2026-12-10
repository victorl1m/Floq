import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/** What takes space in a user's home, by category. Sizes come from du (fast, native, does not follow links) and are cached per user. */
export type UsageKey = "worktrees" | "projects" | "scratchpads" | "temp" | "uploads" | "caches" | "checkpoints" | "artifacts" | "transcripts" | "browser";

export interface UsageItem {
  key: UsageKey;
  label: string;
  bytes: number;
  /** Storage Sense never removes this (Artifacts, project checkouts, browser profiles). Caches, session history and checkpoints are cleaned only by their own rules. */
  protected: boolean;
  /** The size is a lower bound: du hit its time limit. */
  partial?: boolean;
}

export interface Usage { at: number; items: UsageItem[]; totalBytes: number; durationMs: number; /** Categories whose measuring has not finished yet (set on the partial results published while measuring). */ pending?: string[] }

interface Spec { key: UsageKey; label: string; paths: string[]; protected: boolean; /** Subtract these from the total (e.g. scratchpads live inside .floq/tmp). */ minus?: UsageKey; /** Measure each direct subfolder on its own (a huge tree where one slow folder must not hide the rest). */ expand?: boolean }

const SPECS: Spec[] = [
  { key: "projects", label: "Projects and checkouts", paths: [".floq/projects", "workspace"], protected: true, expand: true },
  { key: "worktrees", label: "Agent worktrees", paths: [".floq/worktrees"], protected: false },
  { key: "scratchpads", label: "Agent scratchpads", paths: [], protected: false },
  { key: "temp", label: "Temp files", paths: [".floq/tmp"], protected: false, minus: "scratchpads" },
  { key: "uploads", label: "Uploaded attachments", paths: [".floq/attachments"], protected: false },
  { key: "caches", label: "Caches and package stores", paths: [".cache", ".npm", ".cargo/registry", ".floq/apt", ".local/share/pnpm", ".gradle"], protected: false, expand: true },
  { key: "checkpoints", label: "Checkpoints", paths: [".floq/checkpoints"], protected: false },
  { key: "artifacts", label: "Artifacts", paths: ["Artifacts"], protected: true },
  { key: "transcripts", label: "Transcripts and agent history", paths: [".claude", ".floq/codex", ".floq/opencode"], protected: false },
  { key: "browser", label: "Browser profiles", paths: [".floq/browser"], protected: true },
];

/** Bytes used by one path (apparent size, one filesystem). Missing path = 0. A timeout returns what du printed so far, flagged partial. */
export function duBytes(path: string, timeoutMs: number): Promise<{ bytes: number; partial: boolean }> {
  return new Promise((resolve) => {
    // -s summary, -B1 bytes, -x one filesystem; du does not follow symlinks by default.
    execFile("du", ["-s", "-B1", "-x", "--", path], { timeout: Math.max(1, Math.floor(timeoutMs)), maxBuffer: 1 << 20, killSignal: "SIGKILL" }, (error, stdout) => {
      const n = Number.parseInt(String(stdout).split(/\s/)[0] ?? "", 10);
      if (Number.isFinite(n)) return resolve({ bytes: n, partial: Boolean(error && (error as { killed?: boolean }).killed) });
      resolve({ bytes: 0, partial: Boolean(error && (error as { killed?: boolean }).killed) });
    });
  });
}

async function scratchpadDirs(home: string): Promise<string[]> {
  const base = join(home, ".floq/tmp");
  const out: string[] = [];
  try {
    for (const name of await readdir(base)) if (/^claude-\d+$/.test(name)) out.push(join(base, name));
  } catch { /* none */ }
  return out;
}

export interface MeasureOptions { budgetMs: number; concurrency?: number; measure?: typeof duBytes; /** Called after each folder is measured with what is known so far (items measured, the rest in `pending`). */ onProgress?: (usage: Usage) => void }

/** Measures every category within a time budget. Never throws: a path that cannot be read counts as 0. Results are published as they arrive. */
export async function measureUsage(home: string, options: MeasureOptions): Promise<Usage> {
  const started = Date.now();
  const measure = options.measure ?? duBytes;
  const deadline = started + options.budgetMs;
  const jobs: { key: UsageKey; path: string }[] = [];
  const remaining = new Map<UsageKey, number>();
  for (const spec of SPECS) {
    let paths = spec.key === "scratchpads" ? await scratchpadDirs(home) : spec.paths.map((p) => join(home, p));
    if (spec.expand) {
      const expanded: string[] = [];
      for (const p of paths) {
        try { if (!(await lstat(p)).isDirectory()) continue; for (const name of await readdir(p)) expanded.push(join(p, name)); } catch { /* missing */ }
      }
      paths = expanded;
    }
    for (const path of paths) jobs.push({ key: spec.key, path });
    remaining.set(spec.key, paths.length);
  }
  const sums = new Map<UsageKey, { bytes: number; partial: boolean }>();
  const snapshot = (final: boolean): Usage => {
    const items: UsageItem[] = [];
    const pending: string[] = [];
    for (const spec of SPECS) {
      const got = sums.get(spec.key) ?? { bytes: 0, partial: false };
      const waiting = !final && (remaining.get(spec.key) ?? 0) > 0;
      if (waiting) pending.push(spec.key);
      let bytes = got.bytes;
      if (spec.minus) bytes = Math.max(0, bytes - (sums.get(spec.minus)?.bytes ?? 0));
      if (bytes <= 0 && !got.partial && !waiting) continue;
      items.push({ key: spec.key, label: spec.label, bytes, protected: spec.protected, partial: got.partial || waiting || undefined });
    }
    items.sort((a, b) => b.bytes - a.bytes);
    return { at: Date.now(), items, totalBytes: items.reduce((s, i) => s + i.bytes, 0), durationMs: Date.now() - started, pending: final ? undefined : pending };
  };
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const left = deadline - Date.now();
      const slot = sums.get(job.key) ?? { bytes: 0, partial: false };
      sums.set(job.key, slot);
      try {
        if (left <= 500) { slot.partial = true; continue; }
        try { if (!(await lstat(job.path)).isDirectory()) continue; } catch { continue; }
        // One slow folder gets at most 20 s, so the ones after it are still measured.
        const r = await measure(job.path, Math.min(left, 20_000));
        slot.bytes += r.bytes;
        slot.partial ||= r.partial;
      } finally {
        remaining.set(job.key, (remaining.get(job.key) ?? 1) - 1);
        try { options.onProgress?.(snapshot(false)); } catch { /* a listener must not stop the measuring */ }
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 4 }, worker));
  return snapshot(true);
}

/** Per-user cache with stale-while-revalidate: callers get the last measurement at once; a refresh runs in the background, one at a time per user. */
export class UsageCache {
  private readonly values = new Map<string, Usage>();
  private readonly inflight = new Map<string, Promise<Usage>>();
  constructor(private readonly measure: (home: string) => Promise<Usage> = (home) => measureUsage(home, { budgetMs: 45_000 }), private readonly ttlMs = 30 * 60_000) {}
  peek(userId: string): Usage | null { return this.values.get(userId) ?? null; }
  seed(userId: string, usage: Usage): void { if (!this.values.has(userId)) this.values.set(userId, usage); }
  isStale(userId: string, now = Date.now()): boolean { const v = this.values.get(userId); return !v || now - v.at > this.ttlMs; }
  isMeasuring(userId: string): boolean { return this.inflight.has(userId); }
  /** Starts a measurement unless one is running; resolves when it finishes. */
  refresh(userId: string, home: string): Promise<Usage> {
    const running = this.inflight.get(userId);
    if (running) return running;
    const p = this.measure(home).then((u) => { this.values.set(userId, u); return u; }).finally(() => { this.inflight.delete(userId); });
    this.inflight.set(userId, p);
    p.catch(() => undefined);
    return p;
  }
}
