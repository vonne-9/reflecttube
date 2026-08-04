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

  let _tab          = null;
  let _root         = null;
  let _textarea     = null;
  let _status       = null;
  let _onSave       = null;
  let _timer        = null;
  let _statusTimer  = null;
  let _open         = false;
  // Hidden until content.js confirms we're on a watch page, so the tab can
  // never flash on a YouTube page the panel doesn't belong on.
  let _visible      = false;
  let _userToggled  = false; // true once the user explicitly opened/closed

  /** Build the panel DOM and restore the open/closed preference. */
  function init({ onSave }) {
    if (_root) return;
    _onSave = onSave;
    _build();
    chrome.storage.local.get([OPEN_KEY], (result) => {
      // The preference load is async: if the user already clicked the tab in
      // the meantime, their choice wins — restoring here would snap the panel
      // shut under them.
      if (_userToggled) return;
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
    // onSave is invoked SYNCHRONOUSLY so it reads the caller's current state
    // before that state changes. content.js flushes right before it resets the
    // viewing on navigation; deferring this call to a microtask would let the
    // outgoing text be saved against the already-reset viewing.
    let pending;
    try {
      pending = _onSave(text);
    } catch (err) {
      console.error('[ReflectTube] Panel save failed:', err);
      _setStatus('Save failed');
      return Promise.resolve();
    }
    return Promise.resolve(pending)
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

  function open()   { _userToggled = true; _open = true;  _apply(); _persistOpen(); if (_textarea) _textarea.focus(); }
  function close()  { _userToggled = true; _open = false; _apply(); _persistOpen(); }
  function toggle() { if (_open) close(); else open(); }
  function isOpen() { return _open; }

  function _apply() {
    if (!_root) return;
    const shown = _visible && _open;
    _root.classList.toggle('rt-open', shown);
    if (_tab) {
      _tab.classList.toggle('rt-hidden', !_visible);
      // Keep the tab clickable beside the open panel rather than beneath it.
      _tab.classList.toggle('rt-shifted', shown);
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
