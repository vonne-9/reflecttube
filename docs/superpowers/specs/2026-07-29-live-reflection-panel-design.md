# ReflectTube Live Reflection Panel — Design

**Date:** 2026-07-29
**Status:** Approved

## Goal

Let the viewer write a video's reflection *while it plays*, instead of only at
video end. An opt-in side panel on YouTube watch pages edits the **same single
`reflection_text`** the end-of-video modal already uses — it is not a separate
notes stream and has no timestamps. If a reflection already exists for the
video (written live in the panel), the end-of-video modal is skipped.

## Decisions made

| Decision | Choice |
| --- | --- |
| Relationship to the end-of-video modal | Panel is opt-in; modal remains the default for videos with no live reflection. |
| Panel presentation | Injected in-page sidebar (content-script DOM), matching the existing `modal.js` approach. |
| Data model | The panel and modal edit one shared `reflection_text` on a single per-video entry. No notes array, no timestamps. |
| Scope | YouTube only. Instagram keeps modal-only behavior, unchanged. |
| Toggle | Floating tab pinned to the right edge of the watch page + `Alt+R` shortcut. Starts closed; remembers open/closed. |
| Modal at video end | Skipped when the video's entry already has a non-empty reflection; shown as today otherwise. |
| Re-watching a video | Updates the video's single record (keyed by video), never duplicates. |
| Post-sync edits | An entry edited after being synced re-syncs to the vault (via `updated_at`). |

## Architecture

```
                    ┌───────────── content.js (orchestrator, YouTube+IG) ───────────┐
                    │  • owns <video>, navigation, end-of-video trigger              │
   panel.js ◀───────┤  • activates ReflectPanel only on YouTube                       │
 (ReflectPanel:     │  • at video end: skip modal if entry has a reflection           │
  sidebar UI +      │  • modal submit/skip → ReflectStorage.setReflection(videoKey)   │
  toggle tab)       └───────────────────────────────────────────────────────────────┘
        │                                   │
        │ setReflection / getByVideoKey     │ setReflection / getByVideoKey
        ▼                                   ▼
              storage.js (ReflectStorage — video-keyed upsert + write queue)
                                   │
                                   ▼
                       chrome.storage.local  ──popup sync──▶ vault sources/*.md
```

Three units, each with one responsibility:

- **`panel.js` (`ReflectPanel`)** — sidebar UI only. Renders the toggle tab and
  a textarea; prefills from the current video's reflection; autosaves edits
  through an injected callback; shows a small "saved" indicator. Knows nothing
  about the `<video>` element or storage internals.
- **`content.js`** — activates/toggles the panel (YouTube only), reloads its
  text on SPA navigation, and decides whether the end-of-video modal fires.
- **`storage.js`** — persistence: video-keyed upsert and a serialization queue.

## 1. Data model

One entry per video, keyed by a stable `video_key`. Existing fields unchanged;
new fields additive:

```js
{
  id, video_url, video_title, watched_at, reflection_text, skipped,
  site, channel, description, transcript,          // existing
  video_key: "youtube:<videoId>",                  // NEW — stable dedupe key
  updated_at: "<ISO timestamp>",                   // NEW — set on every mutation
}
```

- `video_key` = `"youtube:" + videoId` (the `v` query param). Both the panel
  and the modal upsert the entry with this key, so live notes and the
  end-of-video reflection converge on one record, and re-watching updates it
  rather than duplicating.
- `updated_at` is set whenever the entry is created or its reflection changes.
- No `notes` array and no timestamps — the reflection is a single text field.

## 2. Storage (`storage.js`)

`ReflectStorage` gains video-keyed operations and a write queue. All mutations
go through a single in-module promise chain (`_queue`) so the panel's debounced
autosaves and the modal submit cannot interleave get→set and lose data.

- `getByVideoKey(videoKey)` → the entry or `null`.
- `setReflection(videoKey, meta, { text, skipped })` — upsert: find the entry
  by `video_key`; if absent, create one from `meta` (`video_url`,
  `video_title`, `site`, and capture fields when provided); set
  `reflection_text` / `skipped`; refresh `updated_at`; persist. Returns the
  entry. `watched_at` is set once at creation and preserved on later updates.
- Existing `save`, `getAll`, `clear` remain. `save` is reimplemented on top of
  the write queue (behavior unchanged) so all writers share one serialization
  point. `content.js` remains the sole writer of the reflections key.

Capture fields (`channel`, `description`, `transcript`) are merged in by the
modal path exactly as today; a panel-only entry (no modal) simply has them
null, which the wiki export already tolerates.

## 3. Panel (`panel.js` + `panel.css`)

`ReflectPanel` exposes `init({ getReflection, onSave, isYouTube })`,
`open()`, `close()`, `toggle()`, and `load(videoKey)`; `content.js` wires the
callbacks.

- **Toggle tab:** a small fixed tab on the right edge of the watch page. Click
  toggles the panel. `Alt+R` (content-script `keydown`, ignored while typing in
  other inputs) also toggles.
- **Open/closed state:** persisted under its own key
  `reflecttube_panel_open` (content script sole writer); restored on load.
- **Textarea:** prefilled via `getReflection(videoKey)` with the current
  video's `reflection_text` (empty when none). Typing debounces ~500ms then
  calls `onSave(text)`, which routes to `ReflectStorage.setReflection`. A
  subtle "Saved" indicator confirms writes.
- **Panel is created only on YouTube watch pages.** On Instagram, `content.js`
  never calls `ReflectPanel.init`, so nothing renders and behavior is unchanged.

## 4. Navigation & modal interaction (`content.js`)

- On SPA navigation to a new watch page, `content.js` calls
  `ReflectPanel.load(newVideoKey)` so the textarea reflects the new video; the
  open/closed state is preserved.
- **End-of-video trigger:** in the `ended` handler, before showing the modal,
  look up the current video's entry; if it has a non-empty `reflection_text`,
  do **not** show the modal and do **not** write a skip entry — the reflection
  is already captured. Otherwise, show the modal exactly as today.
- **Modal submit/skip:** replace the current "build new entry + `save`" with
  `ReflectStorage.setReflection(videoKey, meta, { text, skipped })`, so the
  modal converges on the same per-video record. Capture (`_capturePromise`)
  still resolves at submit time and its fields are passed in `meta`.

## 5. Popup re-sync (`popup.js`, `wiki.js`)

Because a reflection can be edited (in the panel) after it was synced, exported
state must track *when* each entry was last synced, not merely whether:

- Change `EXPORTED_KEY` from an array of ids to a map `{ id: updated_at }`.
- An entry is **pending** when its id is absent from the map, or its
  `updated_at` differs from the recorded value:
  `!(entry.id in exported) || exported[entry.id] !== entry.updated_at`. This
  covers never-synced entries (absent), edited-since-synced entries (value
  differs), and legacy entries with no `updated_at` (absent → pending on first
  sync, and they gain `updated_at` the next time they are written).
- `markExported(id, updatedAt)` records the synced `updated_at`; the popup is
  still the sole writer of `EXPORTED_KEY`, and `content.js` is still the sole
  writer of the reflections key — the single-writer split is preserved.
- `wiki.js` `syncSources` calls `markExported(entry.id, entry.updated_at)`;
  `buildSourceMarkdown` is **unchanged** (the reflection already renders).
  Re-syncing overwrites the same `sources/*.md` filename (already idempotent).

No data migration: the extension is unreleased. Any pre-existing entry lacks
`video_key`/`updated_at`; it still lists and exports (treated as pending on
first sync), and gains the fields the next time it is written.

## 6. Manifest

Add `panel.js` to the content-script `js` array (before `content.js`, which
uses it) and `panel.css` to `css`. The single content-script entry still
matches both sites; the panel simply isn't activated on Instagram.

## 7. Error handling

| Situation | Behavior |
| --- | --- |
| Rapid autosaves | Serialized through the storage write queue; last write wins, none lost. |
| Panel open with no `videoId` yet (page still loading) | Textarea disabled/empty until the video is identified; no entry created until the user types. |
| User types then navigates away before debounce fires | Autosave is flushed on navigation and on `visibilitychange`/`pagehide`. |
| Empty reflection in panel | No entry created for empty text; a video with only whitespace typed does not suppress the end-of-video modal. |
| Instagram | Panel never initializes; modal path unchanged. |

## 8. Testing (Playwright, existing headless harness)

- Panel opens/closes via the toggle tab and via `Alt+R`; starts closed;
  open/closed state persists across a reload.
- Typing in the panel creates/updates one entry under the correct `video_key`
  with the typed `reflection_text` and a fresh `updated_at`; a second edit
  updates the same entry (no duplicate).
- Navigating to a new mock video reloads the textarea with that video's
  reflection (empty when none).
- Video `ended` with a non-empty panel reflection does **not** show the modal
  and creates no skip entry; `ended` with no reflection **does** show the modal
  (existing behavior preserved).
- Modal submit upserts by `video_key` (re-watch + submit does not duplicate).
- `storage.js`: concurrent `setReflection` calls serialize without loss;
  `getByVideoKey` round-trips.
- Instagram mock: no panel/tab rendered; modal still fires on `ended`.
- `popup`/`wiki`: pending predicate uses the `updated_at` map — an entry synced
  then edited is pending again; `markExported` records `updated_at`.

## Out of scope (v1)

- Timestamps, timeline notes, click-to-seek.
- The panel on Instagram Reels.
- Rich text / markdown editing in the panel (plain textarea only).
- Configurable keyboard shortcut (fixed `Alt+R` for v1).
