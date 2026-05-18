/**
 * storage.js
 * Abstraction layer over chrome.storage.local.
 * Loaded as a content script before modal.js and content.js,
 * so ReflectStorage is available in the shared content-script scope.
 */

const ReflectStorage = (() => {
  const STORAGE_KEY = 'reflecttube_reflections';

  function getAll() {
    return new Promise((resolve) => {
      chrome.storage.local.get([STORAGE_KEY], (result) => {
        resolve(result[STORAGE_KEY] || []);
      });
    });
  }

  function save(entry) {
    return getAll().then((reflections) => {
      reflections.push(entry);
      return new Promise((resolve, reject) => {
        chrome.storage.local.set({ [STORAGE_KEY]: reflections }, () => {
          if (chrome.runtime.lastError) {
            reject(chrome.runtime.lastError);
          } else {
            resolve(entry);
          }
        });
      });
    });
  }

  function clear() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove([STORAGE_KEY], () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve();
        }
      });
    });
  }

  return { save, getAll, clear };
})();
