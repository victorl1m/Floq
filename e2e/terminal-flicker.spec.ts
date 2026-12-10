import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const base = 'https://runtime.terminal-flicker.test';
const user = { id: 'u1', name: 'Ari', email: 'ari@example.test' };
const shell = (id: string) => ({ id, provider: 'shell', title: 'Terminal', state: 'running', cwd: '/home/ari', projectId: null, worktreeId: null, branch: null, cols: 80, rows: 24, createdAt: '2026-11-12T00:00:00Z', startedAt: '2026-11-12T00:00:01Z', endedAt: null, exitCode: null, signal: null, pid: null, seq: 0, bufferedBytes: 0, droppedBytes: 0, resumeCount: 0 });
const shots = process.env.FLOQ_ARTIFACTS_DIR ?? '.tmp/shots';

test('a heavy TUI redraw stream keeps one terminal, batches writes and never refit-loops', async ({ page }) => {
  await page.addInitScript(({ user, base }) => {
    localStorage.setItem('floq.connection', JSON.stringify({ baseUrl: base, token: 't', user }));
    const w = window as unknown as { __sent: string[]; __ws: FakeWs | null; __emit: (f: unknown) => void };
    w.__sent = []; w.__ws = null;
    class FakeWs {
      static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
      onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null; onclose: (() => void) | null = null; onerror: (() => void) | null = null;
      readyState = 0;
      constructor(public url: string) { w.__ws = this; setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
      send(d: string) { w.__sent.push(d); }
      close() { this.readyState = 3; }
      addEventListener() {} removeEventListener() {}
    }
    w.__emit = (f) => w.__ws?.onmessage?.({ data: JSON.stringify(f) });
    (window as unknown as { WebSocket: unknown }).WebSocket = FakeWs;
  }, { user, base });
  await page.route(base + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let value: unknown = {};
    if (path === '/api/auth/get-session') value = { user };
    else if (path === '/v1/info') value = { server: { name: 'floq-runtime', version: '0', startedAt: '2026-11-12T00:00:00Z', providers: ['shell'], maxSessions: 9, activeSessions: 0 }, providers: [], githubConfigured: false };
    else if (path === '/v1/organizations') value = { organizations: [{ id: 'personal', name: 'p', slug: 'p', role: 'owner', personal: true, members: [] }] };
    else if (path === '/v1/projects') value = { projects: [] };
    else if (path === '/v1/sessions') value = { sessions: [shell('s0')] };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
  });
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('/e2e/harness/terminal-flicker.html');
  await expect(page.locator('.xterm-screen')).toBeVisible();
  await page.evaluate(() => (window as any).__emit({ type: 'hello', session: { startedAt: '2026-11-12T00:00:01Z', seq: 0, state: 'running', id: 's0', provider: 'shell', title: 'Terminal', cols: 80, rows: 24 } }));
  await page.locator('.xterm-screen').evaluate((el) => el.setAttribute('data-probe', 'first'));
  const before = await page.evaluate(() => ({ ...(window as any).__term, sent: (window as any).__sent.length }));
  mkdirSync(shots, { recursive: true });

  // Claude-Code-like workload: 400 repaints, each a burst of small websocket frames inside a 2026 sync span.
  const FRAMES = 400, PER = 6;
  await page.evaluate(async ({ FRAMES, PER }) => {
    const w = window as any;
    let seq = 0;
    const emit = (data: string) => w.__emit({ type: 'output', seq: ++seq, data });
    for (let i = 0; i < FRAMES; i++) {
      emit('\x1b[?2026h\x1b[H');
      for (let r = 0; r < PER; r++) emit(`\x1b[${r + 1};1H\x1b[2Kframe ${i} row ${r} ${'#'.repeat(30)}`);
      emit('\x1b[?2026l');
      if (i % 50 === 49) await new Promise((res) => requestAnimationFrame(() => res(null)));
    }
  }, { FRAMES, PER });
  await expect(page.locator('.xterm-rows')).toContainText('frame 399 row 5');
  await page.screenshot({ path: shots + '/terminal-flicker-after.png' });

  const after = await page.evaluate(() => ({ ...(window as any).__term, sent: (window as any).__sent.length }));
  const total = FRAMES * (PER + 2);
  // The same xterm instance and DOM survived the whole stream.
  expect(after.created).toBe(before.created);
  expect(await page.locator('.xterm-screen').getAttribute('data-probe')).toBe('first');
  // Writes are batched per animation frame: far fewer xterm writes than websocket frames.
  const writes = after.writes - before.writes;  expect(writes).toBeLessThan(total / 5);
  // No fit loop: the grid did not change, so no resize was applied or sent to the PTY.
  expect(after.resizes - before.resizes).toBeLessThanOrEqual(1);
  expect(after.sent - before.sent).toBeLessThanOrEqual(1);
});
