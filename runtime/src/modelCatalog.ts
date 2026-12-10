import { execFile } from "node:child_process";
import type { ModelEntry } from "./config.js";

/** `opencode models` prints one provider/model id per line (models.dev ids); anything else (warnings, blank lines) is dropped. */
export function parseOpencodeModels(text: string): ModelEntry[] {
  const seen = new Map<string, ModelEntry>();
  for (const raw of text.split(/\r?\n/)) {
    const id = raw.trim();
    if (!/^[A-Za-z0-9][\w.-]*(\/[\w.:@+-]+)+$/.test(id) || id.length > 160) continue;
    if (!seen.has(id)) seen.set(id, { id, label: id });
  }
  return [...seen.values()];
}

/** `agy models` prints "id<TAB>label" lines after a "Fetching available models..." notice. */
export function parseAgyModels(text: string): ModelEntry[] {
  const seen = new Map<string, ModelEntry>();
  for (const raw of text.split(/\r?\n/)) {
    const [id, ...rest] = raw.split("\t");
    const label = rest.join(" ").trim();
    if (!id || !label || !/^[\w.-]{1,96}$/.test(id.trim())) continue;
    if (!seen.has(id.trim())) seen.set(id.trim(), { id: id.trim(), label: label.slice(0, 128) });
  }
  return [...seen.values()];
}

export function runCli(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

/**
 * A provider's own model list, cached with a TTL. When the CLI cannot be run (or prints nothing usable) the configured list is
 * returned instead and retried sooner; `live` says which one the last answer was.
 */
export class CliModelCatalog {
  private cache: { models: ModelEntry[]; expiresAt: number; live: boolean } | null = null;
  private inflight: Promise<ModelEntry[]> | null = null;

  constructor(
    private readonly run: () => Promise<string>,
    private readonly parse: (text: string) => ModelEntry[],
    private readonly fallback: ModelEntry[],
    private readonly ttlMs = 5 * 60_000,
    private readonly failTtlMs = 30_000,
  ) {}

  get live(): boolean { return this.cache?.live ?? false; }

  get(): Promise<ModelEntry[]> {
    if (this.cache && this.cache.expiresAt > Date.now()) return Promise.resolve(this.cache.models);
    if (this.inflight) return this.inflight;
    const request: Promise<ModelEntry[]> = this.run()
      .then((text) => this.parse(text))
      .then((models) => (models.length ? { models, live: true } : { models: this.fallback, live: false }), () => ({ models: this.fallback, live: false }))
      .then(({ models, live }) => {
        this.cache = { models, live, expiresAt: Date.now() + (live ? this.ttlMs : this.failTtlMs) };
        return models;
      })
      .finally(() => { if (this.inflight === request) this.inflight = null; });
    this.inflight = request;
    return request;
  }

  invalidate(): void { this.cache = null; }
}

/** Error text for an unknown model id: names the id and lists every valid one. */
export function invalidModelMessage(provider: string, requested: unknown, models: ModelEntry[]): string {
  return "model " + JSON.stringify(String(requested)) + " is not available for provider " + provider + "; nothing was started. Valid model ids: default"
    + (models.length ? ", " + models.map((m) => m.id).join(", ") : "");
}

/** The provider/model of the newest message record in an opencode database (data JSON rows, oldest to newest). */
export function opencodeModelFromRows(rows: string[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    try {
      const data = JSON.parse(rows[i]) as Record<string, unknown>;
      const nested = data.model && typeof data.model === "object" ? data.model as Record<string, unknown> : null;
      const providerID = typeof data.providerID === "string" ? data.providerID : typeof nested?.providerID === "string" ? nested.providerID : "";
      const modelID = typeof data.modelID === "string" ? data.modelID : typeof nested?.modelID === "string" ? nested.modelID : "";
      if (providerID && modelID) return providerID + "/" + modelID;
    } catch { /* skip malformed row */ }
  }
  return null;
}

/** Read the model opencode recorded for this session (node:sqlite, read-only). null when there is no record yet or sqlite is unavailable. */
export async function readOpencodeModel(dbPath: string): Promise<string | null> {
  try {
    const sqlite = await import("node:sqlite" as string) as { DatabaseSync: new (path: string, options?: Record<string, unknown>) => { prepare(sql: string): { all(): Array<{ data: unknown }> }; close(): void } };
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT data FROM message ORDER BY time_created ASC").all();
      return opencodeModelFromRows(rows.map((r) => String(r.data)));
    } finally { db.close(); }
  } catch { return null; }
}

export interface AgyLogModel {
  /** Label of the last "Propagating selected model override" line. */
  label: string | null;
  /** The requested id the CLI said it does not recognise (it then runs another model). */
  rejected: boolean;
}

/** agy logs "failed to apply model override: ... model X is not recognized" and then silently runs another model. */
export function parseAgyLog(text: string, requestedId: string): AgyLogModel {
  let label: string | null = null;
  let rejected = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.includes("failed to apply model override") && line.includes("model " + requestedId + " is not recognized")) rejected = true;
    const m = /Propagating selected model override to backend: label="([^"]+)"/.exec(line);
    if (m) label = m[1];
  }
  return { label, rejected };
}

export interface ModelVerdict {
  /** What the provider actually runs, as the provider recorded it (opencode provider/model, or an agy label). */
  actual: string;
  /** Canonical id of the actual model (catalog id when resolvable), lowercase; the key for per-model dedupe. */
  actualId: string;
  /** True when it resolves to a different model than the requested one. */
  mismatch: boolean;
}

/** No explicit model (CLI default): nothing to compare against. */
export function isDefaultModel(requested: string | null | undefined): boolean {
  const r = (requested ?? "").trim().toLowerCase();
  return r === "" || r === "default";
}

/** Map an id or a display label to the catalog id (case-insensitive, both directions). Null when it is neither. */
export function resolveCatalogId(value: string, catalog: ModelEntry[]): string | null {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  const hit = catalog.find((m) => m.id.toLowerCase() === v) ?? catalog.find((m) => m.label.trim().toLowerCase() === v);
  return hit ? hit.id.toLowerCase() : null;
}

/** Canonical id: the catalog id for a known id or label; otherwise the value itself when it looks like an id (no spaces); null when it is an unknown label. */
function canonicalId(value: string, catalog: ModelEntry[]): string | null {
  const known = resolveCatalogId(value, catalog);
  if (known) return known;
  const v = value.trim().toLowerCase();
  return v && !/\s/.test(v) ? v : null;
}

/** opencode ids are provider/model; a bare requested model matches any provider's record of it. */
function sameOpencodeModel(requested: string, actual: string): boolean {
  const r = requested.trim().toLowerCase();
  const a = actual.trim().toLowerCase();
  if (r === a) return true;
  if (!r.includes("/")) return a.endsWith("/" + r);
  if (!a.includes("/")) return r.endsWith("/" + a);
  return false;
}

/**
 * Compare the requested model with the provider's own record after normalising both through the catalog. A verdict is only
 * returned when the actual model is known; it is a mismatch only when it resolves to a different id. Unknown or unparseable
 * records give null (no warning), and a default (no explicit) model never mismatches.
 */
export function judgeModel(provider: "opencode" | "antigravity", requested: string | null, actual: string | AgyLogModel | null, catalog: ModelEntry[]): ModelVerdict | null {
  if (isDefaultModel(requested) || !actual) return null;
  const want = requested as string;
  if (provider === "opencode") {
    const a = String(actual).trim();
    if (!a) return null;
    const wantId = resolveCatalogId(want, catalog) ?? want;
    const actualId = resolveCatalogId(a, catalog) ?? a.toLowerCase();
    return { actual: a, actualId, mismatch: !sameOpencodeModel(wantId, actualId) };
  }
  const log = actual as AgyLogModel;
  const wantId = canonicalId(want, catalog);
  if (log.rejected) return { actual: log.label ?? "another model", actualId: log.label ? (canonicalId(log.label, catalog) ?? log.label.toLowerCase()) : "rejected", mismatch: true };
  if (!log.label) return null;
  const actualId = canonicalId(log.label, catalog);
  if (!actualId || !wantId) return null; // a label the catalog does not know: cannot tell, do not warn
  return { actual: log.label, actualId, mismatch: actualId !== wantId };
}

/** What to do when the provider's record is known: nothing, warn loudly, or (--fallback pause) stop the session. */
export function modelAction(verdict: ModelVerdict | null, fallbackMode: string | null | undefined): "ok" | "warn" | "pause" {
  if (!verdict || !verdict.mismatch) return "ok";
  return fallbackMode === "pause" ? "pause" : "warn";
}

export function modelWarning(requested: string, verdict: ModelVerdict): string {
  return "requested model " + requested + " is not what runs: the provider is using " + verdict.actual;
}
