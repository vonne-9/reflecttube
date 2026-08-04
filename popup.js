/**
 * popup.js
 * Drives the extension popup: lists saved reflections, handles export/clear,
 * and manages the Obsidian vault connection via the File System Access API.
 *
 * Vault flow:
 *   1. User clicks "Connect Vault" → showDirectoryPicker() lets them choose
 *      their Obsidian vault folder.
 *   2. The FileSystemDirectoryHandle is persisted in IndexedDB (chrome.storage
 *      cannot hold handles).
 *   3. On every "Save to Obsidian" click the handle is retrieved, permission
 *      re-verified, and ReflectTube Notes.md is written directly into the vault.
 *   4. If no vault is connected, the button falls back to a file download.
 */

const STORAGE_KEY = 'reflecttube_reflections';
const EXPORTED_KEY = 'reflecttube_exported_ids';
const NOTE_FILENAME = 'ReflectTube Notes.md';

// ── IndexedDB — persists the FileSystemDirectoryHandle across popup opens ────

// window.__testVaultDB can be set by Playwright tests to bypass IndexedDB
// (plain JS objects with methods can't be structure-cloned into IDB).
// Has no effect in production where the property is always undefined.
const VaultDB = window.__testVaultDB || (() => {
  const DB_NAME    = 'reflecttube-vault';
  const DB_VERSION = 1;
  const STORE      = 'handles';
  const KEY        = 'vault';

  function _open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => e.target.result.createObjectStore(STORE);
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function save(handle) {
    const db = await _open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror    = () => { db.close(); reject(tx.error); };
    });
  }

  async function load() {
    const db = await _open();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror   = () => { db.close(); reject(req.error); };
    });
  }

  async function remove() {
    const db = await _open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror    = () => { db.close(); reject(tx.error); };
    });
  }

  return { save, load, remove };
})(); // end VaultDB IIFE (or window.__testVaultDB override above)

// ── Vault permission helpers ─────────────────────────────────────────────────

/**
 * Returns true if we have (or can re-obtain) readwrite permission on the handle.
 * Chrome may silently revoke permission between browser sessions.
 */
async function verifyPermission(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  if ((await handle.requestPermission(opts)) === 'granted') return true;
  return false;
}

// ── Write to vault ───────────────────────────────────────────────────────────

async function writeToVault(dirHandle, content) {
  const fileHandle = await dirHandle.getFileHandle(NOTE_FILENAME, { create: true });
  const writable   = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

// ── Chrome storage helpers ───────────────────────────────────────────────────

function getAllReflections() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY], (result) => {
      resolve(result[STORAGE_KEY] || []);
    });
  });
}

function clearAllReflections() {
  return new Promise((resolve, reject) => {
    chrome.storage.local.remove([STORAGE_KEY], () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
}

/**
 * Map of entry id → the entry's updated_at at the time it was last synced.
 * Tracking *when* (not merely whether) lets an entry edited after syncing —
 * e.g. in the live panel — be picked up again.
 */
function getExportedMap() {
  return new Promise((resolve) => {
    chrome.storage.local.get([EXPORTED_KEY], (result) => {
      resolve(_asExportedMap(result[EXPORTED_KEY]));
    });
  });
}

/** Read the stored value, tolerating the older array-of-ids format. */
function _asExportedMap(raw) {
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
 * rewrites the reflections array, so it cannot race the content script's
 * appends to STORAGE_KEY.
 */
function markExported(id, updatedAt) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get([EXPORTED_KEY], (result) => {
      const map   = _asExportedMap(result[EXPORTED_KEY]);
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

// ── Markdown builder ─────────────────────────────────────────────────────────

function buildMarkdown(reflections) {
  const sorted = [...reflections].sort(
    (a, b) => new Date(a.watched_at) - new Date(b.watched_at)
  );
  const blocks = sorted.map((entry) => {
    const date    = new Date(entry.watched_at);
    const dateStr = isNaN(date) ? entry.watched_at : date.toLocaleString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
    const body = entry.skipped || !entry.reflection_text
      ? '_Skipped_'
      : entry.reflection_text;
    return `## [${entry.video_title}](${entry.video_url})\n\n**Date:** ${dateStr}\n\n**Reflection:**\n${body}\n\n---`;
  });
  return `# ReflectTube Notes\n\n_Last updated: ${new Date().toLocaleString()}_\n\n${blocks.join('\n\n')}`;
}

// ── Fallback: browser download ───────────────────────────────────────────────

function downloadMarkdown(content) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `reflecttube-notes-${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ── Toast notification ───────────────────────────────────────────────────────

let _toastTimer = null;
function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.background = isError ? '#dc2626' : '#1f2937';
  el.classList.add('visible');
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('visible'), 3000);
}

// ── Vault UI helpers ─────────────────────────────────────────────────────────

function setVaultUI(name) {
  const label   = document.getElementById('vault-label');
  const btn     = document.getElementById('btn-vault');
  const icon    = document.querySelector('.vault-icon');
  const expBtn  = document.getElementById('btn-export');

  if (name) {
    label.textContent = name;
    label.classList.add('connected');
    icon.textContent  = '🟢';
    btn.textContent   = 'Disconnect';
    btn.classList.add('disconnect');
    expBtn.textContent = '↑ Save to Obsidian';
  } else {
    label.textContent = 'No vault connected';
    label.classList.remove('connected');
    icon.textContent  = '📂';
    btn.textContent   = 'Connect Vault';
    btn.classList.remove('disconnect');
    expBtn.textContent = '↓ Download Markdown';
  }
}

// ── Wiki sync ────────────────────────────────────────────────────────────────

// Live vault handle — kept in sync at init/connect/disconnect so async code
// (updateWikiBar after an in-flight sync) always sees the current state.
let currentVaultHandle = null;
// Guards against overlapping syncs (auto-sync racing a button click).
let _syncing = false;

/** Count of entries not yet written to the wiki. */
async function getPendingCount() {
  const [reflections, exported] = await Promise.all([
    getAllReflections(),
    getExportedMap(),
  ]);
  return reflections.filter((e) => isPending(e, exported)).length;
}

function updateWikiBar(pendingCount) {
  const bar = document.getElementById('wiki-bar');
  if (!currentVaultHandle) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  document.getElementById('wiki-pending').textContent = pendingCount
    ? `${pendingCount} pending source${pendingCount !== 1 ? 's' : ''}`
    : 'Wiki up to date';
}

async function refreshWikiBar() {
  updateWikiBar(await getPendingCount());
}

/**
 * Sync pending entries into the vault's sources/ folder.
 * interactive=false (popup open): silent on no-permission / nothing pending.
 * interactive=true (button click): may prompt for permission, always toasts.
 *
 * The _syncing guard and button-disable are set BEFORE the first await, so an
 * overlapping call (e.g. a button click while auto-sync — or its permission
 * prompt — is in flight) is impossible, not merely benign.
 */
async function syncWiki(vaultHandle, { interactive }) {
  if (!vaultHandle || _syncing) return;
  _syncing = true;
  const syncBtn = document.getElementById('btn-wiki-sync');
  syncBtn.disabled = true;
  try {
    const [reflections, exported] = await Promise.all([
      getAllReflections(),
      getExportedMap(),
    ]);
    const pending = reflections.filter((e) => isPending(e, exported));
    updateWikiBar(pending.length);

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
      const written = typeof err.written === 'number' ? err.written : 0;
      showToast(
        written > 0
          ? `Synced ${written} of ${pending.length} — will retry the rest`
          : 'Wiki sync failed — will retry next time',
        true
      );
    }
  } finally {
    _syncing = false;
    syncBtn.disabled = false;
  }
  await refreshWikiBar();
}

// ── Rendering ────────────────────────────────────────────────────────────────

function formatDate(isoString) {
  const d = new Date(isoString);
  if (isNaN(d)) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    + ' · '
    + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderList(reflections) {
  const list    = document.getElementById('list');
  const countEl = document.getElementById('entry-count');
  const sorted  = [...reflections].sort((a, b) => new Date(b.watched_at) - new Date(a.watched_at));

  countEl.textContent = sorted.length
    ? `${sorted.length} reflection${sorted.length !== 1 ? 's' : ''}`
    : '';

  if (sorted.length === 0) {
    list.innerHTML = `
      <div class="empty">
        <div class="empty-icon">📝</div>
        <div class="empty-title">No reflections yet</div>
        <div class="empty-subtitle">
          Watch a YouTube video and ReflectTube<br/>will prompt you to write your thoughts.
        </div>
      </div>`;
    return;
  }

  list.innerHTML = sorted.map((entry) => {
    const isSkipped = entry.skipped || !entry.reflection_text;
    return `
      <div class="entry">
        <div class="entry-meta">
          <div class="entry-status ${isSkipped ? 'skipped' : 'reflected'}"></div>
          <a class="entry-title"
             href="${escapeHtml(entry.video_url)}"
             target="_blank" rel="noopener noreferrer"
             title="${escapeHtml(entry.video_title)}"
          >${escapeHtml(entry.video_title)}</a>
          <span class="entry-date">${formatDate(entry.watched_at)}</span>
        </div>
        ${isSkipped
          ? `<div class="entry-text skipped-label">(skipped)</div>`
          : `<div class="entry-text">${escapeHtml(entry.reflection_text)}</div>`
        }
      </div>`;
  }).join('');
}

// ── Bootstrap ────────────────────────────────────────────────────────────────

async function init() {
  let reflections    = await getAllReflections();
  currentVaultHandle = await VaultDB.load();

  renderList(reflections);
  setVaultUI(currentVaultHandle ? currentVaultHandle.name : null);
  await refreshWikiBar();
  if (currentVaultHandle) syncWiki(currentVaultHandle, { interactive: false });

  // ── Vault connect / disconnect ──
  document.getElementById('btn-vault').addEventListener('click', async () => {
    if (currentVaultHandle) {
      // Disconnect
      await VaultDB.remove();
      currentVaultHandle = null;
      setVaultUI(null);
      updateWikiBar(0);
      showToast('Vault disconnected');
      return;
    }

    if (!('showDirectoryPicker' in window)) {
      showToast('File System API not supported in this browser', true);
      return;
    }

    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      await VaultDB.save(handle);
      currentVaultHandle = handle;
      setVaultUI(handle.name);
      showToast(`Connected to "${handle.name}"`);
      await refreshWikiBar();
      syncWiki(currentVaultHandle, { interactive: false });
    } catch (err) {
      // User cancelled the picker — not an error worth surfacing
      if (err.name !== 'AbortError') {
        showToast('Could not connect vault', true);
        console.error('[ReflectTube] Vault connect error:', err);
      }
    }
  });

  // ── Export / Save ──
  document.getElementById('btn-export').addEventListener('click', async () => {
    reflections = await getAllReflections();
    if (reflections.length === 0) {
      showToast('No reflections to export yet');
      return;
    }

    const md = buildMarkdown(reflections);

    if (currentVaultHandle) {
      try {
        const ok = await verifyPermission(currentVaultHandle);
        if (!ok) {
          showToast('Permission denied — try reconnecting the vault', true);
          return;
        }
        await writeToVault(currentVaultHandle, md);
        showToast(`Saved to "${currentVaultHandle.name}/${NOTE_FILENAME}"`);
      } catch (err) {
        console.error('[ReflectTube] Vault write error:', err);
        showToast('Write failed — falling back to download', true);
        downloadMarkdown(md);
      }
    } else {
      downloadMarkdown(md);
      showToast('Downloaded as Markdown file');
    }
  });

  // ── Clear ──
  document.getElementById('btn-clear').addEventListener('click', () => {
    document.getElementById('confirm-banner').style.display = 'flex';
  });

  document.getElementById('confirm-yes').addEventListener('click', async () => {
    document.getElementById('confirm-banner').style.display = 'none';
    await clearAllReflections();
    // Exported-state is meaningless without the entries it refers to.
    await new Promise((resolve) => chrome.storage.local.remove([EXPORTED_KEY], resolve));
    reflections = [];
    renderList(reflections);
    showToast('All reflections cleared');
  });

  document.getElementById('confirm-no').addEventListener('click', () => {
    document.getElementById('confirm-banner').style.display = 'none';
  });

  document.getElementById('btn-wiki-sync').addEventListener('click', () => {
    syncWiki(currentVaultHandle, { interactive: true });
  });

  // Re-render when storage changes while popup is open
  chrome.storage.onChanged.addListener((changes) => {
    if (changes[STORAGE_KEY]) {
      reflections = changes[STORAGE_KEY].newValue || [];
      renderList(reflections);
    }
    if (changes[STORAGE_KEY] || changes[EXPORTED_KEY]) {
      refreshWikiBar();
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
