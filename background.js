/**
 * background.js — Service Worker (Manifest V3)
 *
 * Minimal service worker. Storage operations are performed directly from the
 * content script and popup using chrome.storage.local, so this file mainly
 * handles lifecycle events and any future cross-context messaging needs.
 */

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    console.log('[ReflectTube] Extension installed. Happy reflecting!');
  }
});
