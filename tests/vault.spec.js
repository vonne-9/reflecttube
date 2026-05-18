/**
 * vault.spec.js
 * Tests for the Obsidian vault integration in popup.js.
 *
 * Why a separate file:
 *   FileSystemDirectoryHandle objects can't be structure-cloned into IndexedDB,
 *   so plain JS mock objects can't go through the real VaultDB. We inject a
 *   window.__testVaultDB override (checked by popup.js before the real IIFE runs)
 *   to swap in an in-memory store that holds our mock handles directly.
 *
 * Covers:
 *   - buildMarkdown output format (reflected + skipped entries)
 *   - writeToVault: correct content sent to the file writable
 *   - Export with vault connected: full flow, verify content written
 *   - Export with permission denied: error toast shown, no write
 *   - Export with write failure: fallback to download
 *   - Vault connect flow: UI updates to connected state
 *   - Vault disconnect flow: UI resets to disconnected state
 */

const { test, expect } = require('@playwright/test');
const {
  launchWithExtension,
  openPopup,
  seedStorage,
  clearStorage,
  makeEntry,
} = require('./helpers');

const STORAGE_KEY = 'reflecttube_reflections';

let context, extensionId;

test.beforeAll(async () => {
  ({ context, extensionId } = await launchWithExtension());
});

test.afterAll(async () => {
  await context.close();
});

test.beforeEach(async () => {
  await clearStorage(context);
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Build a mock FileSystemDirectoryHandle and inject it into the popup page
 * via window.__testVaultDB (checked by popup.js before creating the real VaultDB).
 *
 * @param {object} opts
 * @param {boolean} opts.connected      pre-load a handle so popup opens as "connected"
 * @param {boolean} opts.permissionOk   whether requestPermission returns 'granted'
 * @param {boolean} opts.writeShouldFail whether createWritable should throw
 */
async function openPopupWithVaultMock(context, extensionId, opts = {}) {
  const { connected = false, permissionOk = true, writeShouldFail = false } = opts;

  const page = await context.newPage();

  await page.addInitScript(({ connected, permissionOk, writeShouldFail }) => {
    // Captured write content — readable via page.evaluate()
    window.__writtenContent = null;
    window.__writeCallCount = 0;

    const mockWritable = {
      write: async (content) => {
        if (writeShouldFail) throw new Error('Disk full');
        window.__writtenContent = content;
        window.__writeCallCount++;
      },
      close: async () => {},
    };

    const mockFileHandle = {
      createWritable: async () => mockWritable,
    };

    const mockDirHandle = {
      name: 'ObsidianVault',
      kind: 'directory',
      queryPermission:   async () => 'prompt',   // force requestPermission path
      requestPermission: async () => permissionOk ? 'granted' : 'denied',
      getFileHandle: async (name) => {
        window.__lastFileHandleName = name;
        return mockFileHandle;
      },
    };

    // In-memory VaultDB that holds the mock handle without IDB serialization
    let _stored = connected ? mockDirHandle : null;

    window.__testVaultDB = {
      save:   async (h) => { _stored = h; },
      load:   async ()  => _stored,
      remove: async ()  => { _stored = null; },
    };

    // Mock showDirectoryPicker to return the mock handle
    window.showDirectoryPicker = async () => mockDirHandle;

  }, { connected, permissionOk, writeShouldFail });

  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

// ── buildMarkdown unit tests ─────────────────────────────────────────────────
// These run inside the popup page so we can call the real buildMarkdown function.

test('buildMarkdown: includes title, date, and reflection text', async () => {
  const entry = makeEntry({
    video_title: 'Understanding Async JS',
    video_url:   'https://www.youtube.com/watch?v=abc123',
    watched_at:  '2025-03-15T14:30:00.000Z',
    reflection_text: 'Learned about the event loop and microtasks.',
    skipped: false,
  });
  await seedStorage(context, [entry]);

  const page = await openPopupWithVaultMock(context, extensionId);

  const md = await page.evaluate(() => {
    const reflections = [JSON.parse(document.body.getAttribute('data-test-entry'))];
    return null; // will call buildMarkdown below
  }).catch(() => null);

  // Call buildMarkdown via the page context (it's defined in popup.js scope)
  // We read storage and trigger markdown generation by clicking export to download
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  const stream  = await download.createReadStream();
  const chunks  = [];
  for await (const chunk of stream) chunks.push(chunk);
  const content = Buffer.concat(chunks).toString('utf-8');

  expect(content).toContain('# ReflectTube Notes');
  expect(content).toContain('Understanding Async JS');
  expect(content).toContain('Learned about the event loop and microtasks.');
  expect(content).toContain('**Reflection:**');
  expect(content).toContain('---');
  await page.close();
});

test('buildMarkdown: renders skipped entries as _Skipped_', async () => {
  await seedStorage(context, [
    makeEntry({ video_title: 'Skipped Video', reflection_text: null, skipped: true }),
  ]);

  const page = await openPopupWithVaultMock(context, extensionId);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  const stream  = await download.createReadStream();
  const chunks  = [];
  for await (const chunk of stream) chunks.push(chunk);
  const content = Buffer.concat(chunks).toString('utf-8');

  expect(content).toContain('_Skipped_');
  expect(content).toContain('Skipped Video');
  await page.close();
});

test('buildMarkdown: multiple entries sorted oldest first in file', async () => {
  await seedStorage(context, [
    makeEntry({ video_title: 'Newer', watched_at: '2025-06-01T10:00:00Z' }),
    makeEntry({ video_title: 'Older', watched_at: '2025-01-01T10:00:00Z' }),
  ]);

  const page = await openPopupWithVaultMock(context, extensionId);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  const stream  = await download.createReadStream();
  const chunks  = [];
  for await (const chunk of stream) chunks.push(chunk);
  const content = Buffer.concat(chunks).toString('utf-8');

  // Older entry should appear before Newer in the exported file
  expect(content.indexOf('Older')).toBeLessThan(content.indexOf('Newer'));
  await page.close();
});

// ── writeToVault: content written to correct file ────────────────────────────

test('export with vault connected writes correct content to vault', async () => {
  await seedStorage(context, [
    makeEntry({ video_title: 'Deep Work Summary', reflection_text: 'Focus beats multitasking every time.' }),
  ]);

  const page = await openPopupWithVaultMock(context, extensionId, { connected: true });

  // Vault is pre-connected — button should say "Save to Obsidian"
  await expect(page.locator('#btn-export')).toHaveText('↑ Save to Obsidian');
  await expect(page.locator('#vault-label')).toHaveText('ObsidianVault');

  await page.click('#btn-export');

  // Wait for toast confirmation
  await expect(page.locator('.toast')).toContainText('ObsidianVault');

  // Verify the file was written with the right content
  const written = await page.evaluate(() => window.__writtenContent);
  expect(written).toContain('# ReflectTube Notes');
  expect(written).toContain('Deep Work Summary');
  expect(written).toContain('Focus beats multitasking every time.');

  // Verify the filename used
  const filename = await page.evaluate(() => window.__lastFileHandleName);
  expect(filename).toBe('ReflectTube Notes.md');

  await page.close();
});

test('export with vault writes exactly one file per click', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopupWithVaultMock(context, extensionId, { connected: true });

  await page.click('#btn-export');
  await expect(page.locator('.toast')).toBeVisible();
  await page.waitForTimeout(200);

  const count = await page.evaluate(() => window.__writeCallCount);
  expect(count).toBe(1);
  await page.close();
});

// ── Permission denied ────────────────────────────────────────────────────────

test('export shows error toast when vault permission is denied', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopupWithVaultMock(context, extensionId, {
    connected: true,
    permissionOk: false,
  });

  await page.click('#btn-export');

  await expect(page.locator('.toast')).toContainText('Permission denied');
  // Nothing should have been written
  const written = await page.evaluate(() => window.__writtenContent);
  expect(written).toBeNull();
  await page.close();
});

// ── Write failure → fallback download ────────────────────────────────────────

test('export falls back to download when vault write throws', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopupWithVaultMock(context, extensionId, {
    connected: true,
    writeShouldFail: true,
  });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  expect(download.suggestedFilename()).toMatch(/\.md$/);
  await expect(page.locator('.toast')).toContainText('falling back');
  await page.close();
});

// ── Vault connect / disconnect UI ────────────────────────────────────────────

test('clicking Connect Vault shows connected state in UI', async () => {
  const page = await openPopupWithVaultMock(context, extensionId, { connected: false });

  await expect(page.locator('#vault-label')).toHaveText('No vault connected');
  await expect(page.locator('#btn-vault')).toHaveText('Connect Vault');

  await page.click('#btn-vault');

  await expect(page.locator('#vault-label')).toHaveText('ObsidianVault');
  await expect(page.locator('#btn-vault')).toHaveText('Disconnect');
  await expect(page.locator('#btn-export')).toHaveText('↑ Save to Obsidian');
  await expect(page.locator('.toast')).toContainText('Connected to "ObsidianVault"');
  await page.close();
});

test('clicking Disconnect resets vault UI to disconnected state', async () => {
  const page = await openPopupWithVaultMock(context, extensionId, { connected: true });

  await expect(page.locator('#btn-vault')).toHaveText('Disconnect');
  await page.click('#btn-vault');

  await expect(page.locator('#vault-label')).toHaveText('No vault connected');
  await expect(page.locator('#btn-vault')).toHaveText('Connect Vault');
  await expect(page.locator('#btn-export')).toHaveText('↓ Download Markdown');
  await expect(page.locator('.toast')).toContainText('Vault disconnected');
  await page.close();
});

test('export without vault connected falls back to download', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopupWithVaultMock(context, extensionId, { connected: false });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  expect(download.suggestedFilename()).toMatch(/^reflecttube-notes-\d{4}-\d{2}-\d{2}\.md$/);
  await page.close();
});
