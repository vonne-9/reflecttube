# Live Reflection Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the viewer write a YouTube video's reflection in an opt-in side panel while it plays, editing the same single `reflection_text` the end-of-video modal uses.

**Architecture:** A new content-script module `panel.js` (`ReflectPanel`) renders a right-edge toggle tab and a textarea sidebar; `content.js` owns a per-viewing entry id (`_currentEntryId`) and routes both the panel's debounced autosave and the modal's submit/skip through a new id-based upsert in `storage.js`. Re-watching a video creates a new entry, so previous reflections are never overwritten. `popup.js`/`wiki.js` switch exported-state from a set of ids to an `{id: updated_at}` map so post-sync edits re-sync.

**Tech Stack:** Vanilla JS Chrome MV3 extension (no build step), IIFE modules exposing one global each, Playwright headless e2e tests.

**Spec:** `docs/superpowers/specs/2026-07-29-live-reflection-panel-design.md`

**Conventions:** Content scripts load in manifest order and share one isolated world. Tests cannot call content-script globals directly (`page.evaluate` runs in the main world) — cross-world signals go through DOM attributes (`data-rt-ready`, new `data-rt-panel`), and storage is asserted via the service worker (`readStorage` in `tests/helpers.js`). Tests run headless (`channel: 'chromium'`).

---

## File map

| File | Action | Responsibility |
| --- | --- | --- |
| `panel.js` | Create | `ReflectPanel`: toggle tab, sidebar textarea, debounced autosave, open/closed persistence |
| `panel.css` | Create | Panel + tab styling |
| `storage.js` | Modify | Write queue; `saveReflection(id, meta, {text, skipped})` upsert; `getById`; owns `_uuid` |
| `content.js` | Modify | `_currentEntryId` + `_viewingSeq`; panel wiring; `Alt+R`; modal-skip; modal saves via upsert |
| `manifest.json` | Modify | Register `panel.js` + `panel.css` |
| `popup.js` | Modify | Exported state as `{id: updated_at}` map; `isPending`; `markExported(id, updatedAt)` |
| `wiki.js` | Modify | `syncSources` passes `entry.updated_at` to `markExported` |
| `tests/panel.spec.js` | Create | Panel toggle/persistence/save/per-viewing-history tests |
| `tests/content.spec.js` | Modify | Modal-skip tests; existing entries gain `updated_at` |
| `tests/wiki.spec.js` | Modify | Exported-map seeding/assertions; synced-then-edited re-pending test |
| `playwright.config.js` | Modify | Content project matches `panel.spec.js` |

---

### Task 1: storage.js — write queue, `saveReflection`, `getById`

Foundational persistence. No behavioral test yet (content-script globals aren't reachable from tests); it is exercised end-to-end by Tasks 2–3. Verified here by the existing suite staying green, since `save` is reimplemented beneath it.

**Files:**
- Modify: `storage.js`

- [ ] **Step 1: Confirm the suite is green before touching anything**

Run: `npx playwright test`
Expected: 47 passed.

- [ ] **Step 2: Replace `storage.js` entirely**

```js
/**
 * storage.js
 * Abstraction layer over chrome.storage.local for reflection entries.
 * Loaded as a content script before panel.js, modal.js and content.js,
 * so ReflectStorage is available in the shared content-script scope.
 *
 * All mutations funnel through a single promise chain (_enqueue) so
 * concurrent writers — the panel's debounced autosave and the modal's
 * submit — can never interleave get→set and lose each other's writes.
 * The content script is the sole writer of STORAGE_KEY.
 */

const ReflectStorage = (() => {
  const STORAGE_KEY = 'reflecttube_reflections';

  let _queue = Promise.resolve();

  /** Run fn after all previously enqueued mutations, regardless of their outcome. */
  function _enqueue(fn) {
    const run = _queue.then(fn, fn);
    _queue = run.catch(() => {}); // a failed write must not stall the chain
    return run;
  }

  function _read() {
    return new Promise((resolve) => {
      chrome.storage.local.get([STORAGE_KEY], (result) => {
        resolve(result[STORAGE_KEY] || []);
      });
    });
  }

  function _write(entries) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [STORAGE_KEY]: entries }, () => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve();
      });
    });
  }

  function getAll() {
    return _read();
  }

  function getById(id) {
    if (!id) return Promise.resolve(null);
    return _read().then((entries) => entries.find((e) => e.id === id) || null);
  }

  function save(entry) {
    return _enqueue(async () => {
      const entries = await _read();
      entries.push(entry);
      await _write(entries);
      return entry;
    });
  }

  /**
   * Create or update a single entry; returns the saved entry (with its id).
   *
   * id null/unknown → create a new entry (fresh id, watched_at = now).
   * id found        → update that entry in place. Other entries are never
   *                   touched, so a new viewing of the same video creates a
   *                   new entry and earlier reflections are preserved.
   *
   * meta fields are filled in when provided (capture data arrives with the
   * modal, after the panel may already have created the entry).
   */
  function saveReflection(id, meta, { text, skipped }) {
    return _enqueue(async () => {
      const entries = await _read();
      const idx = id ? entries.findIndex((e) => e.id === id) : -1;
      const now = new Date().toISOString();
      const m = meta || {};

      let entry;
      if (idx === -1) {
        entry = {
          id:              _uuid(),
          video_url:       null,
          video_title:     null,
          watched_at:      now,
          reflection_text: null,
          skipped:         false,
          site:            null,
          channel:         null,
          description:     null,
          transcript:      null,
        };
        entries.push(entry);
      } else {
        entry = entries[idx];
      }

      if (m.video_url)   entry.video_url   = m.video_url;
      if (m.video_title) entry.video_title = m.video_title;
      if (m.site)        entry.site        = m.site;
      if (m.channel     != null) entry.channel     = m.channel;
      if (m.description != null) entry.description = m.description;
      if (m.transcript  != null) entry.transcript  = m.transcript;

      entry.reflection_text = text;
      entry.skipped         = Boolean(skipped);
      entry.updated_at      = now;

      await _write(entries);
      return entry;
    });
  }

  function clear() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove([STORAGE_KEY], () => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve();
      });
    });
  }

  function _uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  return { save, saveReflection, getAll, getById, clear };
})();
```

- [ ] **Step 3: Run the suite — existing behavior must be unchanged**

Run: `npx playwright test`
Expected: 47 passed (the modal path still uses `save`, now queued).

- [ ] **Step 4: Commit**

```bash
git add storage.js
git commit -m "feat: id-based reflection upsert and serialized writes in storage"
```

---

### Task 2: panel.js + panel.css + manifest — the sidebar and its toggle

UI and open/close only; saving is wired in Task 3 (`onSave` is passed but `content.js` does not yet persist).

**Files:**
- Create: `panel.js`, `panel.css`
- Modify: `manifest.json`, `content.js` (activation only), `playwright.config.js`
- Test: `tests/panel.spec.js`

- [ ] **Step 1: Write the failing tests**

Create `tests/panel.spec.js`:

```js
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
```

- [ ] **Step 2: Add `panel.spec.js` to the content project**

In `playwright.config.js`, change the content project's `testMatch` to:

```js
      testMatch: /content\.spec\.js|panel\.spec\.js/,
```

- [ ] **Step 3: Run to verify failure**

Run: `npx playwright test --project=content -g "panel|Alt\\+R"`
Expected: FAIL — `page.waitForSelector('[data-rt-panel]')` times out (panel doesn't exist).

- [ ] **Step 4: Create `panel.js`**

```js
/**
 * panel.js
 * The live reflection side panel: an opt-in sidebar for writing a video's
 * reflection while it plays. Edits the SAME single reflection_text the
 * end-of-video modal writes — no timestamps, no separate notes.
 *
 * Pure UI: it knows nothing about the <video> element or entry identity.
 * content.js supplies onSave and drives setText/setVisible.
 * Owns one storage key of its own — the open/closed preference.
 *
 * Consumed by: content.js (YouTube only)
 */

const ReflectPanel = (() => {
  const SAVE_DEBOUNCE_MS = 500;
  const OPEN_KEY         = 'reflecttube_panel_open';
  const STATUS_CLEAR_MS  = 1500;

  let _tab       = null;
  let _root      = null;
  let _textarea  = null;
  let _status    = null;
  let _onSave    = null;
  let _timer     = null;
  let _statusTimer = null;
  let _open      = false;
  let _visible   = true;

  /** Build the panel DOM and restore the open/closed preference. */
  function init({ onSave }) {
    if (_root) return;
    _onSave = onSave;
    _build();
    chrome.storage.local.get([OPEN_KEY], (result) => {
      _open = Boolean(result[OPEN_KEY]);
      _apply();
    });
  }

  function _build() {
    _tab = document.createElement('button');
    _tab.id   = 'reflecttube-panel-tab';
    _tab.type = 'button';
    _tab.textContent = 'Reflect';
    _tab.setAttribute('aria-label', 'Toggle ReflectTube reflection panel');
    _tab.addEventListener('click', toggle);
    document.body.appendChild(_tab);

    _root = document.createElement('aside');
    _root.id = 'reflecttube-panel';
    _root.setAttribute('aria-label', 'ReflectTube reflection');
    _root.innerHTML = `
      <div id="reflecttube-panel-header">
        <span id="reflecttube-panel-brand">ReflectTube</span>
        <button id="reflecttube-panel-close" type="button" aria-label="Close panel">×</button>
      </div>
      <div id="reflecttube-panel-hint">Write as you watch — saved automatically.</div>
      <textarea
        id="reflecttube-panel-textarea"
        maxlength="2000"
        placeholder="What are you thinking so far?"
        aria-label="Your reflection"
      ></textarea>
      <div id="reflecttube-panel-status" aria-live="polite"></div>
    `;
    document.body.appendChild(_root);

    _textarea = document.getElementById('reflecttube-panel-textarea');
    _status   = document.getElementById('reflecttube-panel-status');
    document.getElementById('reflecttube-panel-close')
      .addEventListener('click', close);

    _textarea.addEventListener('input', () => {
      _setStatus('');
      if (_timer) clearTimeout(_timer);
      _timer = setTimeout(() => { _timer = null; flush(); }, SAVE_DEBOUNCE_MS);
    });

    _apply();
  }

  /**
   * Persist the current text now, cancelling any pending debounce.
   * Called by the debounce, and by content.js before navigation / at video end.
   * Resolves once the save settles; never rejects.
   */
  function flush() {
    if (_timer) { clearTimeout(_timer); _timer = null; }
    if (!_onSave || !_textarea) return Promise.resolve();
    const text = _textarea.value;
    return Promise.resolve()
      .then(() => _onSave(text))
      .then((saved) => { if (saved) _setStatus('Saved'); })
      .catch((err) => {
        console.error('[ReflectTube] Panel save failed:', err);
        _setStatus('Save failed');
      });
  }

  /** Replace the textarea contents (new viewing, or restoring the current one). */
  function setText(text) {
    if (!_textarea) return;
    if (_timer) { clearTimeout(_timer); _timer = null; }
    _textarea.value = text || '';
    _setStatus('');
  }

  /** Hide the panel and its tab entirely (e.g. away from a watch page). */
  function setVisible(visible) {
    _visible = Boolean(visible);
    _apply();
  }

  function open()   { _open = true;  _apply(); _persistOpen(); if (_textarea) _textarea.focus(); }
  function close()  { _open = false; _apply(); _persistOpen(); }
  function toggle() { if (_open) close(); else open(); }
  function isOpen() { return _open; }

  function _apply() {
    if (!_root) return;
    const shown = _visible && _open;
    _root.classList.toggle('rt-open', shown);
    if (_tab) {
      _tab.classList.toggle('rt-hidden', !_visible);
      _tab.setAttribute('aria-expanded', String(shown));
    }
    // Cross-world signal for tests (window.* is isolated per world).
    document.documentElement.setAttribute('data-rt-panel', shown ? 'open' : 'closed');
  }

  function _persistOpen() {
    chrome.storage.local.set({ [OPEN_KEY]: _open });
  }

  function _setStatus(text) {
    if (!_status) return;
    _status.textContent = text;
    if (_statusTimer) { clearTimeout(_statusTimer); _statusTimer = null; }
    if (text) {
      _statusTimer = setTimeout(() => {
        _statusTimer = null;
        if (_status) _status.textContent = '';
      }, STATUS_CLEAR_MS);
    }
  }

  return { init, flush, setText, setVisible, open, close, toggle, isOpen };
})();
```

- [ ] **Step 5: Create `panel.css`**

```css
/* panel.css — live reflection side panel and its toggle tab */

#reflecttube-panel-tab {
  position: fixed;
  top: 50%;
  right: 0;
  transform: translateY(-50%);
  z-index: 2147483000;
  padding: 12px 6px;
  border: none;
  border-radius: 8px 0 0 8px;
  background: #1f2937;
  color: #f9fafb;
  font: 600 11px/1.2 system-ui, -apple-system, sans-serif;
  letter-spacing: 0.08em;
  writing-mode: vertical-rl;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}

#reflecttube-panel-tab:hover { background: #374151; }
#reflecttube-panel-tab.rt-hidden { display: none; }

#reflecttube-panel {
  position: fixed;
  top: 0;
  right: 0;
  width: 340px;
  max-width: 90vw;
  height: 100vh;
  z-index: 2147483001;
  display: none;
  flex-direction: column;
  gap: 10px;
  box-sizing: border-box;
  padding: 16px;
  background: #111827;
  color: #f9fafb;
  font: 14px/1.5 system-ui, -apple-system, sans-serif;
  box-shadow: -4px 0 24px rgba(0, 0, 0, 0.45);
}

#reflecttube-panel.rt-open { display: flex; }

#reflecttube-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

#reflecttube-panel-brand {
  font-weight: 700;
  letter-spacing: 0.02em;
}

#reflecttube-panel-close {
  border: none;
  background: transparent;
  color: #9ca3af;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
}

#reflecttube-panel-close:hover { color: #f9fafb; }

#reflecttube-panel-hint {
  color: #9ca3af;
  font-size: 12px;
}

#reflecttube-panel-textarea {
  flex: 1;
  min-height: 160px;
  resize: none;
  box-sizing: border-box;
  padding: 10px;
  border: 1px solid #374151;
  border-radius: 8px;
  background: #1f2937;
  color: #f9fafb;
  font: inherit;
}

#reflecttube-panel-textarea:focus {
  outline: none;
  border-color: #6366f1;
}

#reflecttube-panel-status {
  min-height: 16px;
  color: #10b981;
  font-size: 12px;
}
```

- [ ] **Step 6: Register in `manifest.json`**

Change the content-script `js` and `css` arrays to:

```json
      "js": ["storage.js", "capture.js", "panel.js", "modal.js", "content.js"],
      "css": ["modal.css", "panel.css"],
```

- [ ] **Step 7: Activate the panel from `content.js` (YouTube only)**

(a) Add to the state block at the top of the IIFE:

```js
  let _panelReady = false; // ReflectPanel initialised (YouTube only)
```

(b) Add these functions in the Initialisation section, above `init()`:

```js
  /** Create the panel on YouTube only; Instagram keeps modal-only behaviour. */
  function _initPanel() {
    if (_panelReady || _getSite() !== 'youtube') return;
    ReflectPanel.init({ onSave: _handlePanelSave });
    _panelReady = true;
  }

  /** Alt+R toggles the panel, except while typing elsewhere on the page. */
  function _onKeydown(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if ((e.key || '').toLowerCase() !== 'r') return;
    if (!_panelReady) return;
    const t   = e.target;
    const tag = t && t.tagName;
    const inPanel = Boolean(t && t.closest && t.closest('#reflecttube-panel'));
    const typing  = tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(t && t.isContentEditable);
    if (typing && !inPanel) return;
    e.preventDefault();
    ReflectPanel.toggle();
  }
```

(c) Add a temporary no-op save handler in the Event handlers section (Task 3 replaces it):

```js
  /** Persist the panel's text into the current viewing's entry. */
  async function _handlePanelSave(text) {
    return false; // wired to storage in Task 3
  }
```

(d) In `init()`, before the bootstrap `_onNavigation()` call, add:

```js
    _initPanel();
    document.addEventListener('keydown', _onKeydown, true);
```

(e) In `_onNavigation()`, immediately after `_currentVideoId = _getVideoId();`, add:

```js
    if (_panelReady) ReflectPanel.setVisible(true);
```

and in the early-return branch for non-watch pages (just before `return;`), add:

```js
      if (_panelReady) ReflectPanel.setVisible(false);
```

- [ ] **Step 8: Run the panel tests**

Run: `npx playwright test --project=content -g "panel|Alt\\+R"`
Expected: PASS (5 tests).

- [ ] **Step 9: Run the full suite**

Run: `npx playwright test`
Expected: 52 passed (47 existing + 5 new).

- [ ] **Step 10: Commit**

```bash
git add panel.js panel.css manifest.json content.js playwright.config.js tests/panel.spec.js
git commit -m "feat: live reflection side panel with toggle tab and Alt+R shortcut"
```

---

### Task 3: Wire panel + modal to per-viewing entries

The behavioral core: typing saves, a second edit updates the same entry, a new viewing creates a new entry, and the modal is skipped when the viewing already has a reflection.

**Files:**
- Modify: `content.js`
- Test: `tests/panel.spec.js`, `tests/content.spec.js`

- [ ] **Step 1: Write the failing tests**

Append to `tests/panel.spec.js`:

```js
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
  await page.click('#reflecttube-panel-tab');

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
  await page.click('#reflecttube-panel-tab');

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
  await page.click('#reflecttube-panel-tab');

  await page.fill('#reflecttube-panel-textarea', '    ');
  await page.waitForTimeout(1200);

  expect(await readStorage(context)).toHaveLength(0);
  await page.close();
});

test('a new viewing creates a separate entry and preserves the earlier one', async () => {
  const page = await gotoMockWatch(context);
  await page.click('#reflecttube-panel-tab');

  await page.fill('#reflecttube-panel-textarea', 'Reflection from the first viewing.');
  const first = await waitForEntries(context, 1);

  // SPA-navigate to a different video; content.js resets the viewing
  await page.evaluate((url) => history.pushState({}, '', url), MOCK_URL_2);
  await expect(page.locator('#reflecttube-panel-textarea')).toHaveValue('');

  await page.fill('#reflecttube-panel-textarea', 'Reflection from the second viewing.');
  const both = await waitForEntries(context, 2);

  const older = both.find((e) => e.id === first[0].id);
  const newer = both.find((e) => e.id !== first[0].id);
  expect(older.reflection_text).toBe('Reflection from the first viewing.');
  expect(newer.reflection_text).toBe('Reflection from the second viewing.');
  await page.close();
});
```

Append to the YouTube section of `tests/content.spec.js` (before the Instagram section):

```js
test('modal is skipped when the panel already holds a reflection', async () => {
  const page = await gotoMockVideo(context);

  await page.click('#reflecttube-panel-tab');
  await page.fill('#reflecttube-panel-textarea', 'Already reflected while watching.');
  await page.waitForTimeout(1200); // let the debounced autosave land

  await fireVideoEnded(page);
  await page.waitForTimeout(1000);

  await expect(page.locator('#reflecttube-overlay')).toHaveCount(0);
  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].reflection_text).toBe('Already reflected while watching.');
  expect(entries[0].skipped).toBe(false);
  await page.close();
});

test('modal submit updates the panel-created entry rather than duplicating', async () => {
  const page = await gotoMockVideo(context);

  await page.click('#reflecttube-panel-tab');
  await page.fill('#reflecttube-panel-textarea', '   '); // keeps the modal eligible
  await page.click('#reflecttube-panel-tab');            // close the panel

  await fireVideoEnded(page);
  await waitForModal(page);
  await page.fill('#reflecttube-textarea', 'Final reflection written in the modal.');
  await page.click('#reflecttube-submit-btn');
  await expect(page.locator('#reflecttube-overlay')).toBeHidden({ timeout: 6000 });

  const entries = await readStorage(context);
  expect(entries).toHaveLength(1);
  expect(entries[0].reflection_text).toBe('Final reflection written in the modal.');
  await page.close();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx playwright test --project=content -g "creates one entry|same entry|whitespace-only|separate entry|modal is skipped"`
Expected: FAIL — no entries are written (`_handlePanelSave` is still the Task 2 no-op) and the modal still shows.

- [ ] **Step 3: Replace the Task 2 stub and the modal persistence in `content.js`**

(a) Add to the state block:

```js
  let _currentEntryId = null; // entry for the current viewing session
  let _viewingSeq     = 0;    // increments per navigation; guards late saves
```

(b) Replace the placeholder `_handlePanelSave` with:

```js
  /**
   * Persist the panel's text into the current viewing's entry.
   * Returns true when something was saved. The first non-empty save of a
   * viewing creates the entry; later saves update it.
   */
  async function _handlePanelSave(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return false; // never create an entry for empty text
    const seq = _viewingSeq;    // captured synchronously
    try {
      const entry = await ReflectStorage.saveReflection(
        _currentEntryId,
        _buildMeta({ title: _resolveTitle(), url: location.href }),
        { text: trimmed, skipped: false }
      );
      // Ignore a late save that resolved after navigating to a new viewing.
      if (seq === _viewingSeq) _currentEntryId = entry.id;
      return true;
    } catch (err) {
      console.error('[ReflectTube] Failed to save panel reflection:', err);
      return false;
    }
  }
```

(c) Replace `_handleSubmit` / `_handleSkip` / `_buildEntry` with:

```js
  async function _handleSubmit(text, title, url) {
    const captured = await _withTimeout(_capturePromise, 4000);
    await _persistReflection({ title, url, text, skipped: false, captured });
    _afterModal();
  }

  async function _handleSkip(title, url) {
    const captured = await _withTimeout(_capturePromise, 4000);
    await _persistReflection({ title, url, text: null, skipped: true, captured });
    _afterModal();
  }

  /** Upsert the current viewing's entry from the modal. */
  async function _persistReflection({ title, url, text, skipped, captured }) {
    const seq = _viewingSeq;
    try {
      const entry = await ReflectStorage.saveReflection(
        _currentEntryId,
        _buildMeta({ title, url, captured }),
        { text, skipped }
      );
      if (seq === _viewingSeq) _currentEntryId = entry.id;
    } catch (err) {
      console.error('[ReflectTube] Failed to save reflection:', err);
    }
  }

  function _buildMeta({ title, url, captured }) {
    const c = captured || {};
    return {
      video_url:   url,
      video_title: title,
      site:        c.site || _getSite(),
      channel:     c.channel,
      description: c.description,
      transcript:  c.transcript,
    };
  }
```

Also delete the now-unused `_uuid` from `content.js` (ids are minted in `storage.js`).

(d) Replace `_onEnded` with a version that skips the modal when the viewing already has a reflection:

```js
  async function _onEnded() {
    if (_triggered) return;
    // Land any in-flight panel text first, then decide.
    if (_panelReady) await ReflectPanel.flush();
    if (await _hasReflection()) {
      _triggered = true; // reflection already captured live — no modal
      return;
    }
    if (!_triggered) _trigger();
  }

  /** True when the current viewing's entry already holds a reflection. */
  async function _hasReflection() {
    if (!_currentEntryId) return false;
    try {
      const entry = await ReflectStorage.getById(_currentEntryId);
      return Boolean(entry && entry.reflection_text && entry.reflection_text.trim());
    } catch (err) {
      return false;
    }
  }
```

(e) In `_onNavigation()`, reset the viewing. Immediately after the `const keepModal = _modalOpen;` line, add:

```js
    // Flush the outgoing viewing's text BEFORE the viewing id resets.
    if (_panelReady) ReflectPanel.flush();
    _viewingSeq += 1;
    _currentEntryId = null;
    if (_panelReady) ReflectPanel.setText('');
```

(f) In `init()`, flush pending text when the page is hidden or unloaded. Add next to the keydown listener:

```js
    window.addEventListener('pagehide', () => { if (_panelReady) ReflectPanel.flush(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && _panelReady) ReflectPanel.flush();
    });
```

- [ ] **Step 4: Run the new tests**

Run: `npx playwright test --project=content -g "creates one entry|same entry|whitespace-only|separate entry|modal is skipped|modal submit updates"`
Expected: PASS (6 tests).

- [ ] **Step 5: Run the full suite**

Run: `npx playwright test`
Expected: 58 passed (52 + 6). Existing modal tests still pass because a viewing with no panel text still triggers the modal, and `saveReflection(null, …)` creates the entry exactly as `save` used to.

- [ ] **Step 6: Commit**

```bash
git add content.js tests/panel.spec.js tests/content.spec.js
git commit -m "feat: panel and modal write one entry per viewing session"
```

---

### Task 4: Re-sync edited entries (`updated_at` map)

An entry edited after being synced must reach the vault again.

**Files:**
- Modify: `popup.js`, `wiki.js`
- Test: `tests/wiki.spec.js`

- [ ] **Step 1: Update the test seeding and add the re-pending test**

In `tests/wiki.spec.js`:

(a) `makeWikiEntry` gains an `updated_at` (so seeded entries look like real ones). Change it to:

```js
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
```

(b) Rename the seeding helper to write a map. Replace `seedExportedIds` with:

```js
/** Seed the exported-state map ({id: updated_at}) via the service worker. */
async function seedExported(context, map) {
  const sw = context.serviceWorkers()[0];
  await sw.evaluate((m) => new Promise((res) =>
    chrome.storage.local.set({ reflecttube_exported_ids: m }, res)), map);
}
```

Update its two call sites: `beforeEach` becomes `await seedExported(context, {});`, and the button test's seeding becomes:

```js
  await seedExported(context, { [manualOne.id]: manualOne.updated_at });
```

(c) In the auto-sync test, the exported-state assertion becomes a map lookup:

```js
  const exported = await page.evaluate(() => new Promise((res) =>
    chrome.storage.local.get(['reflecttube_exported_ids'], (r) =>
      res(r.reflecttube_exported_ids || {}))));
  expect(Object.keys(exported)).toContain(entry.id);
  expect(exported[entry.id]).toBe(entry.updated_at);
```

(d) Add a new test at the end of the popup-integration section:

```js
test('an entry edited after syncing is pending again and re-syncs', async () => {
  const entry = makeWikiEntry({
    video_title: 'Edited Later',
    watched_at:  '2026-07-08T10:00:00Z',
    reflection_text: 'First version of my reflection.',
    updated_at:  '2026-07-08T10:00:00.000Z',
  });
  await seedStorage(context, [entry]);
  await seedExported(context, { [entry.id]: entry.updated_at });

  // Nothing pending: already synced at this updated_at
  const page = await openPopupWithFsMock(context, extensionId);
  await expect(page.locator('#wiki-pending')).toHaveText('Wiki up to date');
  await page.close();

  // Simulate a panel edit: new text + newer updated_at
  await seedStorage(context, [{
    ...entry,
    reflection_text: 'Second version, edited in the panel.',
    updated_at: '2026-07-08T12:00:00.000Z',
  }]);

  const page2 = await openPopupWithFsMock(context, extensionId);
  await expect(page2.locator('.toast')).toContainText('Synced 1 source');

  const fs = await readFs(page2);
  expect(fs['sources/2026-07-08-edited-later.md']).toContain('Second version, edited in the panel.');
  await expect(page2.locator('#wiki-pending')).toHaveText('Wiki up to date');
  await page2.close();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx playwright test --project=popup -g "edited after syncing"`
Expected: FAIL — with the id-array implementation the entry is treated as already exported, so the popup reports "Wiki up to date" and never re-syncs.

- [ ] **Step 3: Update `popup.js`**

Replace `getExportedIds` and `markExported` with:

```js
/**
 * Map of entry id → the entry's updated_at at the time it was last synced.
 * A legacy array-of-ids value is read as {id: null}, so entries synced under
 * the old format stay synced until they are edited.
 */
function getExportedMap() {
  return new Promise((resolve) => {
    chrome.storage.local.get([EXPORTED_KEY], (result) => {
      resolve(_asMap(result[EXPORTED_KEY]));
    });
  });
}

function _asMap(raw) {
  if (Array.isArray(raw)) {
    const map = {};
    raw.forEach((id) => { map[id] = null; });
    return map;
  }
  return raw || {};
}

/** An entry needs syncing when it was never synced, or changed since. */
function isPending(entry, exported) {
  if (!(entry.id in exported)) return true;
  return exported[entry.id] !== (entry.updated_at || null);
}

/**
 * Record that an entry has been written to the wiki, at the updated_at it had.
 * Writes only EXPORTED_KEY — the popup is its sole writer — and never
 * rewrites the reflections array, so it cannot race the content script.
 */
function markExported(id, updatedAt) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get([EXPORTED_KEY], (result) => {
      const map   = _asMap(result[EXPORTED_KEY]);
      const value = updatedAt || null;
      if (id in map && map[id] === value) return resolve();
      map[id] = value;
      chrome.storage.local.set({ [EXPORTED_KEY]: map }, () => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve();
      });
    });
  });
}
```

Then update the two pending computations:

In `getPendingCount()`:

```js
async function getPendingCount() {
  const [reflections, exported] = await Promise.all([
    getAllReflections(),
    getExportedMap(),
  ]);
  return reflections.filter((e) => isPending(e, exported)).length;
}
```

In `syncWiki()`, replace the reads and filter with:

```js
    const [reflections, exported] = await Promise.all([
      getAllReflections(),
      getExportedMap(),
    ]);
    const pending = reflections.filter((e) => isPending(e, exported));
```

- [ ] **Step 4: Update `wiki.js`**

In `syncSources`, pass the entry's `updated_at` when marking it exported:

```js
      await markExported(entry.id, entry.updated_at);
```

And update the docblock line to:

```js
   * Calls markExported(entry.id, entry.updated_at) after each successful write,
   * so a failure mid-sync leaves the remainder pending for the next run.
```

- [ ] **Step 5: Run the wiki tests**

Run: `npx playwright test --project=popup`
Expected: PASS — all popup tests including the new re-sync test.

- [ ] **Step 6: Run the full suite**

Run: `npx playwright test`
Expected: 59 passed (58 + 1).

- [ ] **Step 7: Commit**

```bash
git add popup.js wiki.js tests/wiki.spec.js
git commit -m "feat: re-sync entries edited after export via updated_at map"
```

---

### Task 5: Final verification

- [ ] **Step 1: Run everything**

Run: `npx playwright test`
Expected: 59 passed. (`tests/vault.spec.js` "buildMarkdown: includes title, date, and reflection text" is a known pre-existing flake that passes on retry — not a regression.)

- [ ] **Step 2: Fix any failure before proceeding** (use superpowers:systematic-debugging), then re-run until green.

- [ ] **Step 3: Commit any fixes**

```bash
git status   # commit only if fixes were needed
```
