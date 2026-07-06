# ReflectTube Wiki Export — Design

**Date:** 2026-07-05
**Status:** Approved

## Goal

Turn ReflectTube into the *raw-sources layer* of a Karpathy-style LLM wiki
(<https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f>).

The extension captures one rich Markdown source file per watched video — the
user's reflection plus the video's transcript and metadata — and writes it into
the user's Obsidian vault under `sources/`. It also scaffolds a `CLAUDE.md`
schema that teaches Claude Code how to ingest those sources into an
LLM-maintained `wiki/` of interlinked pages. The extension never calls an LLM
itself; ingestion happens when the user runs Claude Code inside the vault.

## Decisions made

| Decision | Choice |
| --- | --- |
| Where the wiki-building LLM lives | Extension exports sources; Claude Code ingests. No API key in the extension. |
| What "video content" means | YouTube: full caption transcript (when available) + title, channel, URL, description. Instagram: caption text + metadata only. |
| When sources are written to the vault | Auto-sync when the popup opens with a connected vault, plus a manual "Sync to wiki" button. |

## Architecture

```
content.js  ──capture──▶  chrome.storage.local  ──popup sync──▶  Obsidian vault
(reflection +             (entries + popup-owned                 ├── CLAUDE.md      (schema, written once)
 transcript +              exported-ids key)                     ├── sources/       (extension-owned, immutable to LLM)
 metadata)                                                       │   └── YYYY-MM-DD-<slug>.md
                                                                 └── wiki/          (LLM-owned)
                                                                     ├── index.md   (stub scaffolded)
                                                                     └── log.md     (stub scaffolded)
```

Three layers, per Karpathy's pattern:

1. **Raw sources** (`sources/`) — written by the extension, read-only to the LLM.
2. **The wiki** (`wiki/`) — written and maintained entirely by Claude Code.
3. **The schema** (`CLAUDE.md`) — conventions and workflows; scaffolded once by
   the extension, then co-evolved by the user and Claude Code.

## 1. Capture (content script)

When the reflection modal fires (video `ended`), the content script captures
video content *in parallel* with the user writing their reflection:

**YouTube transcript capture**

- Read the caption track list from the page's player response
  (`ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer.captionTracks`).
  Because content scripts run in an isolated world, the player response is
  obtained by parsing it out of the watch page's inline `<script>` tags (or
  re-fetching `location.href` and parsing, as fallback).
- Pick the best track: manual captions in the page language, else auto-generated
  (`kind: "asr"`), else the first track.
- Fetch the track's `baseUrl` with `&fmt=json3`, flatten `events[].segs[].utf8`
  into plain text (no timestamps in v1).
- Same-origin fetch on youtube.com — no new host permissions needed.
- Channel name and video description are scraped from the page DOM/metadata.

**Instagram**

- Caption text from `meta[property="og:description"]`; no transcript exists.

**Failure policy:** transcript/metadata capture must never block or delay
saving the reflection. Any scrape error → save the entry without that field.

**Entry schema** (existing fields unchanged; new fields additive, so old
entries keep working):

```js
{
  id, video_url, video_title, watched_at, reflection_text, skipped, // existing
  site: 'youtube' | 'instagram',
  channel: string | null,
  description: string | null,   // video description / IG caption
  transcript: string | null,    // plain text, null when unavailable
}
```

**Storage:** add `unlimitedStorage` to manifest permissions (transcripts are
~10–50 KB each; the 10 MB default quota would cap the library at a few hundred
videos).

**Manifest fix (pre-existing bug):** `manifest.json` never got Instagram
entries when Instagram support was added to `content.js`, so Instagram support
currently doesn't run in production. Add `https://www.instagram.com/*` to
`host_permissions` and to `content_scripts.matches`.

## 2. Export (popup — new `wiki.js` module)

**Source file format** — one file per entry at
`sources/YYYY-MM-DD-<title-slug>.md` (date taken from the entry's
`watched_at`):

```markdown
---
type: reflecttube-source
title: "<video title>"
url: <video url>
site: youtube
channel: "<channel>"
watched: <ISO timestamp>
---

# <video title>

## My Reflection

<reflection text, or "_Skipped — no reflection written._">

## Video Description

<description, section omitted if absent>

## Transcript

<plain-text transcript, section omitted if absent>
```

- Slug: lowercase, alphanumeric + hyphens, truncated to ~60 chars; collision
  suffix `-2`, `-3`, … if a different entry already produced that filename.
- Skipped entries export too — the transcript still has wiki value.

**Sync algorithm** (runs on popup open when a vault is connected, and on the
"Sync to wiki" button):

1. `queryPermission` on the stored handle. If not granted, skip auto-sync and
   show a toast telling the user to click the sync button (which can call
   `requestPermission` under a user gesture).
2. Scaffold if needed (first sync): create `sources/` and `wiki/` directories;
   write `CLAUDE.md`, `wiki/index.md`, `wiki/log.md` **only if the file does
   not already exist** — never overwrite user- or LLM-owned files.
3. For each entry whose id is not in the `reflecttube_exported_ids` storage
   key, in `watched_at` order: build the Markdown, write the file, then append
   the entry's id to `reflecttube_exported_ids`.
4. Toast a summary: "Synced N sources to wiki".

- Exported-state lives in its own key (`reflecttube_exported_ids`, an array of
  entry ids) with the popup as sole writer, so the popup never rewrites the
  reflections array and cannot race the content script's appends.
- Writes are idempotent by filename; a failure mid-sync leaves the remaining
  entries' ids out of the exported set, retried on the next sync.
- Each id is persisted immediately after its successful write (not batched at
  the end), so a crash can at worst re-write one file.
- The existing "ReflectTube Notes.md" aggregate export and its button remain
  unchanged — different purpose (human-readable digest vs. LLM source corpus).

**Popup UI additions:** a "Sync to wiki" button and a small "N pending" badge
in the vault section. Visible only when a vault is connected.

## 3. The schema (`CLAUDE.md` template)

Shipped as a template string in the extension, written once at scaffold time.
Contents (adapted from Karpathy's gist to this domain):

- Layer rules: `sources/` is immutable ground truth; `wiki/` is LLM-owned;
  the user reads the wiki but doesn't hand-edit it.
- **Ingest workflow:** find source files not yet recorded in `wiki/log.md` →
  for each: read it, write/update a per-video summary page in `wiki/`, create
  or update concept & entity pages (channels, people, topics) with
  `[[wikilinks]]`, note contradictions with existing claims, update
  `wiki/index.md`, append a log entry
  (`## [YYYY-MM-DD] ingest | <title>`).
- **Query:** answer from wiki pages first, drill into sources for detail;
  file valuable answers back into the wiki.
- **Lint:** periodic health check — orphan pages, stale claims, missing
  cross-references, concepts lacking pages.
- Page conventions: YAML frontmatter (tags, dates, source links), naming.
- A closing note that the user and Claude Code should co-evolve this file.

`wiki/index.md` and `wiki/log.md` stubs contain just a title line and a
one-line description of their purpose.

## 4. Error handling summary

| Failure | Behavior |
| --- | --- |
| No transcript available / scrape breaks | Entry saved without `transcript`; export proceeds with sections omitted. |
| Vault permission revoked | Auto-sync skipped + toast; manual button re-requests permission. |
| Write fails mid-sync | Unwritten entries stay out of the exported-ids set; next sync retries. Toast with error. |
| Filename collision | Numeric suffix. |
| Scaffold files already exist | Never overwritten. |

## 5. Testing (Playwright, existing harness)

- Extend `tests/mock-youtube.html` with an inline fake `ytInitialPlayerResponse`
  containing a caption track pointing at a mock timedtext endpoint; assert the
  saved entry contains the flattened transcript, channel, and description.
- Transcript-absent path: mock page without captions → entry saved with
  `transcript: null`.
- Export tests via the existing `window.__testVaultDB` seam with an in-memory
  directory-handle fake: file naming, frontmatter/content correctness, skipped
  entries, idempotent re-sync (no rewrites), scaffold-once behavior
  (`CLAUDE.md` not clobbered), permission-denied path.
- Instagram capture test against `tests/mock-instagram.html` (og:description).

## Out of scope (v1)

- Calling any LLM from the extension.
- Audio transcription for Instagram Reels.
- Timestamps in transcripts; per-segment citations.
- Watching the vault for wiki changes / displaying wiki pages in the popup.
- Backfilling transcripts for entries saved before this feature. (Those
  entries *do* export on first sync — their ids aren't in the exported set —
  but only with reflection + metadata, since no transcript was captured.)
