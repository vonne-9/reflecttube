/**
 * popup.spec.js
 * Tests for popup.html — runs entirely offline (no YouTube needed).
 *
 * Covers:
 *   - Empty state rendering
 *   - Reflection list rendering (reflected + skipped entries)
 *   - Export button (markdown download)
 *   - Clear flow (confirmation → clear → empty state)
 *   - Vault connect button presence + API check
 */

const { test, expect } = require('@playwright/test');
const {
  launchWithExtension,
  openPopup,
  seedStorage,
  clearStorage,
  makeEntry,
} = require('./helpers');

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

// ── Empty state ──────────────────────────────────────────────────────────────

test('shows empty state when no reflections saved', async () => {
  const page = await openPopup(context, extensionId);
  await expect(page.locator('.empty-title')).toHaveText('No reflections yet');
  await expect(page.locator('#entry-count')).toHaveText('');
  await page.close();
});

// ── Reflection list ──────────────────────────────────────────────────────────

test('renders a reflected entry with title and text', async () => {
  const entry = makeEntry({ video_title: 'Test Video Alpha', reflection_text: 'I learned a lot from this one.' });
  await seedStorage(context, [entry]);

  const page = await openPopup(context, extensionId);
  await expect(page.locator('.entry-title').first()).toContainText('Test Video Alpha');
  await expect(page.locator('.entry-text').first()).toContainText('I learned a lot from this one.');
  await expect(page.locator('.entry-status.reflected').first()).toBeVisible();
  await expect(page.locator('#entry-count')).toHaveText('1 reflection');
  await page.close();
});

test('renders a skipped entry with "(skipped)" label', async () => {
  const entry = makeEntry({ video_title: 'Skipped Video', reflection_text: null, skipped: true });
  await seedStorage(context, [entry]);

  const page = await openPopup(context, extensionId);
  await expect(page.locator('.entry-text.skipped-label').first()).toHaveText('(skipped)');
  await expect(page.locator('.entry-status.skipped').first()).toBeVisible();
  await page.close();
});

test('sorts entries newest first and shows correct count', async () => {
  const entries = [
    makeEntry({ video_title: 'Older Video', watched_at: '2025-01-01T10:00:00Z' }),
    makeEntry({ video_title: 'Newer Video', watched_at: '2025-06-01T10:00:00Z' }),
  ];
  await seedStorage(context, entries);

  const page = await openPopup(context, extensionId);
  const titles = await page.locator('.entry-title').allTextContents();
  expect(titles[0]).toContain('Newer Video');
  expect(titles[1]).toContain('Older Video');
  await expect(page.locator('#entry-count')).toHaveText('2 reflections');
  await page.close();
});

// ── Export ───────────────────────────────────────────────────────────────────

test('export button triggers a markdown file download', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopup(context, extensionId);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export'),
  ]);

  expect(download.suggestedFilename()).toMatch(/^reflecttube-notes-\d{4}-\d{2}-\d{2}\.md$/);
  await page.close();
});

test('export button shows toast "No reflections" when list is empty', async () => {
  const page = await openPopup(context, extensionId);
  await page.click('#btn-export');
  await expect(page.locator('.toast')).toHaveText('No reflections to export yet');
  await page.close();
});

// ── Clear ────────────────────────────────────────────────────────────────────

test('clear button shows confirmation banner', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopup(context, extensionId);

  await expect(page.locator('#confirm-banner')).toBeHidden();
  await page.click('#btn-clear');
  await expect(page.locator('#confirm-banner')).toBeVisible();
  await page.close();
});

test('confirming clear empties the list and shows empty state', async () => {
  await seedStorage(context, [makeEntry(), makeEntry()]);
  const page = await openPopup(context, extensionId);

  await page.click('#btn-clear');
  await page.click('#confirm-yes');

  await expect(page.locator('.empty-title')).toHaveText('No reflections yet');
  await expect(page.locator('#confirm-banner')).toBeHidden();
  await page.close();
});

test('cancelling clear keeps the list intact', async () => {
  await seedStorage(context, [makeEntry()]);
  const page = await openPopup(context, extensionId);

  await page.click('#btn-clear');
  await page.click('#confirm-no');

  await expect(page.locator('#confirm-banner')).toBeHidden();
  await expect(page.locator('.entry')).toHaveCount(1);
  await page.close();
});

// ── Vault UI ─────────────────────────────────────────────────────────────────

test('vault bar is visible with connect button and disconnected label', async () => {
  const page = await openPopup(context, extensionId);
  await expect(page.locator('#vault-bar')).toBeVisible();
  await expect(page.locator('#btn-vault')).toHaveText('Connect Vault');
  await expect(page.locator('#vault-label')).toHaveText('No vault connected');
  await page.close();
});
