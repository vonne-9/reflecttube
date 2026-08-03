/**
 * content.js
 * Main orchestration layer for ReflectTube.
 *
 * Responsibilities:
 *   - Detect YouTube watch pages and Instagram Reels
 *   - Attach to the <video> element
 *   - Trigger the reflection modal when the video ends
 *   - Handle SPA navigation (URL changes without full reloads)
 *   - Delegate modal rendering to ReflectModal
 *   - Delegate persistence to ReflectStorage
 *
 * Trigger condition (per video, fires once):
 *   - video "ended" event
 *
 * Dependencies (loaded before this file by manifest content_scripts order):
 *   storage.js  → ReflectStorage
 *   modal.js    → ReflectModal
 */

const ReflectContent = (() => {
  const VIDEO_POLL_MS = 600;  // interval to find <video> after navigation

  // Per-video state — reset on every navigation
  let _video          = null;
  let _triggered      = false; // true once modal has fired for _currentVideoId
  let _modalOpen      = false; // true while modal is visible (cleared by handlers)
  let _triggeredId    = null;  // videoId that opened the current modal
  let _pollTimer      = null;
  let _currentVideoId = null;
  let _capturePromise = null; // ReflectCapture result for the triggering video
  let _panelReady     = false; // ReflectPanel initialised (YouTube only)
  let _currentEntryId = null;  // entry for the current viewing session
  let _viewingSeq     = 0;     // increments per navigation; guards late saves
  let _viewingToken   = null;  // identifies the viewing to storage (see below)
  // The URL/title this viewing is about. Held separately from location.href
  // because a flush runs *after* the page has navigated away, and the entry
  // must stay filed under the video it was actually written about.
  let _viewingUrl     = null;
  let _viewingTitle   = null;

  // Distinguishes this page's viewings from those of any earlier page load,
  // since entries persist and _viewingSeq restarts at 0 on every load.
  const _pageNonce = Math.random().toString(36).slice(2, 10);

  // ── Site detection ──────────────────────────────────────────────────────────

  function _getSite() {
    const h = location.hostname;
    if (h === 'www.youtube.com'   || h === 'youtube.com')   return 'youtube';
    if (h === 'www.instagram.com' || h === 'instagram.com') return 'instagram';
    return null;
  }

  // ── Navigation detection ────────────────────────────────────────────────────

  function _getVideoId() {
    if (_getSite() === 'youtube') {
      return new URLSearchParams(location.search).get('v') || null;
    }
    if (_getSite() === 'instagram') {
      const m = location.pathname.match(/^\/(reels?|p)\/([^/]+)/);
      return m ? m[2] : null;
    }
    return null;
  }

  function _isWatchPage() {
    const site = _getSite();
    if (site === 'youtube')   return location.pathname === '/watch' && Boolean(_getVideoId());
    if (site === 'instagram') return /^\/(reels?|p)\/[^/]/.test(location.pathname);
    return false;
  }

  function _onNavigation() {
    const keepModal = _modalOpen;
    _teardown();

    // Flush the outgoing viewing's text BEFORE the viewing id resets.
    if (_panelReady) ReflectPanel.flush();
    _viewingSeq += 1;
    _viewingToken = `${_pageNonce}:${_viewingSeq}`;
    _currentEntryId = null;
    if (_panelReady) ReflectPanel.setText('');

    if (!_isWatchPage()) {
      ReflectModal.hide();
      _triggered = false; _modalOpen = false; _triggeredId = null;
      if (_panelReady) ReflectPanel.setVisible(false);
      return;
    }

    _currentVideoId = _getVideoId();
    // Pin this viewing's identity now, while the page really is on this video.
    _viewingUrl   = location.href;
    _viewingTitle = _resolveTitle();
    if (_panelReady) ReflectPanel.setVisible(true);

    if (!keepModal) {
      // Normal navigation with no open modal — reset everything
      _triggered = false; _modalOpen = false; _triggeredId = null;
      ReflectModal.hide();
    }
    // keepModal=true: Instagram auto-advanced while modal is open.
    // Keep modal visible; handlers will reset state when user dismisses.
    _pollForVideo();
  }

  function _teardown() {
    document.documentElement.removeAttribute('data-rt-ready');
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    if (_video) {
      _video.removeEventListener('ended', _onEnded);
      _video = null;
    }
  }

  // ── Video attachment ────────────────────────────────────────────────────────

  function _pollForVideo() {
    _pollTimer = setInterval(() => {
      let candidate;
      if (_getSite() === 'youtube') {
        candidate =
          document.querySelector('video.html5-main-video') ||
          document.querySelector('video');
      } else {
        // Prefer largest visible video; fall back to any video with a src
        // (getBoundingClientRect can return 0 inside CSS transforms/portals)
        candidate =
          Array.from(document.querySelectorAll('video')).find((v) => {
            const r = v.getBoundingClientRect();
            return r.width > 50 && r.height > 50;
          }) ||
          Array.from(document.querySelectorAll('video')).find((v) => v.src || v.currentSrc) ||
          document.querySelector('video');
      }

      if (candidate && candidate.readyState >= 1 && candidate.duration > 0) {
        clearInterval(_pollTimer);
        _pollTimer = null;
        _video = candidate;
        _disableLoop(_video);
        _video.addEventListener('ended', _onEnded);
        // DOM attribute used as a cross-world signal for Playwright tests.
        // (window.* is isolated per world; DOM attributes are shared.)
        document.documentElement.setAttribute('data-rt-ready', 'true');
      }
    }, VIDEO_POLL_MS);
  }

  // Remove loop and watch for Instagram's React re-adding it
  function _disableLoop(video) {
    video.loop = false;
    new MutationObserver(() => { if (video.loop) video.loop = false; })
      .observe(video, { attributes: true, attributeFilter: ['loop'] });
  }

  // ── Watch-time tracking ─────────────────────────────────────────────────────

  async function _onEnded() {
    if (_triggered) return;
    // These awaits mean navigation can happen mid-check; bail if it does so we
    // never open a modal for a video the user has already left.
    const seq = _viewingSeq;
    // Land any in-flight panel text first, then decide.
    if (_panelReady) await ReflectPanel.flush();
    if (seq !== _viewingSeq) return;
    const already = await _hasReflection();
    if (seq !== _viewingSeq) return;
    if (already) {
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

  // ── Modal trigger ───────────────────────────────────────────────────────────

  function _trigger() {
    if (_triggered) return;
    _triggered   = true;
    _modalOpen   = true;
    _triggeredId = _currentVideoId;

    // Start capturing transcript/metadata now; awaited (with timeout) at save
    _capturePromise = ReflectCapture.capture();

    // Pause playback while the modal is open so the next video doesn't autoplay
    if (_video && !_video.paused) {
      _video.pause();
    }

    const title = _resolveTitle();
    const url   = location.href;

    // Bind this modal to the viewing that opened it. The modal deliberately
    // survives a navigation (so an auto-advance can't dismiss it), so by the
    // time it is submitted the current viewing may already be a different
    // video — its save must not touch that viewing's entry.
    const viewing = {
      seq:     _viewingSeq,
      entryId: _currentEntryId,
      token:   _viewingToken,
    };

    ReflectModal.show({
      title,
      url,
      onSubmit: (text) => _handleSubmit(text, title, url, viewing),
      onSkip:   ()     => _handleSkip(title, url, viewing),
    });
  }

  // ── Event handlers ──────────────────────────────────────────────────────────

  /**
   * Persist the panel's text into the current viewing's entry.
   * Returns true when something was saved. The first non-empty save of a
   * viewing creates the entry; later saves update it.
   */
  async function _handlePanelSave(text) {
    const trimmed = (text || '').trim();
    // Nothing typed and nothing saved yet — don't create an empty entry.
    // But once an entry exists, an emptied textarea must clear it, or storage
    // would keep text the user visibly deleted (and keep suppressing the modal).
    if (!trimmed && !_currentEntryId) return false;
    // Captured synchronously: flush() is called right before _onNavigation
    // resets these, so the outgoing viewing's values must be read here.
    const seq   = _viewingSeq;
    const id    = _currentEntryId;
    const token = _viewingToken;
    const url   = _viewingUrl || location.href;
    // Only trust the DOM's title while the page is still showing this viewing;
    // during a flush-on-navigation it already describes the next video.
    if (location.href === url) {
      const fresh = _resolveTitle();
      if (fresh) _viewingTitle = fresh;
    }
    const title = _viewingTitle || _resolveTitle();
    try {
      const entry = await ReflectStorage.saveReflection(
        id,
        _buildMeta({ title, url, token }),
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

  async function _handleSubmit(text, title, url, viewing) {
    const captured = await _withTimeout(_capturePromise, 4000);
    await _persistReflection({ title, url, text, skipped: false, captured, viewing });
    _afterModal();
  }

  async function _handleSkip(title, url, viewing) {
    const captured = await _withTimeout(_capturePromise, 4000);
    await _persistReflection({ title, url, text: null, skipped: true, captured, viewing });
    _afterModal();
  }

  /** Upsert the entry of the viewing whose modal this was. */
  async function _persistReflection({ title, url, text, skipped, captured, viewing }) {
    try {
      const entry = await ReflectStorage.saveReflection(
        viewing.entryId,
        _buildMeta({ title, url, captured, token: viewing.token }),
        { text, skipped }
      );
      // Only adopt this entry as the live one while we are still on the same
      // viewing; otherwise a later panel edit would overwrite this reflection.
      if (viewing.seq === _viewingSeq) _currentEntryId = entry.id;
    } catch (err) {
      console.error('[ReflectTube] Failed to save reflection:', err);
    }
  }

  /** Resolve with the promise's value, or null after ms — saving never blocks on capture. */
  function _withTimeout(promise, ms) {
    if (!promise) return Promise.resolve(null);
    return Promise.race([
      promise.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }

  function _afterModal() {
    _modalOpen      = false;
    _capturePromise = null; // don't let a stale capture outlive its modal
    // Reset _triggered only if we've already navigated to a new video
    // (Instagram auto-advanced while modal was open).
    // If same video: keep _triggered=true so the same video can't re-trigger.
    if (_currentVideoId !== _triggeredId) {
      _triggered   = false;
      _triggeredId = null;
    }
    _resumeVideo();
  }

  function _resumeVideo() {
    if (_video && _video.paused) {
      _video.play().catch(() => {
        // Autoplay blocked by browser — user can click play manually
      });
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _buildMeta({ title, url, captured, token }) {
    const c = captured || {};
    return {
      viewing_token: token,
      video_url:     url,
      video_title:   title,
      site:          c.site || _getSite(),
      channel:       c.channel,
      description:   c.description,
      transcript:    c.transcript,
    };
  }

  function _resolveTitle() {
    if (_getSite() === 'youtube') {
      const selectors = [
        'h1.ytd-watch-metadata yt-formatted-string',
        'ytd-watch-metadata h1 yt-formatted-string',
        'h1.ytd-video-primary-info-renderer yt-formatted-string',
        '#above-the-fold #title h1',
        'h1.title.style-scope.ytd-video-primary-info-renderer',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim()) return el.textContent.trim();
      }
      // document.title is "Video Name - YouTube"
      return document.title.replace(/\s*-\s*YouTube\s*$/, '').trim() || 'Unknown Video';
    }

    if (_getSite() === 'instagram') {
      const og = document.querySelector('meta[property="og:title"]');
      if (og && og.getAttribute('content')) return og.getAttribute('content');
      return document.title.replace(/\s*[•·]\s*Instagram\s*$/, '').trim() || 'Instagram Reel';
    }

    return document.title || 'Unknown Video';
  }

  // ── Live reflection panel ───────────────────────────────────────────────────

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

  // ── Initialisation ──────────────────────────────────────────────────────────

  function init() {
    _initPanel();
    document.addEventListener('keydown', _onKeydown, true);

    // Don't lose text typed just before the tab is hidden or unloaded.
    window.addEventListener('pagehide', () => { if (_panelReady) ReflectPanel.flush(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && _panelReady) ReflectPanel.flush();
    });

    // YouTube fires this on every SPA navigation (most reliable)
    document.addEventListener('yt-navigate-finish', _onNavigation);

    // Title change — reliable SPA signal for both YouTube and Instagram
    const titleEl = document.querySelector('title');
    if (titleEl) {
      new MutationObserver(_onNavigation).observe(titleEl, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }

    // popstate — browser back/forward navigation
    window.addEventListener('popstate', _onNavigation);

    // Instagram navigates between reels via history.pushState (not popstate).
    // Wrap both pushState and replaceState so we catch every URL change.
    const _origPush    = history.pushState.bind(history);
    const _origReplace = history.replaceState.bind(history);
    history.pushState    = (...a) => { _origPush(...a);    _onNavigation(); };
    history.replaceState = (...a) => { _origReplace(...a); _onNavigation(); };

    // Bootstrap for the initial page load
    _onNavigation();
  }

  return { init };
})();

ReflectContent.init();
