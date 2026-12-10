import { useState } from "react";
import { IconAlertTriangle, IconClockHour4, IconEye, IconLock, IconRefresh, IconTrash } from "@tabler/icons-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Badge, Button, Checkbox, cn } from "@/plugins/kit";

export interface Entry { category: string; label: string; action: "removed" | "would-remove" | "kept" | "failed"; reason: string; detail: string; bytes?: number; bytesApprox?: boolean; attention?: boolean }
export interface CategoryProgress { status: "done" | "partial" | "skipped" | "off" | "timeout"; scanned: number; removed: number; kept: number; bytes: number; ms: number }
export interface Report { at: string; dryRun: boolean; trigger: string; durationMs: number; partial: boolean; freedBytes: number; scanned?: number; byCategory?: Record<string, { count: number; bytes: number }>; counts: { removed: number; kept: number; failed: number; attention: number }; progress?: Record<string, CategoryProgress>; entries: Entry[] }
export interface UsageItem { key: string; label: string; bytes: number; protected: boolean; partial?: boolean }
/** A run that claims to be going for longer than this is stale: the panel does not show "Cleaning…" for it. */
export const ACTIVITY_MAX_MS = 15 * 60_000;
export interface FolderEntry { label: string; path: string; bytes: number; root: "home" | "tmp" }
export interface TopFolders { at: number; entries: FolderEntry[]; partial: boolean; unreadable: number; durationMs: number }
/** The effective per-category thresholds: days idle, or MB for the package-cache cap. 0 = the category is off. */
export interface Thresholds { worktreeDays: number; branchDays: number; scratchpadDays: number; buildDays: number; attachmentDays: number; tmpDays: number; historyDays: number; checkpointDays: number; cacheMaxMB: number; orphanDays: number; siblingDays?: number; gradleDays?: number; lowSpacePercent: number }
export interface HistoryItem { at: string; trigger: string; dryRun: boolean; status: "ok" | "partial" | "failed" | "error"; durationMs: number; scanned: number; removed: number; failed: number; freedBytes: number; freeBefore: number | null; freeAfter: number | null; error?: string }
export interface StorageSenseState {
  mode: "off" | "report" | "clean";
  awake: boolean;
  freePercent: number | null;
  disk: { totalBytes: number; freeBytes: number } | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
  report: Report | null;
  analysis: { at: string; report: Report } | null;
  usage: { at: number; items: UsageItem[]; totalBytes: number; /** Categories still being measured (partial results while a measurement runs). */ pending?: string[] } | null;
  config?: Thresholds;
  folders?: TopFolders | null;
  history: HistoryItem[];
  lastError: { at: string; trigger: string; message: string } | null;
  activity: { kind: "clean" | "preview" | "scan"; trigger: string; startedAt: number; progress?: Record<string, CategoryProgress> } | null;
  lowSpace: boolean;
  /** Low disk, but the last complete run found nothing of this user's to remove. */
  lowSpaceUnfixable?: boolean;
}

export const CATEGORY: Record<string, string> = { worktree: "Merged worktrees", branch: "Orphan branches", scratchpad: "Agent scratchpads", build: "Build output", attachment: "Uploaded attachments", tmp: "Temp files", history: "Session history", checkpoint: "Old checkpoints", pkgcache: "Package caches", orphan: "Leftover worktree folders", sibling: "Sibling git worktrees", gradle: "Gradle caches" };

/** The rule of one category as the settings hold it: "idle 30 d", "over 2 GB", or "off". */
export function rule(key: string, config: Thresholds | undefined): string | null {
  if (!config) return null;
  const v = { worktree: config.worktreeDays, branch: config.branchDays, scratchpad: config.scratchpadDays, build: config.buildDays, attachment: config.attachmentDays, tmp: config.tmpDays, history: config.historyDays, checkpoint: config.checkpointDays, pkgcache: config.cacheMaxMB, orphan: config.orphanDays, sibling: config.siblingDays, gradle: config.gradleDays }[key];
  if (v === undefined) return null;
  if (!v) return "off";
  return key === "pkgcache" ? `over ${size(v * 1024 * 1024)}` : `idle ${v} d`;
}
const STATUS: Record<CategoryProgress["status"], string> = { done: "done", partial: "partial", skipped: "not reached", off: "off", timeout: "timed out" };
const MODE: Record<StorageSenseState["mode"], string> = { off: "Off", report: "Report only", clean: "Cleaning automatically" };
const TRIGGER: Record<string, string> = { schedule: "Daily run", "low-space": "Low-space run", manual: "Manual" };

export function size(n?: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function when(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const same = d.toDateString() === new Date(now).toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return ms - now < 60_000 ? "soon" : same ? `today ${time}` : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

function Section({ title, aside, children, id }: { title: string; aside?: React.ReactNode; children: React.ReactNode; id?: string }) {
  return (
    <section className="space-y-1.5" id={id}>
      <div className="flex items-baseline justify-between gap-2"><h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>{aside}</div>
      {children}
    </section>
  );
}

/** Reclaimable bytes per category from the latest preview, falling back to its entries when an older report has no summary. */
export function reclaimable(state: StorageSenseState): { key: string; count: number; bytes: number }[] {
  const report = state.analysis?.report;
  if (!report) return [];
  const by = report.byCategory ?? {};
  return Object.keys(CATEGORY).map((key) => ({ key, count: by[key]?.count ?? 0, bytes: by[key]?.bytes ?? 0 })).filter((r) => r.count > 0).sort((a, b) => b.bytes - a.bytes);
}

export interface ViewProps {
  state: StorageSenseState;
  busy: "preview" | "clean" | null;
  expanded?: boolean;
  onScan: () => void;
  onClean: (categories: string[]) => void;
  now?: number;
}

/** Storage manager: disk bar, what uses the space, what can be reclaimed (tick to choose), last run, history, schedule. Pure: state in, callbacks out. */
export function StorageSenseView({ state, busy, expanded = false, onScan, onClean, now = Date.now() }: ViewProps) {
  const rec = reclaimable(state);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const picked = rec.filter((r) => !unticked.has(r.key));
  const total = picked.reduce((s, r) => s + r.bytes, 0);
  const activity = state.activity && now - state.activity.startedAt < ACTIVITY_MAX_MS ? state.activity : null;
  const running = busy !== null || activity !== null;
  const lastRun = state.history.find((h) => !h.dryRun) ?? null;
  const progress = (running ? activity?.progress : undefined) ?? state.report?.progress ?? state.analysis?.report.progress;
  const usedPct = state.disk ? Math.round(((state.disk.totalBytes - state.disk.freeBytes) / state.disk.totalBytes) * 1000) / 10 : state.freePercent !== null ? Math.round((100 - state.freePercent) * 10) / 10 : null;
  const usage = state.usage?.items ?? [];
  const maxUsage = Math.max(1, ...usage.map((u) => u.bytes));
  const pending = new Set(running ? state.usage?.pending ?? [] : []);
  const last = state.report;
  const analysisReport = state.analysis?.report;
  const history = expanded ? state.history : state.history.slice(0, 4);
  const toggle = (key: string) => setUnticked((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });

  return (
    <div className="space-y-4" data-testid="storage-sense-panel">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">Storage
            {running ? <Badge variant="secondary" data-testid="ss-running">{activity?.kind === "clean" || busy === "clean" ? "Cleaning…" : "Scanning…"}</Badge>
              : state.lastError ? <Badge variant="destructive">Last run failed</Badge>
              : state.lowSpace ? <Badge variant="destructive">Low space</Badge> : null}
          </div>
          <p className="text-xs text-muted-foreground">Storage Sense removes what agents leave behind. It never touches running agents, Artifacts or unsaved work.</p>
        </div>
        <Button size="sm" variant="outline" disabled={running || !state.awake} onClick={onScan}>{running ? <IconRefresh className="animate-spin" /> : <IconEye />} Preview</Button>
      </div>

      {usedPct !== null && (
        <Section title="Disk" aside={<span className={cn("text-xs tabular-nums", state.lowSpace ? "text-destructive" : "text-muted-foreground")} data-testid="ss-free">{state.freePercent !== null ? `${state.freePercent}% free` : ""}{state.disk ? ` · ${size(state.disk.freeBytes)} of ${size(state.disk.totalBytes)}` : ""}</span>}>
          <div role="progressbar" aria-label="Disk used" aria-valuenow={usedPct} aria-valuemin={0} aria-valuemax={100} className="h-2 overflow-hidden rounded-full bg-muted">
            <div data-level={usedPct >= 90 ? "error" : usedPct >= 80 ? "warning" : "ok"} className={cn("h-full rounded-full", usedPct >= 90 || state.lowSpace ? "bg-destructive" : usedPct >= 80 ? "bg-amber-500" : "bg-primary")} style={{ width: `${Math.min(100, usedPct)}%` }} />
          </div>
          <p className="text-xs text-muted-foreground">{state.disk ? `${size(state.disk.totalBytes - state.disk.freeBytes)} used (${usedPct}%)` : `${usedPct}% used`}</p>
        </Section>
      )}

      {state.lowSpace && state.lowSpaceUnfixable && <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground" data-testid="ss-unfixable">The disk is low, but Storage Sense found nothing of yours it may remove. The space is held by other users of this disk or by data it never touches (projects, Artifacts).</p>}
      {!state.awake && <p className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground" data-testid="ss-asleep"><IconLock size={14} />Your workspace is asleep or locked, so nothing can be measured or cleaned now. {state.usage ? "Showing the last known sizes." : "Sizes appear once it is awake."}</p>}
      {state.lastError && (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive" data-testid="ss-error">
          <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
          <div className="min-w-0"><div className="font-medium">The last {TRIGGER[state.lastError.trigger]?.toLowerCase() ?? "run"} failed ({ago(Date.parse(state.lastError.at), now)})</div><div className="break-words opacity-90">{state.lastError.message}</div></div>
        </div>
      )}

      <Section title="What is using space" aside={state.usage ? <span className="text-xs text-muted-foreground">as of {ago(state.usage.at, now)}</span> : undefined}>
        {usage.length === 0 ? <p className="text-sm text-muted-foreground">{running ? "Measuring…" : "No sizes yet. Press Preview to measure."}</p> : (
          <ul className="space-y-1.5" data-testid="ss-usage">
            {usage.map((u) => (
              <li key={u.key} className="text-[13px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5"><span className="truncate">{u.label}</span>{u.protected && <span title="Storage Sense never removes this" aria-label="Never removed"><IconLock size={11} className="text-muted-foreground" /></span>}</span>
                  <span className="tabular-nums text-muted-foreground" data-testid={pending.has(u.key) ? "ss-usage-pending" : undefined}>{pending.has(u.key) ? (u.bytes > 0 ? `≥ ${size(u.bytes)} · measuring…` : "measuring…") : `${u.partial ? "≥ " : ""}${size(u.bytes)}`}</span>
                </div>
                <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full", u.protected ? "bg-muted-foreground/40" : "bg-primary/70")} style={{ width: `${Math.max(2, (u.bytes / maxUsage) * 100)}%` }} /></div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Biggest folders" id="ss-folders" aside={state.folders ? <span className="text-xs text-muted-foreground">as of {ago(state.folders.at, now)}{state.folders.partial ? " · partial" : ""}</span> : undefined}>
        {!state.folders || state.folders.entries.length === 0 ? <p className="text-sm text-muted-foreground">{running ? "Measuring…" : "Press Preview to find the biggest folders, hidden ones included."}</p> : (
          <>
            <ul className="space-y-1.5" data-testid="ss-folders-list">
              {state.folders.entries.slice(0, 15).map((f) => (
                <li key={f.root + f.path} className="text-[13px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-mono text-xs" title={f.label}>{f.label}</span>
                    <span className="tabular-nums text-muted-foreground">{size(f.bytes)}</span>
                  </div>
                  <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary/60" style={{ width: `${Math.max(2, (f.bytes / Math.max(1, state.folders!.entries[0].bytes)) * 100)}%` }} /></div>
                </li>
              ))}
            </ul>
            {(state.folders.partial || state.folders.unreadable > 0) && <p className="text-xs text-muted-foreground" data-testid="ss-folders-note">{state.folders.partial ? "Measuring ran out of time, so sizes are lower bounds. " : ""}{state.folders.unreadable > 0 ? `${state.folders.unreadable} folder(s) could not be read.` : ""}</p>}
          </>
        )}
      </Section>

      {progress && Object.keys(progress).length > 0 && (
        <Section title={running && activity?.progress ? "Progress" : "Last run by category"} id="ss-progress">
          <ul className="divide-y divide-border rounded-md border border-border text-[13px]" data-testid="ss-progress-list">
            {Object.keys(CATEGORY).filter((k) => progress[k]).map((k) => (
              <li key={k} className="flex items-center gap-2 px-2.5 py-1.5" data-status={progress[k].status}>
                <span className="min-w-0 flex-1 truncate">{CATEGORY[k]}</span>
                <span className="tabular-nums text-xs text-muted-foreground">{progress[k].status === "off" ? "" : `${progress[k].removed} removed · ${progress[k].kept} kept${progress[k].bytes ? ` · ${size(progress[k].bytes)}` : ""}`}</span>
                <Badge variant={progress[k].status === "timeout" ? "destructive" : progress[k].status === "done" ? "outline" : "secondary"}>{STATUS[progress[k].status]}</Badge>
              </li>
            ))}
            {running && activity?.progress && Object.keys(activity.progress).length < Object.keys(CATEGORY).length && <li className="px-2.5 py-1.5 text-xs text-muted-foreground">Still working on the rest…</li>}
          </ul>
        </Section>
      )}

      <Section title="Can be reclaimed" id="ss-reclaim" aside={analysisReport ? <span className="text-xs text-muted-foreground">preview {ago(Date.parse(analysisReport.at), now)}</span> : undefined}>
        {!analysisReport ? <p className="text-sm text-muted-foreground">{running ? "Looking for what is safe to remove…" : "Press Preview to see what Storage Sense could remove. Nothing is deleted by a preview."}</p>
          : rec.length === 0 ? <p className="text-sm text-muted-foreground" data-testid="ss-nothing">Nothing to clean right now. Everything left is recent, in use or has unsaved work{analysisReport.counts.attention ? ` (${analysisReport.counts.attention} kept for you to review)` : ""}.</p>
          : (
            <div className="space-y-2">
              <ul className="divide-y divide-border rounded-md border border-border" data-testid="ss-reclaim-list">
                {rec.map((r) => (
                  <li key={r.key}>
                    <label className="flex cursor-pointer items-center gap-2.5 px-2.5 py-2 text-[13px]">
                      <Checkbox checked={!unticked.has(r.key)} onCheckedChange={() => toggle(r.key)} aria-label={CATEGORY[r.key]} />
                      <span className="flex-1">{CATEGORY[r.key]} <span className="text-muted-foreground">· {r.count} item{r.count === 1 ? "" : "s"}{rule(r.key, state.config) ? ` · ${rule(r.key, state.config)}` : ""}</span></span>
                      <span className="tabular-nums text-muted-foreground">{size(r.bytes)}</span>
                    </label>
                  </li>
                ))}
              </ul>
              <Button size="sm" className="w-full" disabled={running || !state.awake || picked.length === 0} onClick={() => setConfirm(true)}><IconTrash /> Clean {size(total)}</Button>
            </div>
          )}
      </Section>

      {analysisReport && analysisReport.entries.some((e) => e.attention) && (
        <Section title="Kept for you to review">
          <ul className="divide-y divide-border rounded-md border border-border" data-testid="ss-attention">
            {analysisReport.entries.filter((e) => e.attention).slice(0, 6).map((e) => (
              <li key={e.category + e.label} className="flex items-start gap-2 px-2.5 py-1.5 text-[13px]">
                <IconAlertTriangle size={14} className="mt-0.5 shrink-0 text-destructive" />
                <div className="min-w-0 flex-1"><div className="truncate font-mono text-xs" title={e.label}>{e.label}</div><div className="text-muted-foreground">{e.detail}</div></div>
                <span className="text-xs tabular-nums text-muted-foreground">{e.bytes ? `${e.bytesApprox ? "≥ " : ""}${size(e.bytes)}` : e.bytesApprox ? "size unknown" : ""}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {state.config && (
        <Section title="Rules" id="ss-rules">
          <ul className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-[13px]" data-testid="ss-rules-list">
            {Object.keys(CATEGORY).map((key) => (
              <li key={key} className="flex items-baseline justify-between gap-2"><span className="truncate">{CATEGORY[key]}</span><span className={cn("tabular-nums", rule(key, state.config) === "off" ? "text-muted-foreground/60" : "text-muted-foreground")}>{rule(key, state.config)}</span></li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">Change them in the Storage Sense settings; 0 turns a rule off.</p>
        </Section>
      )}

      <Section title="Schedule">
        <p className="text-sm text-muted-foreground" data-testid="ss-schedule">
          <span className="text-foreground">{MODE[state.mode]}</span>
          {state.nextRunAt !== null && <> · next run {state.awake ? when(state.nextRunAt, now) : "when your workspace wakes"}</>}
        </p>
        {last ? (
          <p className="text-sm" data-testid="ss-last">
            Last cleanup {ago(Date.parse(last.at), now)} ({TRIGGER[last.trigger]?.toLowerCase() ?? last.trigger}): {last.counts.removed === 0 && last.counts.failed === 0 ? "nothing needed removing" : <>{last.dryRun ? "could remove" : "removed"} <b>{last.counts.removed}</b> item{last.counts.removed === 1 ? "" : "s"}{last.freedBytes ? <>, freed <b>{size(last.freedBytes)}</b></> : null}</>}
            {last.counts.failed ? `, ${last.counts.failed} failed` : ""}{last.partial ? " · stopped at its time limit, continues next run" : ""}
          </p>
        ) : lastRun ? (
          <p className={cn("text-sm", lastRun.status === "error" && "text-destructive")} data-testid="ss-last-run">
            Last run {ago(Date.parse(lastRun.at), now)} ({TRIGGER[lastRun.trigger]?.toLowerCase() ?? lastRun.trigger}): {lastRun.status === "error" ? `failed: ${lastRun.error ?? "unknown error"}` : `${lastRun.status === "partial" ? "stopped at its time limit; " : ""}removed ${lastRun.removed} item${lastRun.removed === 1 ? "" : "s"}${lastRun.freedBytes ? `, freed ${size(lastRun.freedBytes)}` : ""}`}
          </p>
        ) : <p className="flex items-center gap-1.5 text-sm text-muted-foreground" data-testid="ss-never"><IconClockHour4 size={14} />No automatic cleanup has finished yet.</p>}
      </Section>

      {history.length > 0 && (
        <Section title="History">
          <ul className="divide-y divide-border rounded-md border border-border text-[13px]" data-testid="ss-history">
            {history.map((h) => (
              <li key={h.at + h.trigger} className="flex items-center gap-2 px-2.5 py-1.5">
                <Badge variant={h.status === "error" || h.status === "failed" ? "destructive" : "outline"}>{h.status === "error" ? "error" : h.dryRun ? "preview" : h.status === "partial" ? "partial" : "done"}</Badge>
                <span className="min-w-0 flex-1 truncate" title={h.error}>{h.error ?? `${TRIGGER[h.trigger] ?? h.trigger}: ${h.dryRun ? "could remove" : "removed"} ${h.removed}${h.freedBytes ? ` (${size(h.freedBytes)})` : ""}`}</span>
                <span className="text-xs text-muted-foreground">{ago(Date.parse(h.at), now)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {expanded && analysisReport && analysisReport.entries.length > 0 && (
        <Section title="Details of the last preview">
          <ul className="divide-y divide-border rounded-md border border-border" data-testid="ss-entries">
            {analysisReport.entries.slice(0, 80).map((e) => (
              <li key={e.category + e.label} className="flex items-start gap-3 px-2.5 py-1.5 text-[13px]">
                <Badge variant={e.attention ? "destructive" : e.action === "kept" ? "secondary" : "outline"}>{e.action === "would-remove" ? "would remove" : e.action}</Badge>
                <div className="min-w-0 flex-1"><div className="truncate font-mono text-xs">{e.label}</div><div className="text-muted-foreground">{e.detail}</div></div>
                <span className="text-xs text-muted-foreground">{e.bytes ? `${e.bytesApprox ? "≥ " : ""}${size(e.bytes)}` : e.bytesApprox ? "size unknown" : ""}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clean {size(total)}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes {picked.reduce((s, r) => s + r.count, 0)} item(s): {picked.map((r) => CATEGORY[r.key].toLowerCase()).join(", ")}. Anything with unsaved work or commits that are not on a remote, running agents and Artifacts are always kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => onClean(picked.map((r) => r.key))}>Clean {size(total)}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
