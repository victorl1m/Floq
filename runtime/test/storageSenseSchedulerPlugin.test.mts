import test, { mock } from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugins/storage-sense/index.js";

const HOUR = 3600_000;
function fake(opts: { free?: number; blindKv?: boolean; kv?: Map<string, unknown>; notifyFails?: () => boolean } = {}) {
  const kv = opts.kv ?? new Map<string, unknown>();
  const routes = new Map<string, (a: any) => Promise<any>>();
  const scheduled: { ms: number; fn: () => Promise<void> }[] = [];
  const runs: any[] = [];
  const notes: any[] = [];
  const ctx: any = {
    // blindKv: writes succeed but reads never return anything (a broken store)
    kv: { get: async (u: string, k: string) => (opts.blindKv ? undefined : kv.get(u + k)), set: async (u: string, k: string, v: unknown) => { kv.set(u + k, JSON.parse(JSON.stringify(v ?? null))); } },
    settings: { get: async () => ({}) },
    enabledUserIds: async () => ["u"],
    events: { publish: () => undefined },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    routes: { get: (p: string, h: any) => routes.set("GET" + p, h), post: (p: string, h: any) => routes.set("POST" + p, h) },
    schedule: (ms: number, fn: () => Promise<void>) => { scheduled.push({ ms, fn }); return () => undefined; },
    httpError: (s: number, c: string, m: string) => new Error(c + m),
    storageSense: {
      awakeUserIds: () => ["u"], freePercent: async () => opts.free ?? 50,
      notify: async (_u: string, n: unknown) => { if (opts.notifyFails?.()) throw new Error("down"); notes.push(n); },
      run: async (_u: string, _c: unknown, o: any) => { runs.push(o); return { at: new Date().toISOString(), dryRun: o.dryRun, trigger: o.trigger, durationMs: 1, partial: partial.on, freedBytes: 0, freePercentBefore: 5, counts: { removed: removed.n, kept: 3, failed: 0, attention: 0 }, entries: [], progress: { tmp: { status: "done", scanned: 3, removed: 0, kept: 3, bytes: 0, ms: 1 } } }; },
    },
  };
  const partial = { on: false }; const removed = { n: 0 };
  return { ctx, kv, routes, scheduled, runs, notes, partial, removed };
}
const autos = (f: { runs: any[] }) => f.runs.filter((r) => r.trigger !== "manual").length;
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r)); };
const sweeps = async (f: ReturnType<typeof fake>, n: number) => { for (let i = 0; i < n; i++) await f.scheduled[0].fn(); };

async function started(f: ReturnType<typeof fake>) { await plugin.start!(f.ctx); }

test("a partial run is not restarted every five minutes: the next one is due tomorrow", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const f = fake({ free: 50 });
  try {
    f.partial.on = true;
    await started(f);
    mock.timers.tick(60_000); await flush();
    assert.equal(autos(f), 1);
    await sweeps(f, 12); // an hour of five-minute checks
    assert.equal(autos(f), 1);
    const state = await f.routes.get("GET/state")!({ userId: "u" });
    assert.equal(state.report.partial, true);
    assert.ok(state.report.progress.tmp, "the per-category progress is in the stored report");
  } finally { await plugin.stop?.(); mock.timers.reset(); }
});

test("no rerun loop even when the store never gives back what was written (kept in memory)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const f = fake({ free: 5, blindKv: true });
  try {
    await started(f);
    mock.timers.tick(60_000); await flush();
    assert.equal(autos(f), 1);
    await sweeps(f, 12);
    assert.equal(autos(f), 1, "the last attempt is remembered in memory");
  } finally { await plugin.stop?.(); mock.timers.reset(); }
});

test("low disk: no rerun when the last complete run found nothing to remove; a partial or productive one retries at most hourly", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const longAgo = Date.now() - 3 * HOUR;
  try {
    const empty = fake({ free: 4 });
    empty.kv.set("ulastRunAt", longAgo); empty.kv.set("ulastAttemptAt", longAgo);
    empty.kv.set("ulastResult", { at: longAgo, partial: false, removed: 0, failed: 0 });
    await started(empty); await sweeps(empty, 3); await plugin.stop?.();
    assert.equal(autos(empty), 0, "the host disk is full but this user has nothing to free");
    const state = await empty.routes.get("GET/state")!({ userId: "u" });
    assert.equal(state.lowSpace, true); assert.equal(state.lowSpaceUnfixable, true);

    const part = fake({ free: 4 });
    part.kv.set("ulastRunAt", longAgo); part.kv.set("ulastAttemptAt", longAgo);
    part.kv.set("ulastResult", { at: longAgo, partial: true, removed: 0, failed: 0 });
    await started(part); await sweeps(part, 5); await plugin.stop?.();
    assert.equal(autos(part), 1);
    assert.equal(part.runs[0].trigger, "low-space");
  } finally { await plugin.stop?.(); mock.timers.reset(); }
});

test("disk alerts: once per level per day, persisted across restarts, and not repeated when the store is blind", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const kv = new Map<string, unknown>();
    const a = fake({ free: 5, kv });
    await started(a);
    await sweeps(a, 6);
    assert.equal(a.notes.length, 1, "one error alert, not one per check");
    assert.equal(a.notes[0].level, "error");
    await plugin.stop?.();
    const restarted = fake({ free: 5, kv });
    await started(restarted);
    await sweeps(restarted, 4);
    assert.equal(restarted.notes.length, 0, "after a restart it is still the same day");
    await plugin.stop?.();

    const blind = fake({ free: 15, blindKv: true });
    await started(blind);
    await sweeps(blind, 6);
    assert.equal(blind.notes.length, 1, "warning once");
    await plugin.stop?.();

    const flaky = fake({ free: 5, notifyFails: (() => { let n = 0; return () => ++n === 1; })() });
    await started(flaky);
    await sweeps(flaky, 3);
    assert.equal(flaky.notes.length, 1, "a notification that failed is retried at the next check, then not again");
  } finally { await plugin.stop?.(); mock.timers.reset(); }
});
