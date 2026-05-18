/**
 * content.js
 * Main orchestration layer for ReflectTube.
 *
 * Responsibilities:
 *   - Detect YouTube watch pages
 *   - Attach to the <video> element and track real watch time
 *   - Trigger the reflection modal at the right moment
 *   - Handle YouTube SPA navigation (URL changes without full reloads)
 *   - Delegate modal rendering to ReflectModal
 *   - Delegate persistence to ReflectStorage
 *
 * Trigger conditions (per video, fires once):
 *   - Primary:   watched ≥ 80% of duration AND ≥ 60 s of actual watch time
 *   - Fallback:  video "ended" event (covers short videos and skipped-to-end)
 *
 * Dependencies (loaded before this file by manifest content_scripts order):
 *   storage.js  → ReflectStorage
 *   modal.js    → ReflectModal
 */

const ReflectContent = (() => {
  // Threshold constants
  const PERCENT_THRESHOLD  = 0.80;  // 80% of duration
  const SECONDS_THRESHOLD  = 60;    // 60 s of real watch time
  const MAX_DELTA          = 2.0;   // ignore jumps > 2 s (scrubs)
  const VIDEO_POLL_MS      = 600;   // interval to find <video> after navigation

  // Per-video state — reset on every navigation
  let _video          = null;
  let _triggered      = false;
  let _watchedSeconds = 0;
  let _lastTime       = null;
  let _pollTimer      = null;
  let _currentVideoId = null;

  // ── Navigation detection ────────────────────────────────────────────────────

  function _getVideoId() {
    const params = new URLSearchParams(location.search);
    return params.get('v') || null;
  }

  function _isWatchPage() {
    return location.pathname === '/watch' && Boolean(_getVideoId());
  }

  /**
   * Called whenever the effective page changes.
   * Tears down previous video listeners and re-initialises for the new page.
   */
  function _onNavigation() {
    _teardown();

    if (!_isWatchPage()) return;

    _currentVideoId = _getVideoId();
    _triggered      = false;
    _watchedSeconds = 0;
    _lastTime       = null;

    ReflectModal.hide();
    _pollForVideo();
  }

  function _teardown() {
    document.documentElement.removeAttribute('data-rt-ready');
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    if (_video) {
      _video.removeEventListener('timeupdate', _onTimeUpdate);
      _video.removeEventListener('ended',      _onEnded);
      _video = null;
    }
  }

  // ── Video attachment ────────────────────────────────────────────────────────

  /**
   * Polls until a <video> element with a known duration is found, then attaches.
   * YouTube loads the video asynchronously, so we can't rely on it being present
   * immediately after navigation.
   */
  function _pollForVideo() {
    _pollTimer = setInterval(() => {
      // YouTube main player uses this class; fall back to any <video>
      const candidate =
        document.querySelector('video.html5-main-video') ||
        document.querySelector('video');

      if (candidate && candidate.readyState >= 1 && candidate.duration > 0) {
        clearInterval(_pollTimer);
        _pollTimer = null;
        _video = candidate;
        _video.addEventListener('timeupdate', _onTimeUpdate);
        _video.addEventListener('ended',      _onEnded);
        // DOM attribute used as a cross-world signal for Playwright tests.
        // (window.* is isolated per world; DOM attributes are shared.)
        document.documentElement.setAttribute('data-rt-ready', 'true');
      }
    }, VIDEO_POLL_MS);
  }

  // ── Watch-time tracking ─────────────────────────────────────────────────────

  function _onTimeUpdate() {
    if (_triggered) return;

    const current  = _video.currentTime;
    const duration = _video.duration;

    if (!duration || isNaN(duration) || duration === Infinity) return;

    // Accumulate only continuous forward playback (ignore scrubs)
    if (_lastTime !== null) {
      const delta = current - _lastTime;
      if (delta > 0 && delta < MAX_DELTA) {
        _watchedSeconds += delta;
      }
    }
    _lastTime = current;

    const pct = current / duration;

    // Short videos (< ~75 s) rely solely on the "ended" event
    if (duration < 75) return;

    if (pct >= PERCENT_THRESHOLD && _watchedSeconds >= SECONDS_THRESHOLD) {
      _trigger();
    }
  }

  function _onEnded() {
    if (!_triggered) _trigger();
  }

  // ── Modal trigger ───────────────────────────────────────────────────────────

  function _trigger() {
    if (_triggered) return;
    _triggered = true;

    // Pause playback while the modal is open so the next video doesn't autoplay
    if (_video && !_video.paused) {
      _video.pause();
    }

    const title = _resolveTitle();
    const url   = location.href;

    ReflectModal.show({
      title,
      url,
      onSubmit: (text) => _handleSubmit(text, title, url),
      onSkip:   ()     => _handleSkip(title, url),
    });
  }

  // ── Event handlers ──────────────────────────────────────────────────────────

  async function _handleSubmit(text, title, url) {
    const entry = _buildEntry({ title, url, text, skipped: false });
    try {
      await ReflectStorage.save(entry);
    } catch (err) {
      console.error('[ReflectTube] Failed to save reflection:', err);
    }
    _resumeVideo();
  }

  async function _handleSkip(title, url) {
    const entry = _buildEntry({ title, url, text: null, skipped: true });
    try {
      await ReflectStorage.save(entry);
    } catch (err) {
      console.error('[ReflectTube] Failed to save skip entry:', err);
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

  function _buildEntry({ title, url, text, skipped }) {
    return {
      id:              _uuid(),
      video_url:       url,
      video_title:     title,
      watched_at:      new Date().toISOString(),
      reflection_text: text,
      skipped,
    };
  }

  /**
   * Try several YouTube DOM selectors to get the video title, falling back to
   * the document title (which YouTube keeps in sync with the player title).
   */
  function _resolveTitle() {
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

  // ── Initialisation ──────────────────────────────────────────────────────────

  function init() {
    // YouTube fires this on every SPA navigation (most reliable)
    document.addEventListener('yt-navigate-finish', _onNavigation);

    // Secondary: watch for title changes as a fallback SPA signal.
    // The <title> element is updated on every YouTube page transition.
    const titleEl = document.querySelector('title');
    if (titleEl) {
      new MutationObserver(_onNavigation).observe(titleEl, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }

    // Bootstrap for the initial page load
    _onNavigation();
  }

  return { init };
})();

ReflectContent.init();
