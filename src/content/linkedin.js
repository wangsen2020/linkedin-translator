(function (root) {
  const { DEFAULT_SETTINGS, TARGET_LANGUAGES, STORAGE_KEYS } =
    root.LTConstants || require('../shared/constants');
  const { getCachedTranslation, setCachedTranslation } = root.LTCache || require('../shared/cache');
  const { detectLanguageLocal, translateWithChromeLocal } =
    root.LTLocalAI || require('../shared/local-ai');

  const TEXT_CONTAINER_SELECTORS = [
    '[data-testid="expandable-text-box"]',
    '.feed-shared-update-v2__description .update-components-text',
    '.update-components-text.relative',
    '[data-test-id="main-feed-activity-card__commentary"]',
    '.comments-comment-item__main-content',
    '.comments-comment-entity__content',
    '.jobs-description__content .jobs-box__html-content',
    '#job-details',
    'section.artdeco-card .pv-shared-text-with-see-more'
  ];

  const COMPOSER_SELECTOR = 'div[contenteditable="true"][role="textbox"]';
  const CHAT_BUBBLE_SELECTOR = '.msg-s-event-listitem__body, .msg-s-message-group__meta + .msg-s-event-listitem__message-bubble .msg-s-event-listitem__body';

  let currentSettings = { ...DEFAULT_SETTINGS };
  let intersectionObserver = null;
  let scanTimer = null;

  const MAX_CONCURRENT_TRANSLATIONS = 3;
  let activeTranslations = 0;
  const translationQueue = [];

  function enqueueTranslation(task) {
    return new Promise((resolve, reject) => {
      translationQueue.push({ task, resolve, reject });
      drainTranslationQueue();
    });
  }

  function drainTranslationQueue() {
    while (activeTranslations < MAX_CONCURRENT_TRANSLATIONS && translationQueue.length > 0) {
      const { task, resolve, reject } = translationQueue.shift();
      activeTranslations += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeTranslations -= 1;
          drainTranslationQueue();
        });
    }
  }

  function isSameLanguageCode(detected, targetLang) {
    if (!detected || !targetLang) return false;
    const d = String(detected).toLowerCase().split('-')[0];
    const t = String(targetLang).toLowerCase().split('-')[0];
    return d === t;
  }

  /**
   * Fast local heuristic to skip text that is already in the user's native/target language.
   * @param {string} text
   * @param {string} targetLang
   * @returns {boolean}
   */
  function isLikelyTargetLanguage(text, targetLang) {
    const cleaned = String(text || '').trim();
    if (!cleaned) return true;
    const base = String(targetLang || 'zh-CN').toLowerCase().split('-')[0];

    const cjkMatches = cleaned.match(/[\u4e00-\u9fff]/g) || [];
    const kanaMatches = cleaned.match(/[\u3040-\u30ff]/g) || [];
    const hangulMatches = cleaned.match(/[\uac00-\ud7af]/g) || [];
    const latinMatches = cleaned.match(/[A-Za-z]/g) || [];
    const totalLetters = cjkMatches.length + kanaMatches.length + hangulMatches.length + latinMatches.length;

    if (totalLetters === 0) return true;

    if (base === 'zh') {
      return cjkMatches.length / totalLetters >= 0.3 && kanaMatches.length === 0;
    }
    if (base === 'ja') {
      return kanaMatches.length >= 2 || (cjkMatches.length > 0 && kanaMatches.length > 0);
    }
    if (base === 'ko') {
      return hangulMatches.length / totalLetters >= 0.3;
    }
    if (base === 'en') {
      return (
        cjkMatches.length === 0 &&
        kanaMatches.length === 0 &&
        hangulMatches.length === 0 &&
        latinMatches.length / totalLetters >= 0.85 &&
        !/[àáâãäåçèéêëìíîïñòóôõöùúûüýÿ]/i.test(cleaned)
      );
    }
    return false;
  }

  function isMeaningfulText(text) {
    const cleaned = String(text || '').trim();
    if (cleaned.length < 8) return false;
    return /[\p{L}\p{N}]/u.test(cleaned);
  }

  function extractCleanText(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll('.lt-action-row, .lt-result-box, .visually-hidden, [data-testid="expandable-text-button"]')
      .forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  }

  async function requestBackgroundTranslation(text, targetLang, engine, settings) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      throw new Error('Extension runtime unavailable');
    }
    const response = await chrome.runtime.sendMessage({
      type: 'TRANSLATE_TEXT',
      payload: { text, targetLang, engine, settings }
    });
    if (!response || !response.ok) {
      throw new Error(response?.error || 'Translation failed');
    }
    return response.result;
  }

  async function translateTextPipeline(text, targetLang, settings = currentSettings) {
    const engine = settings.engine || 'auto';
    const cached = await getCachedTranslation(engine, targetLang, text);
    if (cached) {
      return { ...cached, fromCache: true };
    }

    return enqueueTranslation(async () => {
      if (typeof detectLanguageLocal === 'function') {
        const detected = await detectLanguageLocal(text);
        if (isSameLanguageCode(detected, targetLang)) {
          return { translatedText: text, detectedLang: detected, usedEngine: 'skip', skipped: true };
        }
      }

      let result = null;
      if (engine === 'auto') {
        result = await translateWithChromeLocal(text, targetLang);
      }

      if (!result) {
        const remoteEngine = engine === 'openai' ? 'openai' : 'google';
        result = await requestBackgroundTranslation(text, targetLang, remoteEngine, settings);
      }

      if (
        isSameLanguageCode(result.detectedLang, targetLang) ||
        String(result.translatedText || '').trim() === String(text || '').trim()
      ) {
        return { ...result, skipped: true };
      }

      await setCachedTranslation(engine, targetLang, text, result);
      return { ...result, fromCache: false };
    });
  }

  function formatEngineLabel(usedEngine) {
    if (usedEngine === 'chrome-local') return 'Chrome 本地';
    if (usedEngine === 'openai') return 'AI 翻译';
    return 'Google';
  }

  function renderResultBox(actionRow, result) {
    let box = actionRow.nextElementSibling;
    if (!box || !box.classList.contains('lt-result-box')) {
      box = document.createElement('div');
      box.className = 'lt-result-box';
      actionRow.insertAdjacentElement('afterend', box);
    }

    box.innerHTML = '';
    const textEl = document.createElement('div');
    textEl.className = 'lt-result-text';
    textEl.textContent = result.translatedText;

    const metaEl = document.createElement('div');
    metaEl.className = 'lt-result-meta';
    metaEl.textContent = `${formatEngineLabel(result.usedEngine)}${result.fromCache ? ' · 已缓存' : ''}`;

    box.appendChild(textEl);
    box.appendChild(metaEl);
    box.style.display = 'block';
    return box;
  }

  function renderErrorBox(actionRow, message) {
    let box = actionRow.nextElementSibling;
    if (!box || !box.classList.contains('lt-result-box')) {
      box = document.createElement('div');
      box.className = 'lt-result-box lt-result-error';
      actionRow.insertAdjacentElement('afterend', box);
    } else {
      box.classList.add('lt-result-error');
    }
    box.textContent = `翻译失败：${message}`;
    box.style.display = 'block';
  }

  async function handleTranslateClick(container, btn, actionRow) {
    const existingBox = actionRow.nextElementSibling;
    if (
      existingBox &&
      existingBox.classList.contains('lt-result-box') &&
      !existingBox.classList.contains('lt-result-error') &&
      existingBox.dataset.targetLang === currentSettings.targetLang
    ) {
      const hidden = existingBox.style.display === 'none';
      existingBox.style.display = hidden ? 'block' : 'none';
      btn.textContent = hidden ? '收起译文' : '显示译文';
      return;
    }

    const text = extractCleanText(container);
    if (!isMeaningfulText(text)) return;

    btn.disabled = true;
    btn.classList.add('lt-loading');
    btn.textContent = '翻译中...';

    try {
      const result = await translateTextPipeline(text, currentSettings.targetLang, currentSettings);
      if (result.skipped) {
        actionRow.remove();
        return;
      }
      const box = renderResultBox(actionRow, result);
      box.classList.remove('lt-result-error');
      box.dataset.targetLang = currentSettings.targetLang;
      btn.textContent = '收起译文';
    } catch (err) {
      renderErrorBox(actionRow, err.message || '请稍后重试');
      btn.textContent = '重试翻译';
    } finally {
      btn.disabled = false;
      btn.classList.remove('lt-loading');
    }
  }

  function attachTranslatorToContainer(container) {
    if (!container || container.dataset.ltAttached === '1') return;
    if (container.closest('.lt-result-box, .lt-action-row')) return;
    const cleanText = extractCleanText(container);
    if (!isMeaningfulText(cleanText)) return;

    container.dataset.ltAttached = '1';
    if (isLikelyTargetLanguage(cleanText, currentSettings.targetLang)) {
      return;
    }

    const actionRow = document.createElement('div');
    actionRow.className = 'lt-action-row';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lt-translate-btn';
    btn.textContent = '译 · Translate';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleTranslateClick(container, btn, actionRow);
    });

    actionRow.appendChild(btn);
    actionRow._ltContainer = container;
    const anchor =
      container.tagName === 'SPAN' && container.parentElement?.tagName === 'P'
        ? container.parentElement
        : container;
    anchor.insertAdjacentElement('afterend', actionRow);

    if (currentSettings.autoTranslateFeed && intersectionObserver) {
      intersectionObserver.observe(actionRow);
    }
  }

  function replaceComposerContent(editor, translatedText) {
    editor.focus();
    let replaced = false;
    try {
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false, null);
        replaced = document.execCommand('insertText', false, translatedText);
      }
    } catch (_err) {
      replaced = false;
    }

    if (!replaced) {
      editor.textContent = translatedText;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function handleComposerTranslate(editor, btn) {
    const rawText = (editor.innerText || editor.textContent || '').trim();
    if (!rawText) return;

    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.classList.add('lt-loading');
    btn.textContent = '翻译中...';

    try {
      const result = await translateTextPipeline(
        rawText,
        currentSettings.inputTargetLang || 'en',
        currentSettings
      );
      replaceComposerContent(editor, result.translatedText);
      btn.textContent = '已替换 ✓';
      setTimeout(() => {
        btn.textContent = `译→${(currentSettings.inputTargetLang || 'en').toUpperCase()}`;
      }, 1500);
    } catch (_err) {
      btn.textContent = '翻译失败';
      setTimeout(() => {
        btn.textContent = prevLabel;
      }, 1800);
    } finally {
      btn.disabled = false;
      btn.classList.remove('lt-loading');
    }
  }

  function detectSourceLabel(text) {
    const cleaned = String(text || '').trim();
    if (!cleaned) return '';
    if (/[\u3040-\u30ff]/.test(cleaned)) return '日语';
    if (/[\uac00-\ud7af]/.test(cleaned)) return '韩语';
    if (/[\u4e00-\u9fff]/.test(cleaned)) return '中文';
    if (/[A-Za-z]/.test(cleaned)) return '英文';
    return '其他';
  }

  function attachComposerButton(editor) {
    if (!editor || editor.dataset.ltEditor === '1') return;
    editor.dataset.ltEditor = '1';

    const bar = document.createElement('div');
    bar.className = 'lt-composer-bar';

    const detectedBadge = document.createElement('span');
    detectedBadge.className = 'lt-composer-detected';
    detectedBadge.textContent = '识别: 待输入';

    const langSelect = document.createElement('select');
    langSelect.className = 'lt-composer-lang';
    langSelect.title = '选择输入翻译目标语言';
    (TARGET_LANGUAGES || []).forEach((lang) => {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      langSelect.appendChild(opt);
    });
    langSelect.value = currentSettings.inputTargetLang || 'en';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lt-composer-btn';
    btn.title = '快捷键 Alt+T 立即用译文替换输入框';
    btn.textContent = `译→${(currentSettings.inputTargetLang || 'en').toUpperCase()}`;

    const previewBox = document.createElement('div');
    previewBox.className = 'lt-composer-preview';
    previewBox.style.display = 'none';

    const previewTextEl = document.createElement('div');
    previewTextEl.className = 'lt-composer-preview-text';

    const previewFooter = document.createElement('div');
    previewFooter.className = 'lt-composer-preview-footer';

    const previewMeta = document.createElement('span');
    previewMeta.textContent = '实时译文预览';

    const previewActions = document.createElement('div');
    previewActions.className = 'lt-composer-preview-actions';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'lt-composer-apply-btn';
    applyBtn.textContent = '填入译文';
    applyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const translated = previewTextEl.textContent.trim();
      if (translated) {
        replaceComposerContent(editor, translated);
        previewBox.style.display = 'none';
      }
    });

    const bilingualBtn = document.createElement('button');
    bilingualBtn.type = 'button';
    bilingualBtn.className = 'lt-composer-apply-btn lt-composer-bilingual-btn';
    bilingualBtn.textContent = '填入双语';
    bilingualBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const original = (editor.innerText || editor.textContent || '').trim();
      const translated = previewTextEl.textContent.trim();
      if (original && translated) {
        replaceComposerContent(editor, `${original}\n\n${translated}`);
        previewBox.style.display = 'none';
      }
    });

    previewActions.appendChild(applyBtn);
    previewActions.appendChild(bilingualBtn);
    previewFooter.appendChild(previewMeta);
    previewFooter.appendChild(previewActions);
    previewBox.appendChild(previewTextEl);
    previewBox.appendChild(previewFooter);

    let isComposing = false;
    let liveTimer = null;
    let latestSeq = 0;

    async function runLivePreview() {
      const rawText = (editor.innerText || editor.textContent || '').trim();
      const srcLabel = detectSourceLabel(rawText);
      detectedBadge.textContent = srcLabel ? `识别: ${srcLabel} →` : '识别: 待输入';

      const targetLang = currentSettings.inputTargetLang || 'en';
      if (!rawText || rawText.length < 2 || isLikelyTargetLanguage(rawText, targetLang)) {
        previewBox.style.display = 'none';
        return;
      }

      const seq = ++latestSeq;
      previewBox.style.display = 'block';
      previewTextEl.textContent = '实时翻译中...';
      previewActions.style.display = 'none';

      try {
        const result = await translateTextPipeline(rawText, targetLang, currentSettings);
        if (seq !== latestSeq) return;
        if (result.skipped || !result.translatedText) {
          previewBox.style.display = 'none';
          return;
        }
        previewTextEl.textContent = result.translatedText;
        previewMeta.textContent = `实时预览 · ${formatEngineLabel(result.usedEngine)}`;
        previewActions.style.display = 'flex';
      } catch (err) {
        if (seq !== latestSeq) return;
        previewTextEl.textContent = `实时翻译失败: ${err.message || '请重试'}`;
        previewActions.style.display = 'none';
      }
    }

    function scheduleLivePreview() {
      if (isComposing) return;
      if (liveTimer) clearTimeout(liveTimer);
      liveTimer = setTimeout(runLivePreview, 350);
    }

    langSelect.addEventListener('change', () => {
      currentSettings.inputTargetLang = langSelect.value;
      btn.textContent = `译→${langSelect.value.toUpperCase()}`;
      if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
        chrome.storage.sync.set({ [STORAGE_KEYS.SETTINGS]: currentSettings }).catch(() => {});
      }
      scheduleLivePreview();
    });

    editor.addEventListener('compositionstart', () => {
      isComposing = true;
    });
    editor.addEventListener('compositionend', () => {
      isComposing = false;
      scheduleLivePreview();
    });
    editor.addEventListener('input', scheduleLivePreview);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleComposerTranslate(editor, btn);
    });

    editor.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        handleComposerTranslate(editor, btn);
      }
    });

    bar.appendChild(detectedBadge);
    bar.appendChild(langSelect);
    bar.appendChild(btn);
    editor.insertAdjacentElement('afterend', bar);
    bar.insertAdjacentElement('afterend', previewBox);

    if ((editor.innerText || editor.textContent || '').trim().length >= 2) {
      scheduleLivePreview();
    }
  }

  function attachChatBubbleTranslator(bubble) {
    if (!bubble || bubble.dataset.ltChatAttached === '1') return;
    if (bubble.closest('.lt-result-box, .lt-chat-translation')) return;
    const text = extractCleanText(bubble);
    if (!text || text.length < 2 || !/[\p{L}\p{N}]/u.test(text)) return;

    bubble.dataset.ltChatAttached = '1';
    if (isLikelyTargetLanguage(text, currentSettings.targetLang)) return;

    const translateBubble = async () => {
      if (bubble.dataset.ltChatLoading === '1') return;
      bubble.dataset.ltChatLoading = '1';
      let overlay = bubble.parentElement?.querySelector('.lt-chat-translation');
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'lt-chat-translation';
        bubble.insertAdjacentElement('afterend', overlay);
      }
      overlay.textContent = '翻译中...';
      try {
        const result = await translateTextPipeline(text, currentSettings.targetLang, currentSettings);
        if (result.translatedText.trim() === text.trim()) {
          overlay.remove();
          return;
        }
        overlay.textContent = result.translatedText;
        overlay.title = `${formatEngineLabel(result.usedEngine)}${result.fromCache ? ' · 已缓存' : ''}`;
      } catch (err) {
        overlay.textContent = `翻译失败: ${err.message || '请重试'}`;
        overlay.classList.add('lt-result-error');
      } finally {
        bubble.dataset.ltChatLoading = '0';
      }
    };

    if (currentSettings.autoTranslateChat) {
      translateBubble();
    } else {
      bubble.title = '点击翻译私信';
      bubble.style.cursor = 'pointer';
      bubble.addEventListener('click', () => translateBubble(), { once: true });
    }
  }

  function isTranslatableContentImage(img) {
    if (!img || !img.src) return false;
    if (img.src.startsWith('data:') || img.src.startsWith('blob:')) return false;
    const src = img.src;
    if (
      src.includes('profile-displayphoto') ||
      src.includes('company-logo') ||
      src.includes('static.licdn.com/aero-v1/sc/h/')
    ) {
      return false;
    }
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w > 0 && w < 160) return false;
    if (h > 0 && h < 120) return false;
    return src.includes('media.licdn.com/dms/image') || (w >= 160 && h >= 120);
  }

  async function handleImageTranslateClick(img, btn, anchor) {
    const existing = anchor.nextElementSibling;
    if (
      existing &&
      existing.classList.contains('lt-img-result-box') &&
      !existing.classList.contains('lt-result-error')
    ) {
      const hidden = existing.style.display === 'none';
      existing.style.display = hidden ? 'block' : 'none';
      btn.textContent = hidden ? '收起译图' : '译图';
      return;
    }

    btn.disabled = true;
    btn.textContent = '识图中...';

    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        throw new Error('Extension runtime unavailable');
      }
      const response = await chrome.runtime.sendMessage({
        type: 'TRANSLATE_IMAGE',
        payload: {
          imageUrl: img.src,
          targetLang: currentSettings.targetLang,
          settings: currentSettings
        }
      });
      if (!response || !response.ok) {
        throw new Error(response?.error || '图片翻译失败');
      }

      let box = anchor.nextElementSibling;
      if (!box || !box.classList.contains('lt-img-result-box')) {
        box = document.createElement('div');
        box.className = 'lt-img-result-box';
        anchor.insertAdjacentElement('afterend', box);
      }
      box.classList.remove('lt-result-error');
      box.innerHTML = '';
      const textEl = document.createElement('div');
      textEl.textContent = response.result.translatedText;
      const metaEl = document.createElement('div');
      metaEl.className = 'lt-result-meta';
      metaEl.textContent = 'Vision AI 识图翻译';
      box.appendChild(textEl);
      box.appendChild(metaEl);
      box.style.display = 'block';
      btn.textContent = '收起译图';
    } catch (err) {
      let box = anchor.nextElementSibling;
      if (!box || !box.classList.contains('lt-img-result-box')) {
        box = document.createElement('div');
        box.className = 'lt-img-result-box lt-result-error';
        anchor.insertAdjacentElement('afterend', box);
      } else {
        box.classList.add('lt-result-error');
      }
      box.textContent = err.message || '图片翻译失败';
      box.style.display = 'block';
      btn.textContent = '译图';
    } finally {
      btn.disabled = false;
    }
  }

  function attachImageTranslator(img) {
    if (!img || img.dataset.ltImgAttached === '1') return;
    if (!isTranslatableContentImage(img)) return;
    const anchor = img.parentElement;
    if (!anchor || anchor.querySelector('.lt-img-btn')) return;

    img.dataset.ltImgAttached = '1';
    anchor.classList.add('lt-img-anchor');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lt-img-btn';
    btn.textContent = '译图';
    btn.title = '识别并翻译图片中的文字与图表';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleImageTranslateClick(img, btn, anchor);
    });

    anchor.appendChild(btn);
  }

  function scanLinkedInDom(rootNode = document) {
    if (!currentSettings.enabled) return;

    const selector = TEXT_CONTAINER_SELECTORS.join(', ');
    rootNode.querySelectorAll(selector).forEach((el) => {
      attachTranslatorToContainer(el);
    });

    rootNode.querySelectorAll(CHAT_BUBBLE_SELECTOR).forEach((bubble) => {
      attachChatBubbleTranslator(bubble);
    });

    rootNode.querySelectorAll(COMPOSER_SELECTOR).forEach((editor) => {
      attachComposerButton(editor);
    });

    rootNode.querySelectorAll('main img, [role="dialog"] img').forEach((img) => {
      attachImageTranslator(img);
    });
  }

  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanLinkedInDom(document);
    }, 250);
  }

  function initObservers() {
    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting || !currentSettings.autoTranslateFeed) return;
            const actionRow = entry.target;
            const btn = actionRow.querySelector('.lt-translate-btn');
            const container = actionRow._ltContainer || actionRow.previousElementSibling;
            intersectionObserver.unobserve(actionRow);
            if (btn && container && !actionRow.nextElementSibling?.classList.contains('lt-result-box')) {
              handleTranslateClick(container, btn, actionRow);
            }
          });
        },
        { rootMargin: '120px 0px' }
      );
    }

    if (typeof MutationObserver !== 'undefined' && document.body) {
      const mutObserver = new MutationObserver(() => scheduleScan());
      mutObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  async function loadSettings() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      try {
        const data = await chrome.storage.sync.get(STORAGE_KEYS.SETTINGS);
        currentSettings = { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEYS.SETTINGS] || {}) };
      } catch (_err) {
        currentSettings = { ...DEFAULT_SETTINGS };
      }
    }
  }

  async function init() {
    await loadSettings();
    initObservers();
    scanLinkedInDom(document);

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'sync' && changes[STORAGE_KEYS.SETTINGS]) {
          currentSettings = {
            ...DEFAULT_SETTINGS,
            ...(changes[STORAGE_KEYS.SETTINGS].newValue || {})
          };
          document.querySelectorAll('.lt-composer-btn').forEach((btn) => {
            if (!btn.disabled) {
              btn.textContent = `译→${(currentSettings.inputTargetLang || 'en').toUpperCase()}`;
            }
          });
          if (currentSettings.enabled) {
            scheduleScan();
          }
        }
      });
    }
  }

  const exported = {
    isMeaningfulText,
    isLikelyTargetLanguage,
    isSameLanguageCode,
    isTranslatableContentImage,
    extractCleanText,
    translateTextPipeline,
    attachTranslatorToContainer,
    attachComposerButton,
    attachImageTranslator,
    scanLinkedInDom,
    replaceComposerContent,
    setSettingsForTest(next) {
      currentSettings = { ...DEFAULT_SETTINGS, ...next };
    }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else if (typeof document !== 'undefined') {
    init();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
