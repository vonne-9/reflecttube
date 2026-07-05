/**
 * wiki.spec.js
 * Tests for the wiki source export (wiki.js + popup integration).
 *
 * Unit tests call ReflectWiki functions inside the popup page.
 * Sync tests use an in-memory FileSystemDirectoryHandle mock injected via
 * window.__testVaultDB (same seam as vault.spec.js) that records every
 * written file into window.__fs, keyed by vault-relative path.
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

/** Entry with the new capture fields, pending export by default. */
function makeWikiEntry(overrides = {}) {
  return makeEntry({
    site:        'youtube',
    channel:     'Mock Channel',
    description: 'A mock description.',
    transcript:  'A mock transcript of the whole video.',
    exported:    false,
    ...overrides,
  });
}

// ── Unit tests: pure functions via the popup page ────────────────────────────

test('buildSourceMarkdown: frontmatter and all sections', async () => {
  const page = await openPopup(context, extensionId);
  const md = await page.evaluate(() =>
    ReflectWiki.buildSourceMarkdown({
      id: 'abc-123',
      video_title: 'Deep "Work" Explained',
      video_url: 'https://www.youtube.com/watch?v=x1',
      site: 'youtube',
      channel: 'Cal Channel',
      watched_at: '2026-07-01T10:00:00.000Z',
      reflection_text: 'Focus is a superpower.',
      skipped: false,
      description: 'About deep work.',
      transcript: 'Welcome to the video.',
    })
  );

  expect(md).toContain('type: reflecttube-source');
  expect(md).toContain('id: "abc-123"');
  expect(md).toContain('title: "Deep \\"Work\\" Explained"');
  expect(md).toContain('url: "https://www.youtube.com/watch?v=x1"');
  expect(md).toContain('site: youtube');
  expect(md).toContain('channel: "Cal Channel"');
  expect(md).toContain('watched: 2026-07-01T10:00:00.000Z');
  expect(md).toContain('# Deep "Work" Explained');
  expect(md).toContain('## My Reflection');
  expect(md).toContain('Focus is a superpower.');
  expect(md).toContain('## Video Description');
  expect(md).toContain('About deep work.');
  expect(md).toContain('## Transcript');
  expect(md).toContain('Welcome to the video.');
  await page.close();
});

test('buildSourceMarkdown: skipped entry and absent sections', async () => {
  const page = await openPopup(context, extensionId);
  const md = await page.evaluate(() =>
    ReflectWiki.buildSourceMarkdown({
      id: 'def-456',
      video_title: 'Skipped One',
      video_url: 'https://www.youtube.com/watch?v=x2',
      site: 'youtube',
      channel: null,
      watched_at: '2026-07-02T10:00:00.000Z',
      reflection_text: null,
      skipped: true,
      description: null,
      transcript: null,
    })
  );

  expect(md).toContain('_Skipped — no reflection written._');
  expect(md).not.toContain('## Video Description');
  expect(md).not.toContain('## Transcript');
  expect(md).not.toContain('channel:');
  await page.close();
});

test('buildSourceMarkdown: newlines in title are flattened', async () => {
  const page = await openPopup(context, extensionId);
  const md = await page.evaluate(() =>
    ReflectWiki.buildSourceMarkdown({
      id: 'ghi-789',
      video_title: 'Line one\nLine two',
      video_url: 'https://www.youtube.com/watch?v=x3',
      site: 'instagram',
      channel: null,
      watched_at: '2026-07-03T10:00:00.000Z',
      reflection_text: 'A reflection.',
      skipped: false,
      description: null,
      transcript: null,
    })
  );

  expect(md).toContain('title: "Line one Line two"');
  expect(md).toContain('# Line one Line two');
  // Exactly one H1 — the heading must not be split across lines by the newline.
  expect(md.split('\n').filter((l) => l.startsWith('# ')).length).toBe(1);
  await page.close();
});

test('sourceFilename: date-slug from watched_at and title', async () => {
  const page = await openPopup(context, extensionId);
  const results = await page.evaluate(() => [
    ReflectWiki.sourceFilename({ watched_at: '2026-07-01T23:59:00Z', video_title: 'Hello, World! — A Story' }),
    ReflectWiki.sourceFilename({ watched_at: '2026-07-01T00:00:00Z', video_title: '' }),
    ReflectWiki.sourceFilename({ watched_at: '2026-07-01T00:00:00Z', video_title: 'x'.repeat(200) }),
  ]);

  expect(results[0]).toBe('2026-07-01-hello-world-a-story');
  expect(results[1]).toBe('2026-07-01-untitled');
  expect(results[2].length).toBeLessThanOrEqual('2026-07-01-'.length + 60);
  await page.close();
});
