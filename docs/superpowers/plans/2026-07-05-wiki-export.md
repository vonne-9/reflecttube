# ReflectTube Wiki Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture video transcripts + metadata alongside reflections and export them as per-video Markdown source files into the user's Obsidian vault, scaffolding a Karpathy-style LLM-wiki (`CLAUDE.md` schema + `wiki/` stubs) for Claude Code to ingest.

**Architecture:** A new content-script module `capture.js` scrapes YouTube transcripts (via the watch page's `ytInitialPlayerResponse` → timedtext fetch) and Instagram captions at video end; `content.js` stores the extra fields on each entry. A new popup module `wiki.js` builds per-entry source files and syncs un-exported entries into `vault/sources/` (auto on popup open + manual button), scaffolding `CLAUDE.md`, `wiki/index.md`, `wiki/log.md` once.

**Tech Stack:** Vanilla JS Chrome MV3 extension, File System Access API, Playwright e2e tests (existing harness: mock pages served via `page.route`, `window.__testVaultDB` seam for vault mocks).

**Spec:** `docs/superpowers/specs/2026-07-05-wiki-export-design.md`

**Conventions for this codebase:** IIFE modules exposing a single global (`ReflectStorage`, `ReflectModal`, …); no build step; tests run with `npx playwright test` (headed Chromium; each spec launches its own persistent context via `tests/helpers.js`).

**One deliberate refinement vs. the spec:** when auto-sync finds the vault permission not granted, it skips **silently** (the pending badge shows state) instead of toasting — a load-time toast would race with toasts asserted by existing vault tests. The manual button still toasts on permission denial.

---

## File map

| File | Action | Responsibility |
| --- | --- | --- |
| `manifest.json` | Modify | Instagram matches/permissions (pre-existing bug), `unlimitedStorage`, register `capture.js` |
| `capture.js` | Create | Content-script module `ReflectCapture`: transcript/channel/description capture |
| `content.js` | Modify | Kick off capture at trigger; merge captured fields into saved entries |
| `wiki.js` | Create | Popup module `ReflectWiki`: source-file Markdown, filenames, scaffold templates, sync |
| `popup.html` | Modify | Wiki bar (pending badge + "Sync to wiki" button); load `wiki.js` |
| `popup.js` | Modify | Auto-sync on open, sync button, badge updates, `markExported` |
| `tests/mock-youtube.html` | Modify | Inline `ytInitialPlayerResponse` with a caption track |
| `tests/content.spec.js` | Modify | Capture tests (transcript present/absent, Instagram description) |
| `tests/wiki.spec.js` | Create | Source-markdown units + sync e2e with in-memory FS mock |
| `playwright.config.js` | Modify | Include `wiki.spec.js` in the popup project |

---

### Task 1: Fix manifest — Instagram support + unlimitedStorage

The Instagram code in `content.js` and its tests already exist, but `manifest.json` was never updated, so content scripts don't inject on instagram.com. The existing Instagram tests are the failing tests for this task.

**Files:**
- Modify: `manifest.json`

- [ ] **Step 1: Run the Instagram tests to verify they fail**

Run: `npx playwright test --project=content -g "instagram"`
Expected: FAIL — all 4 instagram tests time out on `page.waitForSelector('[data-rt-ready]')` because the content scripts never inject on instagram.com.

(If they unexpectedly pass, stop and investigate before changing anything.)

- [ ] **Step 2: Update manifest.json**

Replace the `permissions`, `host_permissions`, and `content_scripts` sections so the file reads:

```json
{
  "manifest_version": 3,
  "name": "ReflectTube",
  "version": "1.0.0",
  "description": "Encourages active thinking by prompting reflections after YouTube videos.",
  "permissions": [
    "storage",
    "unlimitedStorage"
  ],
  "host_permissions": [
    "https://www.youtube.com/*",
    "https://www.instagram.com/*"
  ],
  "background": {
    "service_worker": "background.js"
  },
  "content_scripts": [
    {
      "matches": ["https://www.youtube.com/*", "https://www.instagram.com/*"],
      "js": ["storage.js", "modal.js", "content.js"],
      "css": ["modal.css"],
      "run_at": "document_idle"
    }
  ],
  "action": {
    "default_popup": "popup.html",
    "default_title": "ReflectTube — Your Reflections"
  }
}
```

(`capture.js` is added to the `js` array in Task 2, together with the file itself — registering it now would break extension load.)

`unlimitedStorage` is added because transcripts are ~10–50 KB each and the 10 MB default `chrome.storage.local` quota would cap the library at a few hundred videos.

- [ ] **Step 3: Run the Instagram tests to verify they pass**

Run: `npx playwright test --project=content -g "instagram"`
Expected: PASS (4 tests)

- [ ] **Step 4: Run the full content suite to check for regressions**

Run: `npx playwright test --project=content`
Expected: PASS (all tests)

- [ ] **Step 5: Commit**

```bash
git add manifest.json
git commit -m "fix: register Instagram content scripts and add unlimitedStorage

Instagram support existed in content.js but manifest.json never got the
matches/host_permissions, so it never ran in production."
```

---

### Task 2: YouTube capture — transcript, channel, description

At video end, fetch the watch page HTML (same-origin — the inline `ytInitialPlayerResponse` in the live DOM is stale after SPA navigations), extract the player response JSON, read `videoDetails` and the caption track, fetch the transcript, and save it all on the entry.

**Files:**
- Create: `capture.js`
- Modify: `content.js`
- Modify: `manifest.json` (register `capture.js`)
- Modify: `tests/mock-youtube.html`
- Test: `tests/content.spec.js`

- [ ] **Step 1: Add a fake player response to the mock YouTube page**

In `tests/mock-youtube.html`, add this script block right after the `<div id="movie_player">…</div>` element (before the existing MediaRecorder script):

```html
  <!-- Fake player response — capture.js parses this out of the fetched HTML -->
  <script>
    var ytInitialPlayerResponse = {
      "videoDetails": {
        "author": "Mock Channel",
        "shortDescription": "A mock video description for testing."
      },
      "captions": {
        "playerCaptionsTracklistRenderer": {
          "captionTracks": [
            {
              "baseUrl": "https://www.youtube.com/api/timedtext?v=reflecttube-test&lang=en",
              "languageCode": "en"
            }
          ]
        }
      }
    };
  </script>
```

- [ ] **Step 2: Write the failing tests**

In `tests/content.spec.js`, add a capture-aware page helper next to `gotoMockVideo` and two tests at the end of the YouTube section:

```js
/**
 * Like gotoMockVideo, but also serves the mock HTML to same-origin fetch()es
 * of the watch URL (capture.js re-fetches location.href) and serves a mock
 * json3 transcript for /api/timedtext requests.
 */
async function gotoMockVideoWithCapture(context) {
  const page = await context.newPage();

  const ABORT_TYPES = new Set(['stylesheet', 'script', 'image', 'font', 'xhr', 'fetch', 'websocket', 'eventsource']);
  await page.route('https://www.youtube.com/**', (route) => {
    const req  = route.request();
    const url  = req.url();
    const type = req.resourceType();

    if (url.includes('/api/timedtext')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          events: [
            { segs: [{ utf8: 'Hello ' }, { utf8: 'world.' }] },
            { segs: [{ utf8: ' This is a mock transcript.' }] },
          ],
        }),
      });
    }
    if (type === 'document' || (type === 'fetch' && url.includes('/watch'))) {
      return route.fulfill({
        path: MOCK_HTML_PATH,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (ABORT_TYPES.has(type)) return route.abort();
    return route.continue();
  });

  await page.goto(MOCK_URL, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await page.waitForSelector('[data-rt-ready]', { timeout: 10_000 });
  return page;
}
```

```js
test('entry includes transcript, channel, and description from capture', async () => {
  const page = await gotoMockVideoWithCapture(context);
  await fireVideoEnded(page);
  await waitForModal(page);

  await page.fill('#reflecttube-textarea', 'Capturing transcripts makes the wiki so much richer.');
  await page.click('#reflecttube-submit-btn');
  await expect(page.locator('#reflecttube-overlay')).toBeHidden({ timeout: 6000 });

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].site).toBe('youtube');
  expect(entries[0].channel).toBe('Mock Channel');
  expect(entries[0].description).toBe('A mock video description for testing.');
  expect(entries[0].transcript).toBe('Hello world. This is a mock transcript.');
  expect(entries[0].exported).toBe(false);
  await page.close();
});

test('entry saves with null transcript when capture fetch fails', async () => {
  // gotoMockVideo aborts all fetch()es — capture must fail gracefully
  const page = await gotoMockVideo(context);
  await fireVideoEnded(page);
  await waitForModal(page);

  await page.fill('#reflecttube-textarea', 'Saving must never depend on transcript capture.');
  await page.click('#reflecttube-submit-btn');
  await expect(page.locator('#reflecttube-overlay')).toBeHidden({ timeout: 8000 });

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].transcript).toBeNull();
  expect(entries[0].site).toBe('youtube');
  expect(entries[0].exported).toBe(false);
  await page.close();
});
```

- [ ] **Step 3: Run the new tests to verify they fail**

Run: `npx playwright test --project=content -g "transcript"`
Expected: FAIL — `entries[0].site` is `undefined` (fields don't exist yet).

- [ ] **Step 4: Create capture.js**

```js
/**
 * capture.js
 * Captures video content (transcript, channel, description) for the wiki
 * source export. Loaded as a content script before content.js.
 *
 * Failure policy: capture must NEVER block or break reflection saving.
 * Every path resolves to a result object; errors degrade fields to null.
 */

const ReflectCapture = (() => {
  function _site() {
    const h = location.hostname;
    if (h === 'www.youtube.com'   || h === 'youtube.com')   return 'youtube';
    if (h === 'www.instagram.com' || h === 'instagram.com') return 'instagram';
    return null;
  }

  function _emptyResult(site) {
    return { site, channel: null, description: null, transcript: null };
  }

  /**
   * Extract a balanced JSON object literal that follows `marker` in `text`.
   * Handles braces inside strings and escaped quotes.
   */
  function _extractJson(text, marker) {
    const idx = text.indexOf(marker);
    if (idx === -1) return null;
    const start = text.indexOf('{', idx);
    if (start === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (esc)          { esc = false; continue; }
      if (c === '\\')   { esc = true;  continue; }
      if (inStr)        { if (c === '"') inStr = false; continue; }
      if (c === '"')    { inStr = true; continue; }
      if (c === '{')    depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  async function _captureYouTube() {
    const result = _emptyResult('youtube');
    try {
      // Re-fetch the watch page: the inline player response in the DOM is
      // stale after SPA navigations. Same-origin fetch on youtube.com.
      const html = await (await fetch(location.href, { credentials: 'same-origin' })).text();
      const json = _extractJson(html, 'ytInitialPlayerResponse');
      if (!json) return result;
      const pr = JSON.parse(json);

      const vd = pr.videoDetails || {};
      result.channel     = vd.author || null;
      result.description = vd.shortDescription || null;

      const tracks =
        (pr.captions &&
         pr.captions.playerCaptionsTracklistRenderer &&
         pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
      // Prefer human captions over auto-generated ("asr")
      const track = tracks.find((t) => t.kind !== 'asr') || tracks[0];
      if (track && track.baseUrl) {
        const url = track.baseUrl + (track.baseUrl.includes('fmt=') ? '' : '&fmt=json3');
        const tt  = await (await fetch(url)).json();
        const raw = (tt.events || [])
          .flatMap((e) => e.segs || [])
          .map((s) => s.utf8 || '')
          .join('');
        const clean = raw.replace(/\s+/g, ' ').trim();
        result.transcript = clean || null;
      }
    } catch (err) {
      console.warn('[ReflectTube] YouTube capture failed:', err);
    }
    return result;
  }

  async function _captureInstagram() {
    const result = _emptyResult('instagram');
    try {
      const og = document.querySelector('meta[property="og:description"]');
      result.description = (og && og.getAttribute('content')) || null;
      const title = document.querySelector('meta[property="og:title"]');
      const m = title && title.getAttribute('content')
        ? title.getAttribute('content').match(/^(.+?) on Instagram/)
        : null;
      result.channel = m ? m[1] : null;
    } catch (err) {
      console.warn('[ReflectTube] Instagram capture failed:', err);
    }
    return result;
  }

  /** Capture video content for the current page. Never rejects. */
  async function capture() {
    const site = _site();
    if (site === 'youtube')   return _captureYouTube();
    if (site === 'instagram') return _captureInstagram();
    return _emptyResult(site);
  }

  return { capture };
})();
```

- [ ] **Step 5: Register capture.js in the manifest**

In `manifest.json`, change the content-script `js` array to:

```json
      "js": ["storage.js", "capture.js", "modal.js", "content.js"],
```

- [ ] **Step 6: Wire capture into content.js**

Four edits:

(a) Add `_capturePromise` to the state block at the top of the IIFE:

```js
  let _capturePromise = null; // ReflectCapture result for the triggering video
```

(b) In `_trigger()`, start capture right after setting `_triggeredId = _currentVideoId;`:

```js
    // Start capturing transcript/metadata now; awaited (with timeout) at save
    _capturePromise = ReflectCapture.capture();
```

(c) Replace `_handleSubmit` and `_handleSkip` and add `_withTimeout`:

```js
  async function _handleSubmit(text, title, url) {
    const captured = await _withTimeout(_capturePromise, 4000);
    const entry = _buildEntry({ title, url, text, skipped: false, captured });
    try {
      await ReflectStorage.save(entry);
    } catch (err) {
      console.error('[ReflectTube] Failed to save reflection:', err);
    }
    _afterModal();
  }

  async function _handleSkip(title, url) {
    const captured = await _withTimeout(_capturePromise, 4000);
    const entry = _buildEntry({ title, url, text: null, skipped: true, captured });
    try {
      await ReflectStorage.save(entry);
    } catch (err) {
      console.error('[ReflectTube] Failed to save skip entry:', err);
    }
    _afterModal();
  }

  /** Resolve with the promise's value, or null after ms — saving never blocks on capture. */
  function _withTimeout(promise, ms) {
    if (!promise) return Promise.resolve(null);
    return Promise.race([
      promise.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }
```

(d) Replace `_buildEntry`:

```js
  function _buildEntry({ title, url, text, skipped, captured }) {
    const c = captured || {};
    return {
      id:              _uuid(),
      video_url:       url,
      video_title:     title,
      watched_at:      new Date().toISOString(),
      reflection_text: text,
      skipped,
      site:            c.site || _getSite(),
      channel:         c.channel     != null ? c.channel     : null,
      description:     c.description != null ? c.description : null,
      transcript:      c.transcript  != null ? c.transcript  : null,
      exported:        false,
    };
  }
```

- [ ] **Step 7: Run the new tests to verify they pass**

Run: `npx playwright test --project=content -g "transcript"`
Expected: PASS (2 tests)

- [ ] **Step 8: Run the full content suite**

Run: `npx playwright test --project=content`
Expected: PASS — existing tests still work because old assertions don't check the new fields, and capture failing under the abort-all-fetches route degrades to nulls.

- [ ] **Step 9: Commit**

```bash
git add capture.js content.js manifest.json tests/mock-youtube.html tests/content.spec.js
git commit -m "feat: capture YouTube transcript, channel, and description at video end"
```

---

### Task 3: Instagram capture — caption + channel from og: tags

**Files:**
- Modify: `tests/mock-instagram.html`
- Test: `tests/content.spec.js`

- [ ] **Step 1: Add og:description to the mock Instagram page**

In `tests/mock-instagram.html` `<head>`, after the existing `og:title` meta, add:

```html
  <meta property="og:description" content="A test reel caption about mindful watching." />
```

Also change the existing `og:title` content to exercise channel parsing:

```html
  <meta property="og:title" content="testuser on Instagram: Test Instagram Reel" />
```

**Watch out:** `content.js#_resolveTitle()` uses `og:title` for the modal title, and the existing test `instagram: title resolved from og:title meta tag` asserts `Test Instagram Reel`. Update that assertion to the new full string:

```js
  await expect(page.locator('#reflecttube-video-title')).toHaveText('testuser on Instagram: Test Instagram Reel');
```

- [ ] **Step 2: Write the failing test**

Add to the Instagram section of `tests/content.spec.js`:

```js
test('instagram: entry includes caption description and channel', async () => {
  const page = await gotoMockReel(context);
  await fireVideoEnded(page);
  await waitForModal(page);

  await page.fill('#reflecttube-textarea', 'Instagram captions become wiki source material now.');
  await page.click('#reflecttube-submit-btn');
  await expect(page.locator('#reflecttube-overlay')).toBeHidden({ timeout: 6000 });

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].site).toBe('instagram');
  expect(entries[0].description).toBe('A test reel caption about mindful watching.');
  expect(entries[0].channel).toBe('testuser');
  expect(entries[0].transcript).toBeNull();
  await page.close();
});
```

- [ ] **Step 3: Run to verify state**

Run: `npx playwright test --project=content -g "instagram"`
Expected: the new test PASSES already if Task 2's `_captureInstagram` is correct — that's fine (the implementation shipped in Task 2's module; this task pins its behavior). If it FAILS, fix `_captureInstagram` until green. Either way all 5 instagram tests must pass before committing.

- [ ] **Step 4: Commit**

```bash
git add tests/mock-instagram.html tests/content.spec.js
git commit -m "test: cover Instagram caption/channel capture"
```

---

### Task 4: wiki.js — source Markdown, filenames, and scaffold templates

Pure functions + templates first (testable without any FS), sync logic in Task 5.

**Files:**
- Create: `wiki.js`
- Modify: `popup.html` (load wiki.js)
- Modify: `playwright.config.js`
- Create: `tests/wiki.spec.js`

- [ ] **Step 1: Include wiki.spec.js in the popup test project**

In `playwright.config.js`, change the popup project's `testMatch` to:

```js
      testMatch: /popup\.spec\.js|vault\.spec\.js|wiki\.spec\.js/,
```

- [ ] **Step 2: Load wiki.js in the popup**

In `popup.html`, replace the single script tag at the bottom with:

```html
  <script src="wiki.js"></script>
  <script src="popup.js"></script>
```

- [ ] **Step 3: Write the failing unit tests**

Create `tests/wiki.spec.js`:

```js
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
  expect(md).toContain('id: abc-123');
  expect(md).toContain('title: "Deep \\"Work\\" Explained"');
  expect(md).toContain('url: https://www.youtube.com/watch?v=x1');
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
```

- [ ] **Step 4: Run to verify they fail**

Run: `npx playwright test --project=popup -g "buildSourceMarkdown|sourceFilename"`
Expected: FAIL with `ReflectWiki is not defined`.

- [ ] **Step 5: Create wiki.js with the pure functions and templates**

```js
/**
 * wiki.js
 * Karpathy-style LLM-wiki source export (see
 * docs/superpowers/specs/2026-07-05-wiki-export-design.md).
 *
 * The extension is the raw-sources layer: it writes one Markdown file per
 * watched video into <vault>/sources/ and scaffolds CLAUDE.md + wiki/ stubs
 * once. Claude Code (run by the user inside the vault) builds the wiki.
 *
 * Loaded by popup.html before popup.js; exposes ReflectWiki.
 */

const ReflectWiki = (() => {
  // ── Templates (scaffolded once, never overwritten) ─────────────────────────

  const CLAUDE_MD_TEMPLATE = `# ReflectTube Wiki — Schema

This vault contains a personal LLM wiki built from videos watched with the
ReflectTube browser extension. You (the LLM agent) are the wiki's maintainer.

## Layers

- sources/ — raw source files written by the ReflectTube extension. One file
  per watched video: the user's reflection, video metadata, and transcript.
  IMMUTABLE — never edit or delete files here.
- wiki/ — the wiki. You own this layer entirely: create, update, and
  cross-link pages. The user reads it but does not write it.
- CLAUDE.md — this file. The user and you co-evolve it as conventions emerge.

## Ingest workflow

When the user says "ingest" (or "ingest new sources"):

1. List sources/*.md and compare against wiki/log.md to find files not yet
   ingested.
2. For each new source, oldest first:
   a. Read it fully — reflection, description, transcript.
   b. Write or update a summary page wiki/videos/<same-filename> capturing
      the key ideas, with the user's reflection quoted or paraphrased.
   c. Create or update concept pages (wiki/concepts/) and entity pages
      (wiki/entities/ — channels, people, products) that the video touches.
      Link with [[wikilinks]]. Note where new claims contradict existing pages.
   d. Update wiki/index.md with any new pages.
   e. Append to wiki/log.md: ## [YYYY-MM-DD] ingest | <video title>
3. Briefly report what was ingested and which pages changed.

## Query

Answer questions from wiki pages first (start at wiki/index.md), drilling into
sources/ only for detail. If an answer produces durable insight, file it back
into the wiki as a page and index it.

## Lint

When the user says "lint the wiki": look for orphan pages, contradictions,
stale claims superseded by newer sources, concepts mentioned often but lacking
a page, and missing cross-references. Report findings; fix what's mechanical.

## Page conventions

- YAML frontmatter on every wiki page: tags, created, updated, sources
  (list of source filenames the page draws on).
- Filenames: lowercase, hyphenated.
- Prefer many small, linked pages over few large ones.
`;

  const INDEX_MD_TEMPLATE = `# Wiki Index

_Maintained by the LLM agent. One line per page: link + one-line summary,
organized by category._
`;

  const LOG_MD_TEMPLATE = `# Wiki Log

_Append-only record of wiki operations. One entry per operation, formatted:_
## [YYYY-MM-DD] ingest | <video title>
`;

  // ── Pure builders ───────────────────────────────────────────────────────────

  function slugify(str) {
    return String(str)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/, '');
  }

  /** Base filename (no extension): YYYY-MM-DD-title-slug */
  function sourceFilename(entry) {
    const date = (entry.watched_at || '').slice(0, 10) || 'undated';
    const slug = slugify(entry.video_title || '') || 'untitled';
    return `${date}-${slug}`;
  }

  function buildSourceMarkdown(entry) {
    const esc   = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const title = entry.video_title || 'Unknown Video';

    const lines = [
      '---',
      'type: reflecttube-source',
      `id: ${entry.id}`,
      `title: "${esc(title)}"`,
      `url: ${entry.video_url}`,
      `site: ${entry.site || 'unknown'}`,
    ];
    if (entry.channel) lines.push(`channel: "${esc(entry.channel)}"`);
    lines.push(`watched: ${entry.watched_at}`, '---', '', `# ${title}`, '', '## My Reflection', '');
    lines.push(
      entry.skipped || !entry.reflection_text
        ? '_Skipped — no reflection written._'
        : entry.reflection_text
    );
    if (entry.description) lines.push('', '## Video Description', '', entry.description);
    if (entry.transcript)  lines.push('', '## Transcript', '', entry.transcript);
    return lines.join('\n') + '\n';
  }

  return { slugify, sourceFilename, buildSourceMarkdown,
           CLAUDE_MD_TEMPLATE, INDEX_MD_TEMPLATE, LOG_MD_TEMPLATE };
})();
```

(Sync functions are added to this module in Task 5.)

- [ ] **Step 6: Run the unit tests to verify they pass**

Run: `npx playwright test --project=popup -g "buildSourceMarkdown|sourceFilename"`
Expected: PASS (3 tests)

- [ ] **Step 7: Run the whole popup project for regressions**

Run: `npx playwright test --project=popup`
Expected: PASS

- [ ] **Step 8: Commit**

```bash
git add wiki.js popup.html playwright.config.js tests/wiki.spec.js
git commit -m "feat: wiki source markdown builder, filenames, and schema templates"
```

---

### Task 5: wiki.js — scaffold + sync into the vault

**Files:**
- Modify: `wiki.js`
- Test: `tests/wiki.spec.js`

- [ ] **Step 1: Add the in-memory FS mock and failing sync tests**

Add to `tests/wiki.spec.js`:

```js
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
  const count = await page.evaluate(async () => {
    const handle  = await window.__testVaultDB.load();
    const entries = await new Promise((res) =>
      chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
    return ReflectWiki.syncSources(handle, entries.filter((e) => e.exported !== true),
      async (id) => {
        const all = await new Promise((res) =>
          chrome.storage.local.get(['reflecttube_reflections'], (r) => res(r.reflecttube_reflections || [])));
        const entry = all.find((e) => e.id === id);
        if (entry) entry.exported = true;
        await new Promise((res) => chrome.storage.local.set({ reflecttube_reflections: all }, res));
      });
  });

  expect(count).toBe(2);
  const fs = await readFs(page);
  expect(fs['CLAUDE.md']).toContain('ReflectTube Wiki — Schema');
  expect(fs['wiki/index.md']).toContain('# Wiki Index');
  expect(fs['wiki/log.md']).toContain('# Wiki Log');
  expect(fs['sources/2026-07-01-first-video.md']).toContain('First Video');
  expect(fs['sources/2026-07-02-second-video.md']).toContain('_Skipped — no reflection written._');

  const { readStorage } = require('./helpers');
  const stored = await readStorage(context);
  expect(stored.every((e) => e.exported === true)).toBe(true);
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx playwright test --project=popup -g "syncSources"`
Expected: FAIL with `ReflectWiki.syncSources is not a function`.

- [ ] **Step 3: Implement scaffold + sync in wiki.js**

Add inside the IIFE (before the `return`), and extend the return statement:

```js
  // ── Vault I/O ───────────────────────────────────────────────────────────────

  async function _writeFile(dir, name, content) {
    const fh = await dir.getFileHandle(name, { create: true });
    const w  = await fh.createWritable();
    await w.write(content);
    await w.close();
  }

  /** Write only if the file doesn't exist — user/LLM-owned files are sacred. */
  async function _writeIfAbsent(dir, name, content) {
    try {
      await dir.getFileHandle(name);
      return false;
    } catch (err) {
      if (err.name !== 'NotFoundError') throw err;
      await _writeFile(dir, name, content);
      return true;
    }
  }

  /** Create sources/ + wiki/ and the schema/stub files (once). */
  async function ensureScaffold(dirHandle) {
    await dirHandle.getDirectoryHandle('sources', { create: true });
    const wikiDir = await dirHandle.getDirectoryHandle('wiki', { create: true });
    await _writeIfAbsent(dirHandle, 'CLAUDE.md', CLAUDE_MD_TEMPLATE);
    await _writeIfAbsent(wikiDir, 'index.md', INDEX_MD_TEMPLATE);
    await _writeIfAbsent(wikiDir, 'log.md', LOG_MD_TEMPLATE);
  }

  /**
   * Pick a filename for the entry. If the natural name is taken by a file
   * from a DIFFERENT entry (id mismatch in its frontmatter), suffix -2, -3…
   * A file from the SAME entry (retry after a crash) is overwritten.
   */
  async function _resolveFilename(sourcesDir, entry) {
    const base = sourceFilename(entry);
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? `${base}.md` : `${base}-${i}.md`;
      let existing;
      try {
        existing = await sourcesDir.getFileHandle(name);
      } catch (err) {
        if (err.name !== 'NotFoundError') throw err;
        return name; // free slot
      }
      const text = await (await existing.getFile()).text();
      if (text.includes(`id: ${entry.id}`)) return name; // same entry — retry
    }
    return `${base}-${String(entry.id).slice(0, 8)}.md`;
  }

  /**
   * Write every pending entry into <vault>/sources/, oldest first.
   * Calls markExported(entry.id) after each successful write, so a failure
   * mid-sync leaves the remainder pending for the next run.
   * Returns the number of files written.
   */
  async function syncSources(dirHandle, pendingEntries, markExported) {
    await ensureScaffold(dirHandle);
    const sourcesDir = await dirHandle.getDirectoryHandle('sources', { create: true });
    const sorted = [...pendingEntries].sort(
      (a, b) => new Date(a.watched_at) - new Date(b.watched_at)
    );

    let count = 0;
    for (const entry of sorted) {
      const name = await _resolveFilename(sourcesDir, entry);
      await _writeFile(sourcesDir, name, buildSourceMarkdown(entry));
      await markExported(entry.id);
      count++;
    }
    return count;
  }
```

New return statement:

```js
  return { slugify, sourceFilename, buildSourceMarkdown,
           ensureScaffold, syncSources,
           CLAUDE_MD_TEMPLATE, INDEX_MD_TEMPLATE, LOG_MD_TEMPLATE };
```

- [ ] **Step 4: Run the sync tests to verify they pass**

Run: `npx playwright test --project=popup -g "syncSources"`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add wiki.js tests/wiki.spec.js
git commit -m "feat: wiki scaffold and idempotent source sync into the vault"
```

---

### Task 6: Popup integration — auto-sync, sync button, pending badge

**Files:**
- Modify: `popup.html`
- Modify: `popup.js`
- Test: `tests/wiki.spec.js`

- [ ] **Step 1: Write the failing e2e tests**

Add to `tests/wiki.spec.js`:

```js
// ── Popup integration ────────────────────────────────────────────────────────

test('popup auto-syncs pending sources on open when permission granted', async () => {
  await seedStorage(context, [
    makeWikiEntry({ video_title: 'Auto Synced', watched_at: '2026-07-05T10:00:00Z' }),
  ]);

  const page = await openPopupWithFsMock(context, extensionId);
  await expect(page.locator('.toast')).toContainText('Synced 1 source');

  const fs = await readFs(page);
  expect(fs['sources/2026-07-05-auto-synced.md']).toContain('Auto Synced');
  expect(fs['CLAUDE.md']).toContain('ReflectTube Wiki — Schema');

  const { readStorage } = require('./helpers');
  const stored = await readStorage(context);
  expect(stored[0].exported).toBe(true);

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
  await seedStorage(context, [
    makeWikiEntry({ video_title: 'Manual One', watched_at: '2026-07-06T10:00:00Z', exported: true }),
    makeWikiEntry({ video_title: 'Manual Two', watched_at: '2026-07-07T10:00:00Z' }),
  ]);

  const page = await openPopupWithFsMock(context, extensionId);
  // Auto-sync already ran for the pending entry on open; wait for it
  await expect(page.locator('.toast')).toContainText('Synced 1 source');

  await page.click('#btn-wiki-sync');
  await expect(page.locator('.toast')).toContainText('Nothing to sync');

  const fs = await readFs(page);
  const sourceFiles = Object.keys(fs).filter((k) => k.startsWith('sources/'));
  // Only the pending entry was written; the exported:true one was not re-exported
  expect(sourceFiles).toEqual(['sources/2026-07-07-manual-two.md']);
  await page.close();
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx playwright test --project=popup -g "auto-syncs|skips auto-sync|Sync to wiki|wiki bar"`
Expected: FAIL — `#wiki-bar` / `#btn-wiki-sync` don't exist.

- [ ] **Step 3: Add the wiki bar to popup.html**

Directly below the existing `<div class="vault-bar" …>…</div>` block, add:

```html
  <!-- Wiki sync bar (visible only when a vault is connected) -->
  <div class="vault-bar" id="wiki-bar" style="display:none">
    <div class="vault-status">
      <span class="vault-icon">🧠</span>
      <span class="vault-label" id="wiki-pending"></span>
    </div>
    <button class="btn btn-vault" id="btn-wiki-sync" title="Write pending reflections + transcripts into the vault's sources/ folder">
      Sync to wiki
    </button>
  </div>
```

(Reuses the existing `vault-bar`/`btn-vault` styles — no CSS changes needed.)

- [ ] **Step 4: Wire it up in popup.js**

(a) After the `clearAllReflections` function, add:

```js
function markExported(id) {
  return getAllReflections().then((all) => {
    const entry = all.find((e) => e.id === id);
    if (entry) entry.exported = true;
    return new Promise((resolve) =>
      chrome.storage.local.set({ [STORAGE_KEY]: all }, resolve)
    );
  });
}
```

(b) After `setVaultUI`, add:

```js
// ── Wiki sync ────────────────────────────────────────────────────────────────

function updateWikiBar(handle, reflections) {
  const bar = document.getElementById('wiki-bar');
  if (!handle) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  const pending = reflections.filter((e) => e.exported !== true).length;
  document.getElementById('wiki-pending').textContent = pending
    ? `${pending} pending source${pending !== 1 ? 's' : ''}`
    : 'Wiki up to date';
}

/**
 * Sync pending entries into the vault's sources/ folder.
 * interactive=false (popup open): silent on no-permission / nothing pending.
 * interactive=true (button click): may prompt for permission, always toasts.
 */
async function syncWiki(vaultHandle, { interactive }) {
  if (!vaultHandle) return;
  const reflections = await getAllReflections();
  const pending = reflections.filter((e) => e.exported !== true);
  updateWikiBar(vaultHandle, reflections);

  if (pending.length === 0) {
    if (interactive) showToast('Nothing to sync');
    return;
  }

  const opts = { mode: 'readwrite' };
  let granted = (await vaultHandle.queryPermission(opts)) === 'granted';
  if (!granted && interactive) {
    granted = (await vaultHandle.requestPermission(opts)) === 'granted';
  }
  if (!granted) {
    if (interactive) showToast('Permission denied — try reconnecting the vault', true);
    return;
  }

  try {
    const count = await ReflectWiki.syncSources(vaultHandle, pending, markExported);
    showToast(`Synced ${count} source${count !== 1 ? 's' : ''} to wiki`);
  } catch (err) {
    console.error('[ReflectTube] Wiki sync error:', err);
    showToast('Wiki sync failed — will retry next time', true);
  }
  updateWikiBar(vaultHandle, await getAllReflections());
}
```

(c) In `init()`, after `setVaultUI(vaultHandle ? vaultHandle.name : null);`, add:

```js
  updateWikiBar(vaultHandle, reflections);
  if (vaultHandle) syncWiki(vaultHandle, { interactive: false });
```

(d) In the vault **connect** success path (after `showToast(\`Connected to "${handle.name}"\`);`), add:

```js
      updateWikiBar(vaultHandle, await getAllReflections());
      syncWiki(vaultHandle, { interactive: false });
```

(e) In the vault **disconnect** path (after `setVaultUI(null);`), add:

```js
      updateWikiBar(null, []);
```

(f) Register the button handler inside `init()` next to the other button handlers:

```js
  document.getElementById('btn-wiki-sync').addEventListener('click', () => {
    syncWiki(vaultHandle, { interactive: true });
  });
```

(g) In the `chrome.storage.onChanged` listener, after `renderList(reflections);`, add:

```js
      updateWikiBar(vaultHandle, reflections);
```

- [ ] **Step 5: Run the new tests to verify they pass**

Run: `npx playwright test --project=popup -g "auto-syncs|skips auto-sync|Sync to wiki|wiki bar"`
Expected: PASS (4 tests)

- [ ] **Step 6: Run the whole popup project for regressions**

Run: `npx playwright test --project=popup`
Expected: PASS. The pre-existing `vault.spec.js` mocks return `queryPermission → 'prompt'`, so the new auto-sync silently no-ops there; their mock handles lack `getDirectoryHandle` but it's never reached without permission.

- [ ] **Step 7: Commit**

```bash
git add popup.html popup.js tests/wiki.spec.js
git commit -m "feat: auto-sync wiki sources on popup open, with pending badge and manual sync"
```

---

### Task 7: Full-suite verification

- [ ] **Step 1: Run everything**

Run: `npx playwright test`
Expected: all tests pass across both projects.

- [ ] **Step 2: If anything fails, fix it before proceeding** (use superpowers:systematic-debugging), then re-run until green.

- [ ] **Step 3: Commit any fixes**

```bash
git status   # commit only if fixes were made
```
