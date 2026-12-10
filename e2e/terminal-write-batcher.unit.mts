// Run: node --experimental-strip-types --test e2e/terminal-write-batcher.unit.mts
import test from "node:test";
import assert from "node:assert/strict";
import { createWriteBatcher } from "../src/lib/terminal-write-batcher.ts";

function setup(opts = {}) {
  const writes: string[] = [];
  const frames = new Map<number, () => void>();
  let n = 0;
  const b = createWriteBatcher(() => ({ write: (d: string) => { writes.push(d); } }), {
    raf: (cb) => { frames.set(++n, cb); return n; },
    caf: (id) => { frames.delete(id); },
    ...opts,
  });
  const tick = () => { const all = [...frames.values()]; frames.clear(); all.forEach((cb) => cb()); };
  return { b, writes, tick };
}

test("chunks in one frame become one ordered write", () => {
  const { b, writes, tick } = setup();
  b.push("a"); b.push("b"); b.push("c");
  assert.deepEqual(writes, []);
  tick();
  assert.deepEqual(writes, ["abc"]);
});

test("flush writes immediately and cancels the frame", () => {
  const { b, writes, tick } = setup();
  b.push("a"); b.flush(); tick();
  assert.deepEqual(writes, ["a"]);
});

test("clear drops queued output; dispose writes it", () => {
  const x = setup(); x.b.push("a"); x.b.clear(); x.tick(); assert.deepEqual(x.writes, []);
  const y = setup(); y.b.push("a"); y.b.dispose(); assert.deepEqual(y.writes, ["a"]);
});

test("a huge backlog flushes without waiting for a frame", () => {
  const { b, writes } = setup({ maxChars: 4 });
  b.push("abcdef");
  assert.deepEqual(writes, ["abcdef"]);
});
