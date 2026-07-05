/**
 * helpers.js
 * Shared test utilities for ReflectTube Playwright tests.
 */

const { chromium } = require('@playwright/test');
const path = require('path');

const EXTENSION_PATH = path.resolve(__dirname, '..');
const STORAGE_KEY    = 'reflecttube_reflections';

/**
 * Launch a persistent browser context with the extension loaded.
 * Returns { context, extensionId }.
 */
async function launchWithExtension() {
  const userDataDir = require('os').tmpdir() + '/reflecttube-pw-' + Date.now();

  const context = await chromium.launchPersistentContext(userDataDir, {
    // Extensions require full Chromium ("new headless"); the default
    // headless shell does not load extensions.
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });

  // Wait for the service worker to register — it gives us the extension ID
  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 10_000 });
  }

  // URL format: chrome-extension://<extensionId>/background.js
  const extensionId = sw.url().split('//')[1].split('/')[0];

  return { context, extensionId };
}

/**
 * Open the popup page and return the Page object.
 */
async function openPopup(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

/**
 * Seed chrome.storage.local with test reflections via the service worker.
 */
async function seedStorage(context, reflections) {
  const sw = context.serviceWorkers()[0];
  await sw.evaluate(
    ({ key, data }) => chrome.storage.local.set({ [key]: data }),
    { key: STORAGE_KEY, data: reflections }
  );
}

/**
 * Read all reflections from chrome.storage.local via the service worker.
 */
async function readStorage(context) {
  const sw = context.serviceWorkers()[0];
  return sw.evaluate(
    (key) => new Promise((resolve) =>
      chrome.storage.local.get([key], (r) => resolve(r[key] || []))
    ),
    STORAGE_KEY
  );
}

/**
 * Clear chrome.storage.local via the service worker.
 */
async function clearStorage(context) {
  const sw = context.serviceWorkers()[0];
  await sw.evaluate(
    (key) => new Promise((resolve) => chrome.storage.local.remove([key], resolve)),
    STORAGE_KEY
  );
}

/** Build a realistic test reflection entry. */
function makeEntry(overrides = {}) {
  return {
    id:              'test-' + Math.random().toString(36).slice(2),
    video_url:       'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    video_title:     'Never Gonna Give You Up',
    watched_at:      new Date().toISOString(),
    reflection_text: 'This song is a timeless classic and I feel more alive.',
    skipped:         false,
    ...overrides,
  };
}

module.exports = { launchWithExtension, openPopup, seedStorage, readStorage, clearStorage, makeEntry };
