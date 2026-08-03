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
   * id found        → update that entry in place. Other entries are never
   *                   touched, so a new viewing of the same video creates a
   *                   new entry and earlier reflections are preserved.
   * id null/unknown → fall back to meta.viewing_token, then create.
   *
   * The token lookup is what makes "one entry per viewing" hold even when two
   * callers race: both may still be holding a null id (neither's write has
   * resolved yet), but the lookup happens inside this serialized queue, so the
   * second call finds the entry the first just created and updates it.
   *
   * meta fields are filled in when provided (capture data arrives with the
   * modal, after the panel may already have created the entry).
   */
  function saveReflection(id, meta, { text, skipped }) {
    return _enqueue(async () => {
      const entries = await _read();
      const now = new Date().toISOString();
      const m = meta || {};

      let idx = id ? entries.findIndex((e) => e.id === id) : -1;
      if (idx === -1 && m.viewing_token) {
        idx = entries.findIndex((e) => e.viewing_token === m.viewing_token);
      }

      let entry;
      if (idx === -1) {
        entry = {
          id:              _uuid(),
          viewing_token:   m.viewing_token || null,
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
    // crypto.randomUUID is available in secure contexts (HTTPS) since Chrome 92
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    // Fallback for edge cases
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  return { save, saveReflection, getAll, getById, clear };
})();
