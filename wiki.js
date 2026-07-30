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
   e. Append to wiki/log.md: ## [YYYY-MM-DD] ingest | <source-filename> | <video title>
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

_Append-only record of wiki operations. One entry per operation, formatted:
"## [YYYY-MM-DD] ingest | <source-filename> | <video title>"_
`;

  // ── Pure builders ───────────────────────────────────────────────────────────

  function slugify(str) {
    return String(str)
      .normalize('NFKD')
      .toLowerCase()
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
    const esc = (s) => String(s)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\p{Cc}/gu, '');
    const title     = entry.video_title || 'Unknown Video';
    const safeTitle = String(title).replace(/[\r\n]+/g, ' ');

    const lines = [
      '---',
      'type: reflecttube-source',
      `id: "${esc(entry.id)}"`,
      `title: "${esc(title)}"`,
      `url: "${esc(entry.video_url)}"`,
      `site: ${entry.site || 'unknown'}`,
    ];
    if (entry.channel) lines.push(`channel: "${esc(entry.channel)}"`);
    lines.push(`watched: "${esc(entry.watched_at || '')}"`, '---', '', `# ${safeTitle}`, '', '## My Reflection', '');
    lines.push(
      entry.skipped
        ? '_Skipped — no reflection written._'
        : (entry.reflection_text || '_No reflection text._')
    );
    if (entry.description) lines.push('', '## Video Description', '', entry.description);
    if (entry.transcript)  lines.push('', '## Transcript', '', entry.transcript);
    return lines.join('\n') + '\n';
  }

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
   *
   * A crash between file creation and close can leave a zero-byte file
   * squatting the natural name; the id-probe then suffixes past it rather
   * than clobbering it — that is the intended recovery.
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
      if (text.includes(`id: "${entry.id}"`)) return name; // same entry — retry
    }
    return `${base}-${String(entry.id).slice(0, 8)}.md`;
  }

  /**
   * Write every pending entry into <vault>/sources/, oldest first.
   * Calls markExported(entry.id, entry.updated_at) after each successful write,
   * so a failure mid-sync leaves the remainder pending for the next run.
   * Contract: the caller passes only pending (not-yet-exported) entries —
   * exported-state bookkeeping lives entirely with the caller.
   * Returns the number of files written. On a mid-loop failure the thrown
   * error carries `err.written` — the number of entries already durably
   * synced this run.
   */
  async function syncSources(dirHandle, pendingEntries, markExported) {
    await ensureScaffold(dirHandle);
    const sourcesDir = await dirHandle.getDirectoryHandle('sources', { create: true });
    const sorted = [...pendingEntries].sort((a, b) =>
      String(a.watched_at || '') < String(b.watched_at || '') ? -1 : 1
    );

    let count = 0;
    for (const entry of sorted) {
      try {
        const name = await _resolveFilename(sourcesDir, entry);
        await _writeFile(sourcesDir, name, buildSourceMarkdown(entry));
        await markExported(entry.id, entry.updated_at);
      } catch (err) {
        err.written = count; // entries already durably synced this run
        throw err;
      }
      count++;
    }
    return count;
  }

  return { slugify, sourceFilename, buildSourceMarkdown,
           ensureScaffold, syncSources,
           CLAUDE_MD_TEMPLATE, INDEX_MD_TEMPLATE, LOG_MD_TEMPLATE };
})();
