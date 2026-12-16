(function (root) {
  function normalizeBcp47(lang) {
    if (!lang) return 'en';
    const lower = String(lang).toLowerCase();
    if (lower === 'zh-cn' || lower === 'zh_cn' || lower === 'zh-hans') return 'zh-Hans';
    if (lower === 'zh-tw' || lower === 'zh_tw' || lower === 'zh-hant') return 'zh-Hant';
    return lang;
  }

  /**
   * Detect source language using Chrome's built-in LanguageDetector API when available.
   * Returns null if unsupported or confidence is too low.
   * @param {string} text
   * @returns {Promise<string|null>}
   */
  async function detectLanguageLocal(text) {
    const Detector = typeof LanguageDetector !== 'undefined' ? LanguageDetector : null;
    if (!Detector || typeof Detector.availability !== 'function') {
      return null;
    }
    try {
      const availability = await Detector.availability();
      if (availability === 'unavailable') return null;
      const detector = await Detector.create();
      const results = await detector.detect(text.slice(0, 1000));
      if (Array.isArray(results) && results.length > 0 && results[0].confidence >= 0.35) {
        return results[0].detectedLanguage;
      }
    } catch (_err) {
      return null;
    }
    return null;
  }

  /**
   * Translate text locally using Chrome's built-in Translator API (Chrome 138+).
   * Returns null if unavailable so caller can seamlessly fall back to cloud engines.
   * @param {string} text
   * @param {string} targetLang
   * @returns {Promise<{translatedText: string, detectedLang: string, usedEngine: string}|null>}
   */
  async function translateWithChromeLocal(text, targetLang) {
    const TranslatorApi = typeof Translator !== 'undefined' ? Translator : null;
    if (!TranslatorApi || typeof TranslatorApi.availability !== 'function') {
      return null;
    }

    const detected = await detectLanguageLocal(text);
    const sourceLang = detected || 'en';
    const normalizedTarget = normalizeBcp47(targetLang);

    if (sourceLang.toLowerCase() === normalizedTarget.toLowerCase()) {
      return {
        translatedText: text,
        detectedLang: sourceLang,
        usedEngine: 'chrome-local'
      };
    }

    try {
      const availability = await TranslatorApi.availability({
        sourceLanguage: sourceLang,
        targetLanguage: normalizedTarget
      });
      if (availability === 'unavailable') {
        return null;
      }
      const translator = await TranslatorApi.create({
        sourceLanguage: sourceLang,
        targetLanguage: normalizedTarget
      });
      const translatedText = await translator.translate(text);
      return {
        translatedText,
        detectedLang: sourceLang,
        usedEngine: 'chrome-local'
      };
    } catch (_err) {
      return null;
    }
  }

  const exported = {
    normalizeBcp47,
    detectLanguageLocal,
    translateWithChromeLocal
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.LTLocalAI = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
