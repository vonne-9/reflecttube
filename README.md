# ReflectTube

A Chrome extension that turns passive watching into active thinking. When a YouTube video or Instagram Reel ends, ReflectTube asks you one short question about it ("What surprised you most?", "Do you agree, and why?") and saves your answer. It can then export everything to your Obsidian vault, along with the video's transcript, so your notes become the raw material for a personal LLM-maintained wiki.

## Features

- **End-of-video reflection prompt**: on YouTube and Instagram Reels, a modal appears when the video ends with a random reflection question. You can write an answer or skip.
- **Live reflection panel (YouTube)**: open a side panel with the floating tab or `Alt+R` and write while the video plays. If you have already written a reflection, the end-of-video prompt is skipped.
- **One entry per viewing**: edits made during one viewing update a single entry. Watching the video again creates a new entry, so earlier reflections are kept.
- **Popup library**: browse your saved reflections from the toolbar popup, or clear them all.
- **Obsidian export**: connect a vault folder once (File System Access API) and save reflections as Markdown. If no vault is connected, you can download a Markdown file instead.
- **Wiki sync**: writes one Markdown source per viewing into `sources/` in your vault. Each source contains your reflection, title, channel, URL, description, and the full YouTube caption transcript when one is available. Entries you edit after a sync are synced again.

## How the wiki works

ReflectTube follows [Andrej Karpathy's LLM-wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) with three layers:

```
your-vault/
├── CLAUDE.md     schema that tells Claude Code how to maintain the wiki (written once)
├── sources/      written by the extension, read-only to the LLM
│   └── YYYY-MM-DD-<slug>.md
└── wiki/         owned by the LLM: interlinked topic pages, index.md, log.md
```

The extension never calls an LLM and needs no API key. To build the wiki, run Claude Code inside the vault and ask it to ingest new sources. It reads each source and creates or updates the topic pages in `wiki/`.

## Install (unpacked)

1. Clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the repo folder.
4. Watch a YouTube video to the end, or press `Alt+R` on a watch page.

To export, open the popup, click **Connect Vault**, and choose your Obsidian vault folder.

## Architecture

| File | Role |
| --- | --- |
| `content.js` | Orchestrator on YouTube and Instagram: tracks the `<video>`, SPA navigation and the end-of-video trigger, and owns the current viewing's entry id |
| `modal.js` | End-of-video reflection prompt |
| `panel.js` | Live side panel and toggle tab (YouTube only) |
| `capture.js` | Collects transcript, channel and description for the wiki source |
| `storage.js` | `chrome.storage.local` wrapper: id-based upserts with serialized writes, so the panel's autosave and the modal can't overwrite each other |
| `popup.js` | Reflection library, vault connection, export and wiki sync |
| `wiki.js` | Renders source Markdown and scaffolds `CLAUDE.md`, `wiki/index.md` and `wiki/log.md` |

Built with Manifest V3, plain JavaScript, no build step. Permissions: `storage` and access to `youtube.com` and `instagram.com` only. Reflections stay on your machine.

## Tests

End-to-end tests use Playwright with the extension loaded against mock YouTube and Instagram pages (`tests/mock-*.html`).

```bash
npm install
npx playwright install chromium
npm test            # all suites
npm run test:headed # watch them run
```

Suites: `content`, `panel`, `popup`, `vault`, `wiki` (60+ tests).

## Design docs

Specs and implementation plans are in [`docs/superpowers/`](docs/superpowers/): wiki export (Jul 2026) and the live reflection panel (Jul 2026).
