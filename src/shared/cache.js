(function (root) {
  const MAX_MEMORY_ENTRIES = 300;
  const MAX_STORAGE_ENTRIES = 200;
  const CACHE_KEY = 'lt_translation_cache';

  const memoryCache = new Map();

  /**
   * Compute a compact FNV-1a 32-bit hash for cache keys.
   * @param {string} input
   * @returns {string}
   */
  function hashText(input) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function makeCacheKey(engine, targetLang, text) {
    const normalized = String(text || '').trim();
    return `${engine}:${targetLang}:${normalized.length}:${hashText(normalized)}`;
  }

  function setMemory(key, value) {
    if (memoryCache.has(key)) {
      memoryCache.delete(key);
    }
    memoryCache.set(key, value);
    if (memoryCache.size > MAX_MEMORY_ENTRIES) {
      const oldestKey = memoryCache.keys().next().value;
      memoryCache.delete(oldestKey);
    }
  }

  async function getCachedTranslation(engine, targetLang, text) {
    const key = makeCacheKey(engine, targetLang, text);
    if (memoryCache.has(key)) {
      const hit = memoryCache.get(key);
      setMemory(key, hit);
      return hit;
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      try {
        const res = await chrome.storage.local.get(CACHE_KEY);
        const store = res[CACHE_KEY] || {};
        if (store[key]) {
          setMemory(key, store[key]);
          return store[key];
        }
      } catch (_err) {
        // Ignore storage read errors and fall through to live translation
      }
    }
    return null;
  }

  async function setCachedTranslation(engine, targetLang, text, result) {
    const key = makeCacheKey(engine, targetLang, text);
    const entry = {
      translatedText: result.translatedText,
      detectedLang: result.detectedLang || '',
      usedEngine: result.usedEngine || engine,
      ts: Date.now()
    };
    setMemory(key, entry);

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      try {
        const res = await chrome.storage.local.get(CACHE_KEY);
        const store = res[CACHE_KEY] || {};
        store[key] = entry;
        const keys = Object.keys(store);
        if (keys.length > MAX_STORAGE_ENTRIES) {
          keys
            .sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0))
            .slice(0, keys.length - MAX_STORAGE_ENTRIES)
            .forEach((oldKey) => {
              delete store[oldKey];
            });
        }
        await chrome.storage.local.set({ [CACHE_KEY]: store });
      } catch (_err) {
        // Ignore storage quota errors
      }
    }
    return entry;
  }

  function clearMemoryCache() {
    memoryCache.clear();
  }

  const exported = {
    hashText,
    makeCacheKey,
    getCachedTranslation,
    setCachedTranslation,
    clearMemoryCache
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.LTCache = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
