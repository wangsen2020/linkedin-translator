(function (root) {
  function isExtensionContextValid() {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
        return false;
      }
      chrome.runtime.getURL('');
      return true;
    } catch (_err) {
      return false;
    }
  }

  function t(key, ...subs) {
    if (!key) return '';
    try {
      if (isExtensionContextValid() && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
        const msg = subs.length
          ? chrome.i18n.getMessage(key, subs.map((s) => String(s)))
          : chrome.i18n.getMessage(key);
        if (msg) return msg;
      }
    } catch (_err) {
      return '';
    }
    return key;
  }

  function localize(rootEl) {
    const target = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!target) return;

    const apply = (el) => {
      if (!el || el.nodeType !== 1) return;
      const textKey = el.getAttribute('data-i18n');
      if (textKey) el.textContent = t(textKey);
      const titleKey = el.getAttribute('data-i18n-title');
      if (titleKey) el.title = t(titleKey);
      const ariaKey = el.getAttribute('data-i18n-aria-label');
      if (ariaKey) el.setAttribute('aria-label', t(ariaKey));
      const phKey = el.getAttribute('data-i18n-placeholder');
      if (phKey) el.setAttribute('placeholder', t(phKey));
    };

    if (target.nodeType === 1) apply(target);
    if (typeof target.querySelectorAll === 'function') {
      target
        .querySelectorAll('[data-i18n], [data-i18n-title], [data-i18n-aria-label], [data-i18n-placeholder]')
        .forEach(apply);
    }
  }

  function uiLang() {
    try {
      if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
        return chrome.i18n.getUILanguage() || 'en';
      }
    } catch (_err) {
      /* ignore */
    }
    return 'en';
  }

  const exported = {
    isExtensionContextValid,
    t,
    localize,
    uiLang
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.LTI18n = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
