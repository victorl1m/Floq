import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 520, height: 1100 } });
const ART = process.env.FLOQ_ARTIFACTS_DIR ?? '/home/agent/Artifacts/1151cd0e-3578-48c7-8816-0d0c82f16a7f';

async function open(page: Page, theme: string, query: string) {
  await page.goto('/e2e/harness/storage-sense.html?' + query);
  await page.evaluate((t) => { document.documentElement.dataset.nativeMaterial = 'acrylic'; if (t === 'dark') document.documentElement.classList.add('dark'); }, theme);
  await expect(page.getByTestId('storage-sense-panel')).toBeVisible();
}

for (const theme of ['light', 'dark']) {
  test(`low space: disk bar, sorted usage, reclaimable with checkboxes, confirmation with the total (${theme})`, async ({ page }) => {
    await open(page, theme, 'case=rich');
    await expect(page.getByTestId('ss-free')).toContainText('11.8% free');
    await expect(page.getByRole('progressbar', { name: 'Disk used' })).toHaveAttribute('aria-valuenow', '88.2');
    const rows = page.getByTestId('ss-usage').locator('li');
    await expect(rows.first()).toContainText('Projects and checkouts');
    const sizes = await rows.evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    expect(sizes.length).toBe(7);
    await expect(page.getByTestId('ss-reclaim-list').locator('li')).toHaveCount(6);
    await expect(page.getByRole('button', { name: /^Clean 19 GB/ })).toBeVisible();
    // each category shows its own rule
    await expect(page.getByTestId('ss-reclaim-list')).toContainText('idle 60 d');
    await expect(page.getByTestId('ss-reclaim-list')).toContainText('over 2.0 GB');
    // untick builds: the total follows
    await page.getByRole('checkbox', { name: 'Build output' }).click();
    await expect(page.getByRole('button', { name: /^Clean 15 GB/ })).toBeVisible();
    await expect(page.getByTestId('ss-last')).toContainText('freed 2.4 GB');
    await expect(page.getByTestId('ss-schedule')).toContainText('Cleaning automatically');
    await page.screenshot({ path: `${ART}/storage-sense-popover-${theme}.png`, fullPage: true });
    await page.getByRole('button', { name: /^Clean 15 GB/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Clean 15 GB?');
    await expect(dialog).toContainText('commits that are not on a remote');
    await dialog.getByRole('button', { name: /^Clean 15 GB/ }).click();
    expect(await page.evaluate(() => (window as any).__cleaned)).toEqual([['worktree', 'history', 'pkgcache', 'scratchpad', 'attachment']]);
  });
}

for (const theme of ['light', 'dark']) {
  test(`biggest folders: top rows sorted by size with hidden folders and /tmp, attention list and per-category rules (${theme})`, async ({ page }) => {
    await open(page, theme, 'case=rich');
    const rows = page.getByTestId('ss-folders-list').locator('li');
    await expect(rows).toHaveCount(10);
    await expect(rows.first()).toContainText('~/.floq/projects');
    await expect(rows.first()).toContainText('61 GB');
    await expect(page.getByTestId('ss-folders-list')).toContainText('~/.cache/ms-playwright');
    await expect(page.getByTestId('ss-folders-list')).toContainText('/tmp/skills-4f9a2c');
    const sizes = await rows.evaluateAll((els) => els.map((e) => e.querySelector('.tabular-nums')?.textContent ?? ''));
    expect(sizes[0]).toBe('61 GB'); expect(sizes[sizes.length - 1]).toBe('640 MB');
    await expect(page.getByTestId('ss-attention')).toContainText('not on any remote');
    await expect(page.getByTestId('ss-rules-list')).toContainText('Session history');
    await expect(page.getByTestId('ss-rules-list')).toContainText('Leftover worktree folders');
    await expect(page.getByTestId('ss-rules-list').locator('li', { hasText: 'Leftover worktree folders' })).toContainText('off');
    await expect(page.locator('[data-level]')).toHaveAttribute('data-level', 'warning');
    await page.screenshot({ path: `${ART}/storage-sense-biggest-folders-${theme}.png`, fullPage: true });
  });
}

test('a partial biggest-folders measurement says so', async ({ page }) => {
  await open(page, 'light', 'case=partial');
  await expect(page.getByTestId('ss-folders-note')).toContainText('lower bounds');
  await expect(page.getByTestId('ss-folders-note')).toContainText('2 folder(s) could not be read');
});

test('a failed automatic run shows its reason, the history and "no cleanup finished yet"', async ({ page }) => {
  await open(page, 'light', 'case=error');
  await expect(page.getByTestId('ss-error')).toContainText('not responding');
  await expect(page.getByTestId('ss-never')).toBeVisible();
  await expect(page.getByTestId('ss-history')).toContainText('error');
  await page.screenshot({ path: `${ART}/storage-sense-error-light.png`, fullPage: true });
});

test('nothing to clean, running, asleep and first-open states are explicit', async ({ page }) => {
  await open(page, 'dark', 'case=nothing');
  await expect(page.getByTestId('ss-nothing')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Clean / })).toHaveCount(0);
  await page.screenshot({ path: `${ART}/storage-sense-nothing-dark.png`, fullPage: true });
  await open(page, 'light', 'case=running');
  await expect(page.getByTestId('ss-running')).toHaveText('Scanning…');
  await expect(page.getByRole('button', { name: /Preview/ })).toBeDisabled();
  await open(page, 'dark', 'case=asleep');
  await expect(page.getByTestId('ss-asleep')).toContainText('asleep or locked');
  await expect(page.getByTestId('ss-schedule')).toContainText('when your workspace wakes');
  await page.screenshot({ path: `${ART}/storage-sense-asleep-dark.png`, fullPage: true });
  await open(page, 'light', 'case=fresh');
  await expect(page.getByText('Press Preview to see what Storage Sense could remove')).toBeVisible();
  await page.getByRole('button', { name: /Preview/ }).click();
  expect(await page.evaluate(() => (window as any).__scans)).toBe(1);
});

test('expanded view lists the preview entries', async ({ page }) => {
  await open(page, 'light', 'case=rich&expanded=1');
  await expect(page.getByTestId('ss-entries')).toContainText('Has uncommitted changes');
  await page.screenshot({ path: `${ART}/storage-sense-expanded-light.png`, fullPage: true });
});
