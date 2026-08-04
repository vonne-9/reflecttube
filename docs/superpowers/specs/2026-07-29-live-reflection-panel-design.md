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
| Modal at video end | Skipped when the current viewing already has a non-empty reflection; shown as today otherwise. |
| Entry identity | Per **viewing session**: all edits during one viewing (panel autosave + modal) update one entry; a later re-watch creates a new entry, leaving earlier ones intact. |
| Post-sync edits | An entry edited after being synced re-syncs to the vault (via `updated_at`). |

## Architecture

```
                    ┌───────────── content.js (orchestrator, YouTube+IG) ───────────┐
                    │  • owns <video>, navigation, end-of-video trigger              │
                    │  • holds _currentEntryId (the current viewing's entry)          │
   panel.js ◀───────┤  • activates ReflectPanel only on YouTube                       │
 (ReflectPanel:     │  • at video end: skip modal if current viewing has a reflection │
  sidebar UI +      │  • panel autosave + modal submit/skip → saveReflection(id, …)   │
  toggle tab)       └───────────────────────────────────────────────────────────────┘
        │                                   │
        │ onSave(text)                      │ saveReflection(_currentEntryId, meta, …)
        ▼                                   ▼
              storage.js (ReflectStorage — id-based upsert + write queue)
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

One entry per **viewing session** (not per video). Existing fields unchanged;
one new field:

```js
{
  id, video_url, video_title, watched_at, reflection_text, skipped,
  site, channel, description, transcript,          // existing
  updated_at: "<ISO timestamp>",                   // NEW — set on every mutation
}
```

- **Identity is the entry's existing `id`.** `content.js` remembers the current
  viewing's entry id in memory (`_currentEntryId`); the first save of a viewing
  creates a new entry (fresh `id`), and every later save *of that viewing* —
  panel autosave or the end-of-video modal — updates that same entry.
- A **new viewing** (navigating to a watch page, including re-navigating to a
  video you reflected on before) resets `_currentEntryId` to `null`, so the
  next save creates a new entry. **Previous entries are never removed or
  overwritten** — you accumulate a history of reflections per video.
- `updated_at` is set whenever the entry is created or its reflection changes.
- No `video_key`, no `notes` array, no timestamps — the reflection is a single
  text field, and identity is per-session rather than per-video.

## 2. Storage (`storage.js`)

`ReflectStorage` gains an id-based upsert and a write queue. All mutations go
through a single in-module promise chain (`_queue`) so the panel's debounced
autosaves and the modal submit cannot interleave get→set and lose data.

- `getById(id)` → the entry or `null`.
- `saveReflection(id, meta, { text, skipped })` → the saved entry (including its
  `id`). If `id` is null or not found, **create** a new entry: fresh `id`,
  `watched_at` = now, fields from `meta` (`video_url`, `video_title`, `site`,
  and capture fields when provided). If `id` matches an existing entry,
  **update** it in place. Either way set `reflection_text` / `skipped` and
  refresh `updated_at`. Because the caller passes `null` for a new viewing and
  the returned `id` for subsequent saves of the same viewing, updates never
  touch other entries and re-watches never overwrite prior ones.
- Existing `save`, `getAll`, `clear` remain. `save` is reimplemented on top of
  the write queue (behavior unchanged) so all writers share one serialization
  point. `content.js` remains the sole writer of the reflections key.

Capture fields (`channel`, `description`, `transcript`) are merged in by the
modal path exactly as today; a panel-only entry (no modal) simply has them
null, which the wiki export already tolerates.

## 3. Panel (`panel.js` + `panel.css`)

`ReflectPanel` exposes `init({ onSave })`, `open()`, `close()`, `toggle()`,
and `setText(text)`; `content.js` wires the callback and drives `setText`.

- **Toggle tab:** a small fixed tab on the right edge of the watch page. Click
  toggles the panel. `Alt+R` (content-script `keydown`, ignored while typing in
  other inputs) also toggles.
- **Open/closed state:** persisted under its own key
  `reflecttube_panel_open` (content script sole writer); restored on load.
- **Textarea:** shows the **current viewing's** in-progress reflection. On a
  fresh viewing it is empty; `content.js` calls `setText('')` on navigation.
  If the user reopens the panel within the same viewing, `content.js` calls
  `setText` with the current entry's text so nothing typed is lost. Typing
  debounces ~500ms then calls `onSave(text)`. A subtle "Saved" indicator
  confirms writes.
- **Panel is created only on YouTube watch pages.** On Instagram, `content.js`
  never calls `ReflectPanel.init`, so nothing renders and behavior is unchanged.

## 4. Navigation & modal interaction (`content.js`)

- `content.js` holds `_currentEntryId` (the current viewing's entry id, or
  `null`). `onSave(text)` calls
  `ReflectStorage.saveReflection(_currentEntryId, meta, { text, skipped: false })`
  and stores the returned `entry.id` back into `_currentEntryId`, so the first
  keystroke of a viewing creates the entry and later keystrokes update it.
- On SPA navigation to a new watch page, `content.js` resets
  `_currentEntryId = null` and calls `ReflectPanel.setText('')`, so the next
  viewing starts a fresh entry with a blank textarea; the open/closed state is
  preserved. (An empty/whitespace `onSave` creates no entry — see error table.)
- **End-of-video trigger:** in the `ended` handler, before showing the modal,
  check the current viewing: if `_currentEntryId` refers to an entry with a
  non-empty `reflection_text`, do **not** show the modal and do **not** write a
  skip entry — the reflection is already captured. Otherwise, show the modal
  exactly as today.
- **Modal submit/skip:** replace the current "build new entry + `save`" with
  `ReflectStorage.saveReflection(_currentEntryId, meta, { text, skipped })`, so
  the modal updates the current viewing's entry (creating it if the user never
  typed in the panel). Capture (`_capturePromise`) still resolves at submit
  time and its fields are passed in `meta`.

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
`updated_at`; it still lists and exports (treated as pending on first sync),
and gains the field the next time it is written.

## 6. Manifest

Add `panel.js` to the content-script `js` array (before `content.js`, which
uses it) and `panel.css` to `css`. The single content-script entry still
matches both sites; the panel simply isn't activated on Instagram.

## 7. Error handling

| Situation | Behavior |
| --- | --- |
| Rapid autosaves | Serialized through the storage write queue; last write wins, none lost. |
| Panel open with no `videoId` yet (page still loading) | Textarea disabled/empty until the video is identified; no entry created until the user types. |
| User types then navigates away before debounce fires | Autosave is flushed on navigation and on `visibilitychange`/`pagehide` (into the current viewing's entry, before `_currentEntryId` resets). |
| Empty reflection in panel | Whitespace-only `onSave` creates no entry and leaves `_currentEntryId` null, so the end-of-video modal is **not** suppressed. |
| Re-navigating to a video already reflected on | `_currentEntryId` resets to null → a new entry is created; the earlier entry is untouched. |
| Instagram | Panel never initializes; modal path unchanged. |

## 8. Testing (Playwright, existing headless harness)

- Panel opens/closes via the toggle tab and via `Alt+R`; starts closed;
  open/closed state persists across a reload.
- Typing in the panel creates exactly one entry with the typed
  `reflection_text` and a fresh `updated_at`; a second edit within the same
  viewing updates that same entry (no duplicate).
- Navigating to a new mock video blanks the textarea and resets the viewing;
  the next edit creates a **separate** entry — the earlier entry still exists
  with its original text (re-watch preserves history).
- Video `ended` with a non-empty panel reflection does **not** show the modal
  and creates no skip entry; `ended` with no reflection **does** show the modal
  (existing behavior preserved).
- Modal submit updates the current viewing's entry (the one the panel created);
  it does not create a duplicate.
- `storage.js`: concurrent `saveReflection` calls serialize without loss;
  `saveReflection(null, …)` creates and returns a new id; `saveReflection(id, …)`
  updates in place; `getById` round-trips.
- Instagram mock: no panel/tab rendered; modal still fires on `ended`.
- `popup`/`wiki`: pending predicate uses the `updated_at` map — an entry synced
  then edited is pending again; `markExported` records `updated_at`.

## Out of scope (v1)

- Timestamps, timeline notes, click-to-seek.
- The panel on Instagram Reels.
- Rich text / markdown editing in the panel (plain textarea only).
- Configurable keyboard shortcut (fixed `Alt+R` for v1).
