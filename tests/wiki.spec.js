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
  await seedExported(context, {}); // clearStorage only clears the reflections key
});

/** Entry with the new capture fields, pending export by default. */
function makeWikiEntry(overrides = {}) {
  return makeEntry({
    site:        'youtube',
    channel:     'Mock Channel',
    description: 'A mock description.',
    transcript:  'A mock transcript of the whole video.',
    updated_at:  '2026-07-01T10:00:00.000Z',
    ...overrides,
  });
}

/**
 * Seed the popup-owned exported-state map ({id: updated_at}) via the service
 * worker. The updated_at value is what makes an edited entry pending again.
 */
async function seedExported(context, map) {
  const sw = context.serviceWorkers()[0];
  await sw.evaluate(
    (m) => new Promise((res) =>
      chrome.storage.local.set({ reflecttube_exported_ids: m }, res)),
    map
  );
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
  expect(md).toContain('watched: "2026-07-01T10:00:00.000Z"');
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

// ── Sync tests: in-memory directory-handle mock ──────────────────────────────

/**
 * Open the popup with a mock vault whose files live in window.__fs
 * (an object keyed by vault-relative path, e.g. 'sources/2026-07-01-foo.md').
 *
 * @param {object} opts
 * @param {string} opts.permission        result of query/requestPermission
 * @param {object} opts.preexistingFiles  initial window.__fs contents
 */
async function openPopupWithFsMock(context, extensionId, opts = {}) {
  const { permission = 'granted', preexistingFiles = {} } = opts;
  const page = await context.newPage();

  await page.addInitScript(({ permission, preexistingFiles }) => {
    window.__fs = Object.assign({}, preexistingFiles);

    function makeDir(prefix, name) {
      return {
        name,
        kind: 'directory',
        queryPermission:   async () => permission,
        requestPermission: async () => permission,
        getDirectoryHandle: async (n) => makeDir(prefix + n + '/', n),
        getFileHandle: async (n, o) => {
          const path = prefix + n;
          if (!(path in window.__fs)) {
            if (!o || !o.create) {
              const e = new Error('not found');
              e.name = 'NotFoundError';
              throw e;
            }
            window.__fs[path] = '';
          }
          return {
            name: n,
            getFile: async () => ({ text: async () => window.__fs[path] }),
            createWritable: async () => ({
              write: async (c) => { window.__fs[path] = c; },
              close: async () => {},
            }),
          };
        },
      };
    }

    const rootHandle = makeDir('', 'ObsidianVault');
    window.__testVaultDB = {
      save:   async () => {},
      load:   async () => rootHandle,
      remove: async () => {},
    };
    window.showDirectoryPicker = async () => rootHandle;
  }, { permission, preexistingFiles });

  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

const readFs = (page) => page.evaluate(() => window.__fs);

test('syncSources: writes source files, scaffolds wiki, marks exported', async () => {
  const e1 = makeWikiEntry({ video_title: 'First Video',  watched_at: '2026-07-01T10:00:00Z' });
  const e2 = makeWikiEntry({ video_title: 'Second Video', watched_at: '2026-07-02T10:00:00Z',
                             skipped: true, reflection_text: null });
  await seedStorage(context, [e1, e2]);

  const page = await openPopupWithFsMock(context, extensionId);
  const { count, marked } = await page.evaluate(async () => {
    const handle  = await window.__testVaultDB.load();
    const entries = await new Promise((res) =>
      chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
    const marked = [];
    const count  = await ReflectWiki.syncSources(handle, entries,
      async (id) => { marked.push(id); });
    return { count, marked };
  });

  expect(count).toBe(2);
  expect(marked).toHaveLength(2);
  expect(marked).toEqual(expect.arrayContaining([e1.id, e2.id]));
  const fs = await readFs(page);
  expect(fs['CLAUDE.md']).toContain('ReflectTube Wiki — Schema');
  expect(fs['wiki/index.md']).toContain('# Wiki Index');
  expect(fs['wiki/log.md']).toContain('# Wiki Log');
  expect(fs['sources/2026-07-01-first-video.md']).toContain('First Video');
  expect(fs['sources/2026-07-02-second-video.md']).toContain('_Skipped — no reflection written._');
  await page.close();
});

test('syncSources: never overwrites an existing CLAUDE.md', async () => {
  await seedStorage(context, [makeWikiEntry()]);
  const page = await openPopupWithFsMock(context, extensionId, {
    preexistingFiles: { 'CLAUDE.md': 'MY CUSTOM SCHEMA — do not touch' },
  });

  await page.evaluate(async () => {
    const handle  = await window.__testVaultDB.load();
    const entries = await new Promise((res) =>
      chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
    return ReflectWiki.syncSources(handle, entries, async () => {});
  });

  const fs = await readFs(page);
  expect(fs['CLAUDE.md']).toBe('MY CUSTOM SCHEMA — do not touch');
  await page.close();
});

test('syncSources: filename collision between different entries gets a suffix', async () => {
  const a = makeWikiEntry({ video_title: 'Same Title', watched_at: '2026-07-03T08:00:00Z' });
  const b = makeWikiEntry({ video_title: 'Same Title', watched_at: '2026-07-03T20:00:00Z' });
  await seedStorage(context, [a, b]);

  const page = await openPopupWithFsMock(context, extensionId);
  await page.evaluate(async () => {
    const handle  = await window.__testVaultDB.load();
    const entries = await new Promise((res) =>
      chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
    return ReflectWiki.syncSources(handle, entries, async () => {});
  });

  const fs = await readFs(page);
  expect(fs['sources/2026-07-03-same-title.md']).toBeDefined();
  expect(fs['sources/2026-07-03-same-title-2.md']).toBeDefined();
  await page.close();
});

test('syncSources: retrying the same entry overwrites its file, no duplicate', async () => {
  const entry = makeWikiEntry({ video_title: 'Retry Me', watched_at: '2026-07-04T10:00:00Z' });
  await seedStorage(context, [entry]);

  const page = await openPopupWithFsMock(context, extensionId);
  await page.evaluate(async () => {
    const handle  = await window.__testVaultDB.load();
    const entries = await new Promise((res) =>
      chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
    // Sync twice with exported never marked — simulates a crash after write
    await ReflectWiki.syncSources(handle, entries, async () => {});
    await ReflectWiki.syncSources(handle, entries, async () => {});
  });

  const fs = await readFs(page);
  const sourceFiles = Object.keys(fs).filter((k) => k.startsWith('sources/'));
  expect(sourceFiles).toEqual(['sources/2026-07-04-retry-me.md']);
  await page.close();
});

// ── Popup integration ────────────────────────────────────────────────────────

test('popup auto-syncs pending sources on open when permission granted', async () => {
  const entry = makeWikiEntry({ video_title: 'Auto Synced', watched_at: '2026-07-05T10:00:00Z' });
  await seedStorage(context, [entry]);

  const page = await openPopupWithFsMock(context, extensionId);
  await expect(page.locator('.toast')).toContainText('Synced 1 source');

  const fs = await readFs(page);
  expect(fs['sources/2026-07-05-auto-synced.md']).toContain('Auto Synced');
  expect(fs['CLAUDE.md']).toContain('ReflectTube Wiki — Schema');

  const exported = await page.evaluate(() =>
    new Promise((res) =>
      chrome.storage.local.get(['reflecttube_exported_ids'], (r) => res(r.reflecttube_exported_ids || {}))));
  expect(Object.keys(exported)).toContain(entry.id);
  expect(exported[entry.id]).toBe(entry.updated_at);

  await expect(page.locator('#wiki-pending')).toHaveText('Wiki up to date');
  await page.close();
});

test('popup skips auto-sync silently when permission not granted', async () => {
  await seedStorage(context, [makeWikiEntry({ video_title: 'Blocked' })]);

  const page = await openPopupWithFsMock(context, extensionId, { permission: 'prompt' });
  await page.waitForTimeout(500);

  const fs = await readFs(page);
  expect(Object.keys(fs)).toHaveLength(0);
  await expect(page.locator('#wiki-pending')).toContainText('1 pending');
  await expect(page.locator('.toast')).not.toHaveClass(/visible/);
  await page.close();
});

test('Sync to wiki button syncs and reports; second click says nothing to sync', async () => {
  const manualOne = makeWikiEntry({ video_title: 'Manual One', watched_at: '2026-07-06T10:00:00Z' });
  const manualTwo = makeWikiEntry({ video_title: 'Manual Two', watched_at: '2026-07-07T10:00:00Z' });
  await seedStorage(context, [manualOne, manualTwo]);
  // Manual One is already exported at its current updated_at
  await seedExported(context, { [manualOne.id]: manualOne.updated_at });

  const page = await openPopupWithFsMock(context, extensionId);
  // Auto-sync already ran for the pending entry on open; wait for it
  await expect(page.locator('.toast')).toContainText('Synced 1 source');

  await page.click('#btn-wiki-sync');
  await expect(page.locator('.toast')).toContainText('Nothing to sync');

  const fs = await readFs(page);
  const sourceFiles = Object.keys(fs).filter((k) => k.startsWith('sources/'));
  // Only the pending entry was written; the already-exported one was not re-exported
  expect(sourceFiles).toEqual(['sources/2026-07-07-manual-two.md']);
  await page.close();
});

test('an entry edited after syncing is pending again and re-syncs', async () => {
  const entry = makeWikiEntry({
    video_title:     'Edited Later',
    watched_at:      '2026-07-08T10:00:00Z',
    reflection_text: 'First version of my reflection.',
    updated_at:      '2026-07-08T10:00:00.000Z',
  });
  await seedStorage(context, [entry]);
  await seedExported(context, { [entry.id]: entry.updated_at });

  // Already synced at this updated_at → nothing pending
  const page = await openPopupWithFsMock(context, extensionId);
  await expect(page.locator('#wiki-pending')).toHaveText('Wiki up to date');
  await page.close();

  // Simulate a panel edit: new text, newer updated_at
  await seedStorage(context, [{
    ...entry,
    reflection_text: 'Second version, edited in the panel.',
    updated_at:      '2026-07-08T12:00:00.000Z',
  }]);

  const page2 = await openPopupWithFsMock(context, extensionId);
  await expect(page2.locator('.toast')).toContainText('Synced 1 source');

  const fs = await readFs(page2);
  expect(fs['sources/2026-07-08-edited-later.md'])
    .toContain('Second version, edited in the panel.');
  await expect(page2.locator('#wiki-pending')).toHaveText('Wiki up to date');
  await page2.close();
});

test('wiki bar is hidden when no vault is connected', async () => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__testVaultDB = {
      save: async () => {}, load: async () => null, remove: async () => {},
    };
  });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);

  await expect(page.locator('#wiki-bar')).toBeHidden();
  await page.close();
});
