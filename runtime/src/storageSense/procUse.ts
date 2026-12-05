import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";

/** Where an agent's sandbox sees the user's home (shard.ts SANDBOX_HOME; repeated here so this module needs no native imports). */
const SANDBOX_HOME = "/home/agent";
const PACKAGE_TOOLS = new Set(["npm", "npx", "pnpm", "yarn", "pip", "pip3", "uv", "uvx", "corepack", "bun"]);

export interface ProcUse {
  /** A package manager (npm, npx, pnpm, yarn, pip, uv) is running. */
  packageToolRunning: boolean;
  /** Working directories and open files of every process this user may read (absolute paths as the process sees them). */
  held: Set<string>;
  /** The scan covered every process; false when it hit its limit or deadline (then "nobody holds it" is not proven). */
  complete: boolean;
}

/** Looks at /proc once: which package managers run and which paths processes hold (cwd and open files). Never throws. */
export async function scanProcUse(deadline = Date.now() + 4000, root = "/proc"): Promise<ProcUse> {
  const out: ProcUse = { packageToolRunning: false, held: new Set(), complete: true };
  let pids: string[] = [];
  try { pids = (await readdir(root)).filter((n) => /^\d+$/.test(n)); } catch { return { ...out, complete: false }; }
  let budget = 6000;
  for (const pid of pids) {
    if (Date.now() > deadline || --budget < 0) { out.complete = false; break; }
    try {
      const argv = (await readFile(join(root, pid, "cmdline"), "utf8")).split("\0").filter(Boolean).slice(0, 3);
      if (argv.some((a, i) => (i < 3) && PACKAGE_TOOLS.has(basename(a).replace(/\.(js|mjs|cjs)$/, "")))) out.packageToolRunning = true;
    } catch { /* gone or unreadable */ }
    try { out.held.add(await readlink(join(root, pid, "cwd"))); } catch { /* not ours */ }
    try {
      for (const fd of (await readdir(join(root, pid, "fd"))).slice(0, 512)) {
        try { const t = await readlink(join(root, pid, "fd", fd)); if (t.startsWith("/")) out.held.add(t.replace(/ \(deleted\)$/, "")); } catch { /* closed meanwhile */ }
      }
    } catch { /* not ours */ }
  }
  return out;
}

/** The ways a home-relative path can look to a process: its host path, the sandbox's /home/agent view, and /tmp for the persistent .floq/tmp. */
export function pathAliases(home: string, rel: string): string[] {
  const names = [join(home, rel), join(SANDBOX_HOME, rel)];
  if (rel === ".floq/tmp" || rel.startsWith(".floq/tmp/")) names.push(join("/tmp", rel.slice(".floq/tmp".length)));
  return names;
}

/** Whether any held path is the entry or inside it. Without a complete scan the answer is "unknown" (undefined) unless something was found. */
export function isHeld(use: ProcUse, home: string, rel: string): boolean | undefined {
  const names = pathAliases(home, rel);
  for (const held of use.held) for (const n of names) if (held === n || held.startsWith(n + "/")) return true;
  return use.complete ? false : undefined;
}
