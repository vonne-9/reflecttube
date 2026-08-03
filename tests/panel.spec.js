/**
 * panel.spec.js
 * Tests for the live reflection side panel (panel.js) on YouTube.
 *
 * Cross-world signals (page.evaluate runs in the main world, content scripts
 * in an isolated one):
 *   data-rt-ready  — content.js attached its video listeners
 *   data-rt-panel  — "open" | "closed", set by ReflectPanel
 */

const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  launchWithExtension, clearStorage, readStorage,
  clearPanelState, openReflectPanel,
} = require('./helpers');

const MOCK_URL       = 'https://www.youtube.com/watch?v=reflecttube-test';
const MOCK_URL_2     = 'https://www.youtube.com/watch?v=second-video';
const MOCK_HTML_PATH = path.join(__dirname, 'mock-youtube.html');

let context, extensionId;

test.beforeAll(async () => {
  ({ context, extensionId } = await launchWithExtension());
});

test.afterAll(async () => {
  await context.close();
});

test.beforeEach(async () => {
  await clearStorage(context);
  await clearPanelState(context);
});

/** Serve mock-youtube.html at a real youtube.com watch URL so scripts inject. */
async function gotoMockWatch(ctx, url = MOCK_URL) {
  const page = await ctx.newPage();
  const ABORT = new Set(['stylesheet', 'image', 'font', 'xhr', 'websocket', 'eventsource']);
  await page.route('https://www.youtube.com/**', (route) => {
    const req = route.request();
    const type = req.resourceType();
    if (type === 'document' || (type === 'fetch' && req.url().includes('/watch'))) {
      return route.fulfill({
        path: MOCK_HTML_PATH,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (ABORT.has(type)) return route.abort();
    return route.continue();
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await page.waitForSelector('[data-rt-panel]', { timeout: 10_000 });
  return page;
}

// ── Toggle + persistence ─────────────────────────────────────────────────────

test('panel starts closed and the toggle tab is present', async () => {
  const page = await gotoMockWatch(context);
  await expect(page.locator('#reflecttube-panel-tab')).toBeVisible();
  expect(await page.getAttribute('html', 'data-rt-panel')).toBe('closed');
  await page.close();
});

test('clicking the toggle tab opens and closes the panel', async () => {
  const page = await gotoMockWatch(context);

  await page.click('#reflecttube-panel-tab');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeVisible();
  expect(await page.getAttribute('html', 'data-rt-panel')).toBe('open');

  await page.click('#reflecttube-panel-tab');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeHidden();
  expect(await page.getAttribute('html', 'data-rt-panel')).toBe('closed');
  await page.close();
});

test('Alt+R toggles the panel', async () => {
  const page = await gotoMockWatch(context);

  await page.keyboard.press('Alt+r');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeVisible();

  await page.keyboard.press('Alt+r');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeHidden();
  await page.close();
});

test('open/closed state persists across a reload', async () => {
  const page = await gotoMockWatch(context);
  await page.click('#reflecttube-panel-tab');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeVisible();
  await page.close();

  const page2 = await gotoMockWatch(context);
  await expect(page2.locator('#reflecttube-panel-textarea')).toBeVisible();
  expect(await page2.getAttribute('html', 'data-rt-panel')).toBe('open');
  await page2.close();
});

test('close button closes the panel', async () => {
  const page = await gotoMockWatch(context);
  await page.click('#reflecttube-panel-tab');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeVisible();

  await page.click('#reflecttube-panel-close');
  await expect(page.locator('#reflecttube-panel-textarea')).toBeHidden();
  await page.close();
});

// ── Saving ───────────────────────────────────────────────────────────────────

/** Wait until storage holds `n` entries (autosave is debounced). */
async function waitForEntries(ctx, n, timeout = 6000) {
  const deadline = Date.now() + timeout;
  let entries = [];
  while (Date.now() < deadline) {
    entries = await readStorage(ctx);
    if (entries.length === n) return entries;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Expected ${n} entries, got ${entries.length}`);
}

test('typing in the panel creates one entry with the reflection', async () => {
  const page = await gotoMockWatch(context);
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'Thinking about this as it plays.');

  const entries = await waitForEntries(context, 1);
  expect(entries[0].reflection_text).toBe('Thinking about this as it plays.');
  expect(entries[0].skipped).toBe(false);
  expect(entries[0].site).toBe('youtube');
  expect(entries[0].video_url).toContain('youtube.com');
  expect(entries[0].updated_at).toBeTruthy();
  await expect(page.locator('#reflecttube-panel-status')).toHaveText('Saved');
  await page.close();
});

test('a second edit updates the same entry instead of duplicating', async () => {
  const page = await gotoMockWatch(context);
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'First pass at my thinking.');
  const first = await waitForEntries(context, 1);

  await page.fill('#reflecttube-panel-textarea', 'Revised and expanded thinking.');
  await page.waitForTimeout(1200);

  const after = await readStorage(context);
  expect(after).toHaveLength(1);
  expect(after[0].id).toBe(first[0].id);
  expect(after[0].reflection_text).toBe('Revised and expanded thinking.');
  await page.close();
});

test('whitespace-only text creates no entry', async () => {
  const page = await gotoMockWatch(context);
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', '    ');
  await page.waitForTimeout(1200);

  expect(await readStorage(context)).toHaveLength(0);
  await page.close();
});

test('two flush triggers in one task still produce a single entry', async () => {
  // "ended" and "pagehide" both flush the panel. If they run before the first
  // save resolves, both would see no entry id yet and create one — two entries
  // for one viewing. Storage serializes the writes but the create-vs-update
  // decision happens in the caller, so the invariant has to hold there too.
  const page = await gotoMockWatch(context);
  await page.waitForSelector('[data-rt-ready]', { timeout: 10_000 });
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'One viewing, one entry please.');

  // Fire both flush triggers in the same task, before the 500ms debounce
  await page.evaluate(() => {
    document.querySelector('video').dispatchEvent(new Event('ended', { bubbles: true }));
    window.dispatchEvent(new Event('pagehide'));
  });

  await page.waitForTimeout(1500);
  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].reflection_text).toBe('One viewing, one entry please.');
  await page.close();
});

test('clearing the panel text clears the saved reflection', async () => {
  const page = await gotoMockWatch(context);
  await page.waitForSelector('[data-rt-ready]', { timeout: 10_000 });
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'Something I will change my mind about.');
  await waitForEntries(context, 1);

  // Erase it — storage must not keep the stale text
  await page.fill('#reflecttube-panel-textarea', '');
  await page.waitForTimeout(1200);

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].reflection_text).toBe('');

  // …and the end-of-video modal should still appear, since nothing is written
  await page.click('#reflecttube-panel-close');
  await page.evaluate(() => {
    document.querySelector('video').dispatchEvent(new Event('ended', { bubbles: true }));
  });
  await page.waitForSelector('#reflecttube-overlay', { timeout: 6000 });
  await expect(page.locator('#reflecttube-overlay')).toBeVisible();
  await page.close();
});

test('a modal submitted after navigating away does not capture the new viewing', async () => {
  // The modal deliberately stays open across a navigation (so an auto-advance
  // can't dismiss it). Its save must belong to the viewing that triggered it
  // and must not adopt that entry as the *new* viewing's entry — otherwise the
  // next thing typed in the panel overwrites the previous video's reflection.
  const page = await gotoMockWatch(context);
  await page.waitForSelector('[data-rt-ready]', { timeout: 10_000 });

  // Video A ends with nothing written live → the modal opens
  await page.evaluate(() => {
    document.querySelector('video').dispatchEvent(new Event('ended', { bubbles: true }));
  });
  await page.waitForSelector('#reflecttube-overlay', { timeout: 6000 });

  // Navigate to video B while the modal is still up
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    document.dispatchEvent(new Event('yt-navigate-finish'));
  }, MOCK_URL_2);
  await expect(page.locator('#reflecttube-overlay')).toBeVisible();

  // Submit the modal — this reflection belongs to video A
  await page.fill('#reflecttube-textarea', 'Reflection that belongs to video A.');
  await page.click('#reflecttube-submit-btn');
  await expect(page.locator('#reflecttube-overlay')).toBeHidden({ timeout: 6000 });

  // Now write about video B in the panel
  await openReflectPanel(page);
  await page.fill('#reflecttube-panel-textarea', 'Reflection that belongs to video B.');
  const entries = await waitForEntries(context, 2);

  const forA = entries.find((e) => e.video_url.includes('reflecttube-test'));
  const forB = entries.find((e) => e.video_url.includes('second-video'));
  expect(forA.reflection_text).toBe('Reflection that belongs to video A.');
  expect(forB.reflection_text).toBe('Reflection that belongs to video B.');
  await page.close();
});

test('text flushed on navigation keeps the video it was written about', async () => {
  // Navigating flushes the outgoing viewing's pending text. location.href has
  // already advanced by then, so the save must use the viewing's own URL —
  // otherwise the reflection is filed under the *next* video.
  const page = await gotoMockWatch(context);
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'A thought about the first video.');
  await waitForEntries(context, 1);

  // Type more, leaving the debounce pending, then navigate
  await page.fill('#reflecttube-panel-textarea', 'A fuller thought about the first video.');
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    document.dispatchEvent(new Event('yt-navigate-finish'));
  }, MOCK_URL_2);
  await page.waitForTimeout(800);

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].reflection_text).toBe('A fuller thought about the first video.');
  expect(entries[0].video_url).toContain('reflecttube-test'); // NOT second-video
  await page.close();
});

test('a new viewing creates a separate entry and preserves the earlier one', async () => {
  const page = await gotoMockWatch(context);
  await openReflectPanel(page);

  await page.fill('#reflecttube-panel-textarea', 'Reflection from the first viewing.');
  const first = await waitForEntries(context, 1);

  // SPA-navigate to a different video, then fire YouTube's own navigation
  // event. page.evaluate runs in the main world, so the isolated world's
  // history.pushState wrapper never sees it — but DOM events cross worlds.
  await page.evaluate((url) => {
    history.pushState({}, '', url);
    document.dispatchEvent(new Event('yt-navigate-finish'));
  }, MOCK_URL_2);
  await expect(page.locator('#reflecttube-panel-textarea')).toHaveValue('');

  await page.fill('#reflecttube-panel-textarea', 'Reflection from the second viewing.');
  const both = await waitForEntries(context, 2);

  const older = both.find((e) => e.id === first[0].id);
  const newer = both.find((e) => e.id !== first[0].id);
  expect(older.reflection_text).toBe('Reflection from the first viewing.');
  expect(newer.reflection_text).toBe('Reflection from the second viewing.');
  await page.close();
});
