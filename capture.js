/**
 * capture.js
 * Captures video content (transcript, channel, description) for the wiki
 * source export. Loaded as a content script before content.js.
 *
 * Failure policy: capture must NEVER block or break reflection saving.
 * Every path resolves to a result object; errors degrade fields to null.
 */

const ReflectCapture = (() => {
  function _site() {
    const h = location.hostname;
    if (h === 'www.youtube.com'   || h === 'youtube.com')   return 'youtube';
    if (h === 'www.instagram.com' || h === 'instagram.com') return 'instagram';
    return null;
  }

  function _emptyResult(site) {
    return { site, channel: null, description: null, transcript: null };
  }

  /**
   * Extract a balanced JSON object literal that follows `marker` in `text`.
   * Handles braces inside strings and escaped quotes.
   */
  function _extractJson(text, marker) {
    const idx = text.indexOf(marker);
    if (idx === -1) return null;
    const start = text.indexOf('{', idx);
    if (start === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (esc)          { esc = false; continue; }
      if (c === '\\')   { esc = true;  continue; }
      if (inStr)        { if (c === '"') inStr = false; continue; }
      if (c === '"')    { inStr = true; continue; }
      if (c === '{')    depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  async function _captureYouTube() {
    const result = _emptyResult('youtube');
    try {
      // Re-fetch the watch page: the inline player response in the DOM is
      // stale after SPA navigations. Same-origin fetch on youtube.com.
      const html = await (await fetch(location.href, { credentials: 'same-origin' })).text();
      const json = _extractJson(html, 'ytInitialPlayerResponse');
      if (!json) return result;
      const pr = JSON.parse(json);

      const vd = pr.videoDetails || {};
      result.channel     = vd.author || null;
      result.description = vd.shortDescription || null;

      const tracks =
        (pr.captions &&
         pr.captions.playerCaptionsTracklistRenderer &&
         pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
      // Prefer human captions over auto-generated ("asr")
      const track = tracks.find((t) => t.kind !== 'asr') || tracks[0];
      if (track && track.baseUrl) {
        const url = track.baseUrl + (track.baseUrl.includes('fmt=') ? '' : '&fmt=json3');
        const tt  = await (await fetch(url)).json();
        const raw = (tt.events || [])
          .flatMap((e) => e.segs || [])
          .map((s) => s.utf8 || '')
          .join('');
        const clean = raw.replace(/\s+/g, ' ').trim();
        result.transcript = clean || null;
      }
    } catch (err) {
      console.warn('[ReflectTube] YouTube capture failed:', err);
    }
    return result;
  }

  async function _captureInstagram() {
    const result = _emptyResult('instagram');
    try {
      const og = document.querySelector('meta[property="og:description"]');
      result.description = (og && og.getAttribute('content')) || null;
      const title = document.querySelector('meta[property="og:title"]');
      const m = title && title.getAttribute('content')
        ? title.getAttribute('content').match(/^(.+?) on Instagram/)
        : null;
      result.channel = m ? m[1] : null;
    } catch (err) {
      console.warn('[ReflectTube] Instagram capture failed:', err);
    }
    return result;
  }

  /** Capture video content for the current page. Never rejects. */
  async function capture() {
    const site = _site();
    if (site === 'youtube')   return _captureYouTube();
    if (site === 'instagram') return _captureInstagram();
    return _emptyResult(site);
  }

  return { capture };
})();
