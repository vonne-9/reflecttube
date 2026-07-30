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
const { launchWithExtension, clearStorage, readStorage } = require('./helpers');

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

/** Reset the panel's open/closed preference between tests. */
async function clearPanelState(ctx) {
  const sw = ctx.serviceWorkers()[0];
  await sw.evaluate(() => new Promise((resolve) =>
    chrome.storage.local.remove(['reflecttube_panel_open'], resolve)));
}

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
