// WhatsApp composer: files go to the runtime as a streaming binary upload (POST .../upload, progress per file), the send route takes only an uploadId.
// Runs against a throttled stand-in upload server (e2e/harness/waha-upload-server.ts) so progress and cancel are real XHR behaviour. Big files are sparse
// temp files (nothing is written to disk) picked by path, since Playwright refuses in-memory buffers over 50 MB.
// Screenshots (light and dark): composer with tray, drop overlay, sent photo with caption, sent document with caption -> WAHA_SHOTS (default: the Artifacts folder).
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startUploadServer, type UploadServer } from './harness/waha-upload-server';

const shots = process.env.WAHA_SHOTS ?? '/home/agent/Artifacts/1151cd0e-3578-48c7-8816-0d0c82f16a7f';
const MB = 1024 * 1024;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8CAFQ0nCQCCmQ/h/mNylAAAAABJRU5ErkJggg==', 'base64');
const dir = mkdtempSync(path.join(tmpdir(), 'waha-upload-'));
function sparse(name: string, bytes: number): string {
  const p = path.join(dir, name), fd = openSync(p, 'w');
  ftruncateSync(fd, bytes);
  closeSync(fd);
  return p;
}

let server: UploadServer;
test.afterEach(async () => { await server?.close(); });

async function open(page: Page, opts: { rate?: number; theme?: string; size?: { width: number; height: number } } = {}) {
  server = await startUploadServer(opts.rate ?? 40 * MB);
  await page.setViewportSize(opts.size ?? { width: 1100, height: 760 });
  await page.goto('/e2e/harness/waha-composer.html?uploadBase=' + encodeURIComponent(server.url) + (opts.theme === 'dark' ? '&theme=dark' : ''));
  await page.locator('.wa-row', { hasText: 'Marina Costa' }).click();
  await expect(page.locator('.wa-composer')).toBeVisible();
  await expect(page.locator('.wa-msg').first()).toBeVisible();
}
const field = (page: Page) => page.locator('.wa-cfield textarea');
const action = (page: Page) => page.locator('.wa-action');
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __uploadCalls: Array<{ path: string; body: Record<string, unknown> }> }).__uploadCalls);
async function attach(page: Page, files: string | string[] | Array<{ name: string; mimeType: string; buffer: Buffer }>) {
  await page.locator('.wa-composer input[type=file]').nth(1).setInputFiles(files as never);
}
async function shot(page: Page, theme: string, name: string) {
  mkdirSync(shots, { recursive: true });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(shots, `waha-upload-${theme}-${name}.png`) });
}
const left = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!.x;
const right = async (page: Page, sel: string) => { const b = (await page.locator(sel).first().boundingBox())!; return b.x + b.width; };

test('a 50 MB file uploads with visible progress, then Send posts only the uploadId (no 3.5 MB error)', async ({ page }) => {
  await open(page, { rate: 12 * MB });
  await attach(page, sparse('apresentacao-final.pdf', 50 * MB));
  const bar = page.locator('.wa-prev [role=progressbar]');
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAccessibleName('Uploading apresentacao-final.pdf');
  await expect(page.locator('.wa-prev-state')).toContainText('Uploading');
  // progress is real and moves: somewhere strictly between the start and the end
  await expect.poll(async () => Number(await bar.getAttribute('aria-valuenow')), { timeout: 15_000 }).toBeGreaterThan(5);
  const mid = Number(await bar.getAttribute('aria-valuenow'));
  expect(mid).toBeLessThan(100);
  await expect(page.locator('.wa-att-bar')).toHaveAttribute('aria-valuenow', /\d+/);
  // sending waits for the upload
  await expect(action(page)).toBeDisabled();
  await field(page).fill('Segue a apresentação');
  await field(page).press('Enter');
  expect(await calls(page)).toHaveLength(0);
  await expect(page.locator('.wa-prev-state')).toBeHidden({ timeout: 30_000 });
  await expect(action(page)).toBeEnabled();
  expect(server.stored).toHaveLength(1);
  expect(server.stored[0]).toMatchObject({ size: 50 * MB, filename: 'apresentacao-final.pdf', mime: 'application/pdf' });
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  await action(page).click();
  await expect.poll(async () => (await calls(page)).length).toBe(1);
  const c = (await calls(page))[0];
  expect(c.path).toBe('/send-media');
  expect(c.body).toMatchObject({ chatId: '5511987654321@c.us', kind: 'document', uploadId: server.stored[0].uploadId, filename: 'apresentacao-final.pdf', caption: 'Segue a apresentação' });
  expect(c.body).not.toHaveProperty('data');
  await expect(page.locator('.wa-msg', { hasText: 'apresentacao-final.pdf' }).last()).toBeVisible();
  await expect(page.getByText(/3\.5 MB/)).toHaveCount(0);
  await expect(page.locator('.wa-att')).toHaveCount(0);
});

test('over the limit: a 101 MB video and a 2.1 GB document are refused with the limit named, and nothing is attached or uploaded', async ({ page }) => {
  await open(page);
  await attach(page, sparse('movie.mp4', 101 * MB));
  const toast = page.locator('[data-sonner-toast]').first();
  await expect(toast).toContainText('movie.mp4 is 101.0 MB; WhatsApp allows up to 100 MB for photos, videos and audio (documents up to 2 GB).');
  await expect(page.locator('.wa-att')).toHaveCount(0);
  await expect(page.locator('.wa-tray')).toHaveCount(0);
  await attach(page, sparse('arquivo-gigante.iso', Math.round(2.1 * 1024 * MB)));
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'arquivo-gigante.iso is 2.1 GB' })).toBeVisible();
  await expect(page.locator('.wa-att')).toHaveCount(0);
  expect(server.stored).toHaveLength(0);
  // a document well over the old 3.5 MB limit and over 100 MB is fine
  await attach(page, sparse('contrato.pdf', 150 * MB));
  await expect(page.locator('.wa-att-chip .wa-att-sel')).toHaveAttribute('title', 'contrato.pdf');
  await expect(page.locator('.wa-prev-doc')).toContainText('150.0 MB');
});

test('cancel during an upload aborts the transfer and leaves nothing behind', async ({ page }) => {
  await open(page, { rate: 1 * MB });
  await attach(page, sparse('video-longo.mp4', 40 * MB));
  const bar = page.locator('.wa-prev [role=progressbar]');
  await expect.poll(async () => Number(await bar.getAttribute('aria-valuenow')), { timeout: 15_000 }).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Cancel upload of video-longo.mp4' }).click();
  await expect(page.locator('.wa-att')).toHaveCount(0);
  await expect(page.locator('.wa-tray')).toHaveCount(0);
  await expect.poll(() => server.aborted).toBe(1);
  expect(server.stored).toHaveLength(0);
  expect(await calls(page)).toHaveLength(0);
  await expect(action(page)).toHaveAttribute('data-mode', 'mic');
});

test('a refused upload shows its message with Retry and Remove; Retry works; removing an uploaded file deletes it', async ({ page }) => {
  await open(page);
  server.failNext = true;
  await attach(page, [{ name: 'foto.png', mimeType: 'image/png', buffer: PNG }]);
  const err = page.locator('.wa-prev-error');
  await expect(err).toContainText('That file is too big for this server (limit 100 MB).');
  await expect(page.locator('.wa-att')).toHaveAttribute('data-state', 'error');
  await expect(action(page)).toBeDisabled();
  await err.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.wa-att')).toHaveAttribute('data-state', 'done');
  await expect(action(page)).toBeEnabled();
  expect(server.stored).toHaveLength(1);
  await page.getByRole('button', { name: 'Remove foto.png' }).click();
  await expect(page.locator('.wa-att')).toHaveCount(0);
  await expect.poll(() => server.deletes).toEqual([server.stored[0].uploadId]);
  // ...and an error can be removed too
  server.failNext = true;
  await attach(page, [{ name: 'outra.png', mimeType: 'image/png', buffer: PNG }]);
  await page.locator('.wa-prev-error').getByRole('button', { name: /^Remove outra\.png/ }).click();
  await expect(page.locator('.wa-att')).toHaveCount(0);
});

test('several files: strip, switching the large preview, count on Send, one message per file with the caption on the first', async ({ page }) => {
  await open(page);
  await attach(page, [
    { name: 'bolo.png', mimeType: 'image/png', buffer: PNG },
    { name: 'mesa.png', mimeType: 'image/png', buffer: PNG },
    { name: 'orcamento.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(5000, 1) },
  ]);
  await expect(page.locator('.wa-att')).toHaveCount(3);
  await expect(page.locator('.wa-prev')).toHaveAttribute('aria-label', 'Preview of bolo.png');
  await page.getByRole('button', { name: 'Show orcamento.pdf' }).click();
  await expect(page.locator('.wa-prev')).toHaveAttribute('aria-label', 'Preview of orcamento.pdf');
  await expect(page.locator('.wa-prev-doc')).toContainText('orcamento.pdf');
  await expect(page.locator('.wa-att[data-active] .wa-att-sel')).toHaveAttribute('title', 'orcamento.pdf');
  await expect(page.locator('.wa-att[data-state=done]')).toHaveCount(3);
  await expect(action(page)).toHaveAccessibleName('Send 3 files');
  await expect(page.locator('.wa-count')).toHaveText('3');
  await expect(page.getByRole('button', { name: 'Add more files' })).toBeVisible();
  await field(page).fill('Tudo certo');
  await field(page).press('Enter');
  await expect.poll(async () => (await calls(page)).length).toBe(3);
  const sent = await calls(page);
  expect(sent.map((c) => c.body.filename)).toEqual(['bolo.png', 'mesa.png', 'orcamento.pdf']);
  expect(sent.map((c) => c.body.caption)).toEqual(['Tudo certo', undefined, undefined]);
  expect(new Set(sent.map((c) => c.body.uploadId)).size).toBe(3);
  sent.forEach((c) => expect(c.body).not.toHaveProperty('data'));
});

for (const theme of ['light', 'dark']) {
  test.describe(theme, () => {
    test('drop: overlay names the chat, files from anywhere in the conversation land in the tray, folders are refused politely', async ({ page }) => {
      await open(page, { theme });
      const drag = (sel: string, files: Array<{ name: string; type: string; size: number }>) => page.evaluate(({ sel, files }) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([new Uint8Array(f.size)], f.name, { type: f.type }));
        // the browser reports folders through the item's entry; a synthetic drop has none, so say which one is the folder
        (DataTransferItem.prototype as unknown as { webkitGetAsEntry: () => unknown }).webkitGetAsEntry = function (this: DataTransferItem) { return this.getAsFile()?.name === 'pasta' ? { isDirectory: true } : null; };
        (window as unknown as { __dt: DataTransfer }).__dt = dt;
        document.querySelector(sel)!.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, { sel, files });
      const drop = (sel: string) => page.evaluate((sel) => document.querySelector(sel)!.dispatchEvent(new DragEvent('drop', { dataTransfer: (window as unknown as { __dt: DataTransfer }).__dt, bubbles: true, cancelable: true })), sel);
      // over the message log, not the composer
      await drag('.wa-msg', [{ name: 'bolo.png', type: 'image/png', size: 64 }, { name: 'ficha.pdf', type: 'application/pdf', size: 200 }, { name: 'pasta', type: '', size: 0 }]);
      const overlay = page.locator('.wa-drop');
      await expect(overlay).toContainText('Drop to send to Marina Costa');
      expect(await overlay.boundingBox()).toEqual(await page.locator('.wa-chat-pane').boundingBox());
      await shot(page, theme, 'drop-overlay');
      await drop('.wa-msg');
      await expect(overlay).toBeHidden();
      await expect(page.locator('.wa-att')).toHaveCount(2);
      await expect(page.locator('[data-sonner-toast]').first()).toContainText('A folder cannot be sent');
      await expect(page.locator('[data-sonner-toast]').first()).toContainText('zip the folder');
      // dropping on the composer works the same, and more files join the tray
      await drag('.wa-composer', [{ name: 'mais.png', type: 'image/png', size: 64 }]);
      await drop('.wa-composer');
      await expect(page.locator('.wa-att')).toHaveCount(3);
      // dragging something that is not a file shows nothing
      await page.evaluate(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'x'); document.querySelector('.wa-chat-pane')!.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true })); });
      await expect(page.locator('.wa-drop')).toHaveCount(0);
    });

    test('composer with tray: card, thumbnails and the field share their left and right edges; screenshots', async ({ page }) => {
      await open(page, { theme });
      await attach(page, [
        { name: 'bolo.png', mimeType: 'image/png', buffer: PNG },
        { name: 'orcamento-festa-40-canecas.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(120_000, 1) },
      ]);
      await expect(page.locator('.wa-att[data-state=done]')).toHaveCount(2);
      await field(page).fill('Segue o orçamento');
      const f = await left(page, '.wa-cfield');
      for (const sel of ['.wa-tray', '.wa-prev', '.wa-att']) expect(Math.abs((await left(page, sel)) - f), sel + ' left edge').toBeLessThanOrEqual(1);
      const fr = await right(page, '.wa-cfield');
      for (const sel of ['.wa-tray', '.wa-prev']) expect(Math.abs((await right(page, sel)) - fr), sel + ' right edge').toBeLessThanOrEqual(1);
      // the pill keeps its height with the tray open
      const h = (await page.locator('.wa-cfield').boundingBox())!.height;
      expect(h).toBeGreaterThanOrEqual(42);
      expect(h).toBeLessThanOrEqual(44);
      await expect(page.locator('.wa-count')).toHaveText('2');
      await shot(page, theme, 'composer-tray');
      await page.getByRole('button', { name: 'Show orcamento-festa-40-canecas.pdf' }).click();
      await expect(page.locator('.wa-prev-doc')).toBeVisible();
      expect(Math.abs((await left(page, '.wa-prev')) - f)).toBeLessThanOrEqual(1);
      await shot(page, theme, 'composer-tray-document');
    });

    test('sent photo and document: media, caption, time and ticks share their edges; screenshots', async ({ page }) => {
      await open(page, { theme });
      await attach(page, [{ name: 'bolo.png', mimeType: 'image/png', buffer: PNG }]);
      await expect(page.locator('.wa-att[data-state=done]')).toHaveCount(1);
      await field(page).fill('Olha como ficou o bolo da festa, ficou lindo demais!');
      await field(page).press('Enter');
      const photo = page.locator('.wa-msg[data-kind="image"]', { hasText: 'Olha como ficou o bolo' }).last();
      await expect(photo.locator('img')).toBeVisible();
      await expect(photo.locator('.wa-stamp')).toBeVisible();
      await expect(page.locator('.wa-pending')).toHaveCount(0); // the next send waits until this one has returned
      await attach(page, [{ name: 'orcamento-festa-40-canecas.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(120_000, 1) }]);
      await expect(page.locator('.wa-att[data-state=done]')).toHaveCount(1);
      await field(page).fill('Segue o orçamento completo, qualquer dúvida é só chamar.');
      await field(page).press('Enter');
      const doc = page.locator('.wa-msg[data-kind="document"]', { hasText: 'Segue o orçamento completo' }).last();
      await expect(doc.locator('.wa-doc')).toBeVisible();
      await expect(doc.locator('.wa-stamp')).toBeVisible();
      await doc.scrollIntoViewIfNeeded();
      const edges = (m: typeof photo, media: string) => m.evaluate((root, media) => {
        const q = (s: string) => root.querySelector(s)!.getBoundingClientRect();
        const bubble = root.querySelector('.wa-bubble')!, b = bubble.getBoundingClientRect(), pad = parseFloat(getComputedStyle(bubble).paddingLeft), padR = parseFloat(getComputedStyle(bubble).paddingRight);
        const cap = root.querySelector('.wa-caption, .wa-text')!;
        const range = document.createRange(); range.selectNodeContents(cap);
        const text = range.getBoundingClientRect(), mediaBox = q(media), stamp = q('.wa-stamp');
        return { bubbleInnerLeft: b.left + pad, bubbleInnerRight: b.right - padR, mediaLeft: mediaBox.left, mediaRight: mediaBox.right, capLeft: cap.getBoundingClientRect().left, capRight: cap.getBoundingClientRect().right, textLeft: text.left, stampRight: stamp.right, stampBottom: stamp.bottom, bubbleBottom: b.bottom, textBottom: text.bottom };
      }, media);
      for (const [name, m, media] of [['photo', photo, '.wa-img'], ['document', doc, '.wa-doc']] as const) {
        const e = await edges(m, media);
        expect(Math.abs(e.mediaLeft - e.capLeft), name + ': media and caption share the left edge').toBeLessThanOrEqual(1);
        expect(Math.abs(e.mediaRight - e.capRight), name + ': media and caption share the right edge').toBeLessThanOrEqual(1);
        expect(Math.abs(e.mediaLeft - e.bubbleInnerLeft), name + ': media sits on the bubble padding').toBeLessThanOrEqual(1);
        expect(Math.abs(e.mediaRight - e.bubbleInnerRight), name + ': media spans the bubble width').toBeLessThanOrEqual(1);
        expect(Math.abs(e.stampRight - e.capRight), name + ': time and ticks end at the caption edge').toBeLessThanOrEqual(3);
        expect(e.stampBottom, name + ': time and ticks sit at the bottom of the bubble').toBeGreaterThan(e.textBottom - 2);
      }
      await photo.scrollIntoViewIfNeeded();
      await shot(page, theme, 'sent-photo-caption');
      await doc.scrollIntoViewIfNeeded();
      await shot(page, theme, 'sent-document-caption');
    });
  });
}

test('document preview: compact card with file info, one progress, tile ring and remove not clipped; Delete removes; screenshots', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    await open(page, { rate: 2 * MB, theme });
    await attach(page, sparse('cockpit-0.1.1-com-um-nome-muito-comprido-para-testar.apk', Math.round(14.5 * MB)));
    const prev = page.locator('.wa-prev');
    await expect(prev.locator('.wa-prev-doc')).toContainText('14.5 MB');
    await expect(prev.locator('.wa-prev-doc')).toContainText('Document · 14.5 MB · APK');
    await expect(prev.locator('.wa-ftype')).toContainText('APK');
    await expect.poll(async () => Number(await prev.locator('[role=progressbar]').getAttribute('aria-valuenow')), { timeout: 15_000 }).toBeGreaterThan(5);
    // no giant empty box, no blur layer, a single progress bar and a single "Uploading" text in the preview
    expect((await prev.boundingBox())!.height).toBeLessThan(230);
    await expect(prev.locator('[role=progressbar]')).toHaveCount(1);
    await expect(prev.getByText(/Uploading/)).toHaveCount(1);
    await expect(prev.getByText(/of 14\.5 MB/)).toBeVisible();
    expect(await prev.evaluate((el) => [...el.querySelectorAll('*')].some((e) => getComputedStyle(e).backdropFilter !== 'none' && getComputedStyle(e).backdropFilter !== ''))).toBe(false);
    // the long name is middle-ellipsised: it fits its card, and the extension stays visible
    const mid = await prev.locator('.wa-mid').evaluate((el) => { const t = el.querySelector('.wa-mid-t')!.getBoundingClientRect(), p = el.parentElement!.getBoundingClientRect(); return { tail: el.querySelector('.wa-mid-t')!.textContent, inside: t.right <= p.right + 0.5 }; });
    expect(mid.tail).toMatch(/\.apk$/);
    expect(mid.inside).toBe(true);
    // selected tile: ring inside, remove button fully inside the tile, progress bar not clipped
    const tile = page.locator('.wa-att');
    await tile.hover();
    const geo = await tile.evaluate((el) => {
      const t = el.getBoundingClientRect(), r = (s: string) => el.querySelector(s)!.getBoundingClientRect(), x = r('.wa-att-x'), b = r('.wa-att-bar');
      const inside = (o: DOMRect) => o.left >= t.left && o.right <= t.right && o.top >= t.top && o.bottom <= t.bottom;
      return { x: inside(x), bar: inside(b), ring: getComputedStyle(el, '::after').opacity, w: t.width, h: t.height, addW: document.querySelector('.wa-att-add')!.getBoundingClientRect().width };
    });
    expect(geo).toMatchObject({ x: true, bar: true, ring: '1', w: 64, h: 64, addW: 64 });
    await page.screenshot({ path: path.join(shots, `waha-tray-${theme}-uploading.png`), clip: (await page.locator('.wa-composer').boundingBox())! });
    // keyboard: the tile is focusable and Delete removes it (and aborts the upload)
    await page.getByRole('button', { name: /^Show cockpit/ }).focus();
    await page.keyboard.press('Delete');
    await expect(page.locator('.wa-att')).toHaveCount(0);
    await expect.poll(() => server.aborted).toBe(1);
    await server.close();
  }
});

test('error state: message with Retry and Remove inside the preview, tile marked; screenshots', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    await open(page, { theme });
    server.failNext = true;
    await attach(page, [{ name: 'orcamento-festa.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(120_000, 1) }]);
    const err = page.locator('.wa-prev-error');
    await expect(err).toContainText('too big');
    await expect(err.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.locator('.wa-prev [role=progressbar]')).toHaveCount(0);
    expect((await page.locator('.wa-prev').boundingBox())!.height).toBeLessThan(230);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(shots, `waha-tray-${theme}-error.png`), clip: (await page.locator('.wa-composer').boundingBox())! });
    await server.close();
  }
});

test('photo preview keeps the large media with a done state and no status row; screenshots', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    await open(page, { theme });
    await attach(page, [{ name: 'bolo.png', mimeType: 'image/png', buffer: PNG }, { name: 'orcamento.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(5000, 1) }]);
    await expect(page.locator('.wa-att[data-state=done]')).toHaveCount(2);
    await page.getByRole('button', { name: 'Show bolo.png' }).click();
    await expect(page.locator('.wa-prev-media img')).toBeVisible();
    await expect(page.locator('.wa-prev-state')).toHaveCount(0);
    expect((await page.locator('.wa-prev-media').boundingBox())!.height).toBeGreaterThan(140);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(shots, `waha-tray-${theme}-photo.png`), clip: (await page.locator('.wa-composer').boundingBox())! });
    await page.getByRole('button', { name: 'Show orcamento.pdf' }).click();
    await page.screenshot({ path: path.join(shots, `waha-tray-${theme}-document.png`), clip: (await page.locator('.wa-composer').boundingBox())! });
    await server.close();
  }
});
