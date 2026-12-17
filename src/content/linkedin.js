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

    // Detached nodes lose layout-based innerText line breaks, so materialize <br> and block tags explicitly.
    clone.querySelectorAll('br').forEach((br) => {
      br.replaceWith('\n');
    });
    clone.querySelectorAll('p, div, li, blockquote, h1, h2, h3, h4, h5, h6').forEach((block) => {
      if (block.previousSibling) {
        block.prepend('\n');
      }
      if (
        block.nextSibling &&
        !(block.nextSibling.nodeType === 1 && /^(P|DIV|LI|BLOCKQUOTE|H[1-6])$/.test(block.nextSibling.tagName))
      ) {
        block.append('\n');
      }
    });

    return (clone.textContent || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  async function requestBackgroundTranslation(text, targetLang, engine, settings) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id || !chrome.runtime.sendMessage) {
      throw new Error('扩展上下文已失效，请刷新当前领英页面（F5）');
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
    const cacheEngine =
      engine === 'ollama' ? `ollama:${settings.ollamaModel || 'qwen3:8b-local'}` : engine;
    const cached = await getCachedTranslation(cacheEngine, targetLang, text);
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
        const remoteEngine = engine === 'openai' ? 'openai' : engine === 'ollama' ? 'ollama' : 'google';
        result = await requestBackgroundTranslation(text, targetLang, remoteEngine, settings);
      }

      if (
        isSameLanguageCode(result.detectedLang, targetLang) ||
        String(result.translatedText || '').trim() === String(text || '').trim()
      ) {
        return { ...result, skipped: true };
      }

      await setCachedTranslation(cacheEngine, targetLang, text, result);
      return { ...result, fromCache: false };
    });
  }

  function formatEngineLabel(usedEngine) {
    if (usedEngine === 'chrome-local') return 'Chrome 本地';
    if (usedEngine === 'ollama') return 'Ollama Qwen';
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

  let floatingImgBtn = null;
  let floatingImgPopover = null;
  let floatingComparePopover = null;
  let activeHoverImg = null;
  let hideImgBtnTimer = null;
  let compareCleanup = null;

  function pickBestImageUrl(img) {
    if (!img) return '';
    const srcset = String(img.srcset || '').trim();
    if (srcset) {
      let bestUrl = '';
      let bestW = -1;
      srcset.split(',').forEach((entry) => {
        const parts = entry.trim().split(/\s+/);
        if (parts.length >= 2) {
          const match = parts[1].match(/^(\d+)w$/i);
          if (match) {
            const w = Number(match[1]);
            if (w > bestW) {
              bestW = w;
              bestUrl = parts[0];
            }
          }
        }
      });
      if (bestUrl) return bestUrl;
    }
    return img.currentSrc || img.src || '';
  }

  function renderSideBySideImageOverlay(img, data) {
    if (!document.body) return;
    if (typeof compareCleanup === 'function') {
      compareCleanup();
      compareCleanup = null;
    }

    if (!floatingComparePopover) {
      floatingComparePopover = document.createElement('div');
      floatingComparePopover.className = 'lt-img-compare-popover';
      document.body.appendChild(floatingComparePopover);

      document.addEventListener('click', (e) => {
        if (
          floatingComparePopover.style.display === 'block' &&
          !floatingComparePopover.classList.contains('lt-img-compare-fullscreen') &&
          !floatingComparePopover.contains(e.target) &&
          e.target !== floatingImgBtn
        ) {
          floatingComparePopover.style.display = 'none';
          if (typeof compareCleanup === 'function') {
            compareCleanup();
            compareCleanup = null;
          }
        }
      });
    }

    floatingComparePopover.classList.remove('lt-img-compare-fullscreen');

    const r = img.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const natW = Number(data.imageWidth) || img.naturalWidth || r.width || 400;
    const natH = Number(data.imageHeight) || img.naturalHeight || r.height || 300;
    const aspect = natH / natW;

    const maxAvailW = Math.max(280, vw - r.right - 24);
    let stageW = Math.min(r.width || 420, maxAvailW, 520);
    let stageH = stageW * aspect;
    const maxStageH = vh - 72;
    if (stageH > maxStageH) {
      stageH = maxStageH;
      stageW = stageH / aspect;
    }

    const popW = stageW + 16;
    const popH = stageH + 44;
    const popLeft = Math.round(
      r.right + 12 + popW <= vw - 8 ? r.right + 12 : Math.max(12, vw - popW - 12)
    );
    const popTop = Math.round(Math.max(12, Math.min(r.top, vh - popH - 12)));

    floatingComparePopover.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'lt-img-compare-header';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'lt-img-compare-title';
    const ocrTag = data.ocrEngine === 'paddleocr-v4' ? 'PP-OCRv4' : 'Tesseract';
    const trTag = data.translationEngine === 'ollama' ? 'Ollama' : '已合成';
    titleSpan.textContent = `译图对照（${ocrTag} · ${trTag}）`;

    const actions = document.createElement('div');
    actions.className = 'lt-img-compare-actions';

    const origUrl = pickBestImageUrl(img);
    const composedUrl = data.composedDataUrl || data.cleanedDataUrl || origUrl;

    const compareToggleBtn = document.createElement('button');
    compareToggleBtn.type = 'button';
    compareToggleBtn.className = 'lt-img-tool-btn lt-img-compare-toggle';
    compareToggleBtn.title = '切换原图对照（按住空格键临时看原图）';
    compareToggleBtn.textContent = '对比原图';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'lt-img-tool-btn lt-img-copy-btn';
    copyBtn.title = '复制图中译文';
    copyBtn.textContent = '复制';

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'lt-img-tool-btn lt-img-download-btn';
    downloadBtn.title = '下载合成图片';
    downloadBtn.textContent = '下载';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.type = 'button';
    zoomOutBtn.className = 'lt-img-tool-btn';
    zoomOutBtn.title = '缩小';
    zoomOutBtn.textContent = '−';

    const zoomLabelBtn = document.createElement('button');
    zoomLabelBtn.type = 'button';
    zoomLabelBtn.className = 'lt-img-tool-btn lt-img-zoom-label';
    zoomLabelBtn.title = '点击重置缩放与位置';
    zoomLabelBtn.textContent = '100%';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.type = 'button';
    zoomInBtn.className = 'lt-img-tool-btn';
    zoomInBtn.title = '放大';
    zoomInBtn.textContent = '+';

    const fullBtn = document.createElement('button');
    fullBtn.type = 'button';
    fullBtn.className = 'lt-img-tool-btn lt-img-fullscreen-btn';
    fullBtn.textContent = '全屏';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lt-img-popover-close';
    closeBtn.textContent = '×';

    actions.appendChild(compareToggleBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(downloadBtn);
    actions.appendChild(zoomOutBtn);
    actions.appendChild(zoomLabelBtn);
    actions.appendChild(zoomInBtn);
    actions.appendChild(fullBtn);
    actions.appendChild(closeBtn);

    header.appendChild(titleSpan);
    header.appendChild(actions);

    const stage = document.createElement('div');
    stage.className = 'lt-img-compare-stage';
    stage.style.width = `${Math.round(stageW)}px`;
    stage.style.height = `${Math.round(stageH)}px`;

    const bgImg = document.createElement('img');
    bgImg.className = 'lt-img-compare-bg';
    bgImg.draggable = false;
    bgImg.src = composedUrl;
    bgImg.style.width = `${Math.round(stageW)}px`;
    bgImg.style.height = `${Math.round(stageH)}px`;
    stage.appendChild(bgImg);

    floatingComparePopover.appendChild(header);
    floatingComparePopover.appendChild(stage);
    floatingComparePopover.style.display = 'block';
    floatingComparePopover.style.left = `${popLeft}px`;
    floatingComparePopover.style.top = `${popTop}px`;

    let scale = 1;
    let tx = 0;
    let ty = 0;
    let isFullscreen = false;
    let showOriginal = false;
    let isPeekingOriginal = false;
    let copyTimer = null;
    let isDragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragOriginX = 0;
    let dragOriginY = 0;
    let fsW = stageW;
    let fsH = stageH;

    const applyTransform = () => {
      bgImg.style.transform = `translate(${Math.round(tx)}px, ${Math.round(ty)}px) scale(${scale})`;
      zoomLabelBtn.textContent = `${Math.round(scale * 100)}%`;
    };

    const resetView = () => {
      scale = 1;
      if (isFullscreen) {
        const curVw = window.innerWidth || 1280;
        const curVh = window.innerHeight || 800;
        tx = Math.round((curVw - 28 - fsW) / 2);
        ty = Math.round((curVh - 48 - fsH) / 2);
      } else {
        tx = 0;
        ty = 0;
      }
      applyTransform();
    };

    const zoomAt = (factor, clientX, clientY) => {
      const prevScale = scale;
      const nextScale = Math.min(6, Math.max(0.5, prevScale * factor));
      if (Math.abs(nextScale - prevScale) < 1e-4) return;
      const stageRect = stage.getBoundingClientRect();
      const cx =
        typeof clientX === 'number' ? clientX - stageRect.left : (stageRect.width || stageW) / 2;
      const cy =
        typeof clientY === 'number' ? clientY - stageRect.top : (stageRect.height || stageH) / 2;
      const ratio = nextScale / prevScale;
      tx = cx - (cx - tx) * ratio;
      ty = cy - (cy - ty) * ratio;
      scale = nextScale;
      applyTransform();
    };

    const setFullscreen = (nextFs) => {
      isFullscreen = Boolean(nextFs);
      if (isFullscreen) {
        floatingComparePopover.classList.add('lt-img-compare-fullscreen');
        floatingComparePopover.style.left = '';
        floatingComparePopover.style.top = '';
        const curVw = window.innerWidth || 1280;
        const curVh = window.innerHeight || 800;
        const fitW = Math.max(320, curVw - 48);
        const fitH = Math.max(240, curVh - 80);
        fsW = fitW;
        fsH = fsW * aspect;
        if (fsH > fitH) {
          fsH = fitH;
          fsW = fsH / aspect;
        }
        stage.style.width = '100%';
        stage.style.height = 'calc(100vh - 48px)';
        bgImg.style.width = `${Math.round(fsW)}px`;
        bgImg.style.height = `${Math.round(fsH)}px`;
        fullBtn.textContent = '退出全屏';
        resetView();
      } else {
        floatingComparePopover.classList.remove('lt-img-compare-fullscreen');
        floatingComparePopover.style.left = `${popLeft}px`;
        floatingComparePopover.style.top = `${popTop}px`;
        stage.style.width = `${Math.round(stageW)}px`;
        stage.style.height = `${Math.round(stageH)}px`;
        bgImg.style.width = `${Math.round(stageW)}px`;
        bgImg.style.height = `${Math.round(stageH)}px`;
        fullBtn.textContent = '全屏';
        resetView();
      }
    };

    const closeComparePopover = () => {
      if (isFullscreen) {
        setFullscreen(false);
      }
      floatingComparePopover.style.display = 'none';
      if (typeof compareCleanup === 'function') {
        compareCleanup();
        compareCleanup = null;
      }
    };

    const onWheel = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomAt(factor, e.clientX, e.clientY);
    };

    const onMouseDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      isDragging = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      dragOriginX = tx;
      dragOriginY = ty;
      stage.classList.add('lt-is-dragging');
    };

    const onMouseMove = (e) => {
      if (!isDragging) return;
      tx = dragOriginX + (e.clientX - dragStartX);
      ty = dragOriginY + (e.clientY - dragStartY);
      applyTransform();
    };

    const onMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      stage.classList.remove('lt-is-dragging');
    };

    const setShowOriginal = (nextOrig) => {
      showOriginal = Boolean(nextOrig);
      bgImg.src = showOriginal ? origUrl : composedUrl;
      compareToggleBtn.textContent = showOriginal ? '看译图' : '对比原图';
    };

    const handleCopyText = async () => {
      const textToCopy = String(data.translatedText || '').trim();
      if (!textToCopy) return;
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(textToCopy);
          copied = true;
        }
      } catch {}
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = textToCopy;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand('copy');
          ta.remove();
        } catch {}
      }
      if (copied) {
        if (copyTimer) clearTimeout(copyTimer);
        copyBtn.textContent = '已复制';
        copyTimer = setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1500);
      }
    };

    const handleDownloadImage = () => {
      const a = document.createElement('a');
      a.href = composedUrl;
      a.download = 'linkedin-translated.jpg';
      document.body.appendChild(a);
      a.click();
      a.remove();
    };

    const onKeyDown = (e) => {
      if (!floatingComparePopover || floatingComparePopover.style.display !== 'block') return;
      if (e.key === 'Escape') {
        if (isFullscreen) {
          setFullscreen(false);
        } else {
          closeComparePopover();
        }
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        const ae = document.activeElement;
        if (
          ae &&
          (ae.tagName === 'INPUT' ||
            ae.tagName === 'TEXTAREA' ||
            ae.tagName === 'SELECT' ||
            ae.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        if (!isPeekingOriginal) {
          isPeekingOriginal = true;
          setShowOriginal(true);
        }
      }
    };

    const onKeyUp = (e) => {
      if ((e.code === 'Space' || e.key === ' ') && isPeekingOriginal) {
        isPeekingOriginal = false;
        setShowOriginal(false);
      }
    };

    compareToggleBtn.addEventListener('click', () => setShowOriginal(!showOriginal));
    copyBtn.addEventListener('click', handleCopyText);
    downloadBtn.addEventListener('click', handleDownloadImage);
    zoomOutBtn.addEventListener('click', () => zoomAt(1 / 1.2));
    zoomInBtn.addEventListener('click', () => zoomAt(1.2));
    zoomLabelBtn.addEventListener('click', resetView);
    fullBtn.addEventListener('click', () => setFullscreen(!isFullscreen));
    closeBtn.addEventListener('click', closeComparePopover);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('mousedown', onMouseDown);
    stage.addEventListener('dblclick', resetView);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    compareCleanup = () => {
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('mousedown', onMouseDown);
      stage.removeEventListener('dblclick', resetView);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      if (copyTimer) clearTimeout(copyTimer);
      stage.classList.remove('lt-is-dragging');
    };

    applyTransform();
  }

  function positionFloatingImgBtn() {
    if (!floatingImgBtn || floatingImgBtn.style.display === 'none') return;
    if (!activeHoverImg || !activeHoverImg.isConnected) {
      floatingImgBtn.style.display = 'none';
      return;
    }
    const r = activeHoverImg.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (r.width === 0 || r.height === 0 || r.bottom < 36 || r.top > vh - 36) {
      floatingImgBtn.style.display = 'none';
      return;
    }
    const top = Math.max(8, Math.min(r.top + 8, r.bottom - 32));
    floatingImgBtn.style.left = `${Math.round(Math.max(8, r.right - 56))}px`;
    floatingImgBtn.style.top = `${Math.round(top)}px`;
  }

  function ensureImageFloatingUI() {
    if (!document.body) return null;
    if (!floatingImgBtn) {
      floatingImgBtn = document.createElement('button');
      floatingImgBtn.type = 'button';
      floatingImgBtn.className = 'lt-img-btn';
      floatingImgBtn.textContent = '译图';
      floatingImgBtn.title = '识别并翻译图片中的文字与图表';

      floatingImgBtn.addEventListener('mouseenter', () => {
        if (hideImgBtnTimer) clearTimeout(hideImgBtnTimer);
      });
      floatingImgBtn.addEventListener('mouseleave', () => {
        hideImgBtnTimer = setTimeout(() => {
          if (floatingImgBtn && !floatingImgBtn.disabled) {
            floatingImgBtn.style.display = 'none';
          }
        }, 250);
      });
      floatingImgBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (activeHoverImg) {
          handleImageTranslateClick(activeHoverImg, e.clientX, e.clientY);
        }
      });
      document.body.appendChild(floatingImgBtn);

      window.addEventListener('scroll', positionFloatingImgBtn, { passive: true, capture: true });
      window.addEventListener('resize', positionFloatingImgBtn, { passive: true });
    }

    if (!floatingImgPopover) {
      floatingImgPopover = document.createElement('div');
      floatingImgPopover.className = 'lt-img-popover';
      document.body.appendChild(floatingImgPopover);

      document.addEventListener('click', (e) => {
        if (
          floatingImgPopover.style.display === 'block' &&
          !floatingImgPopover.contains(e.target) &&
          e.target !== floatingImgBtn
        ) {
          floatingImgPopover.style.display = 'none';
        }
      });
    }

    return { floatingImgBtn, floatingImgPopover };
  }

  function showImagePopover(x, y, title, bodyText, isError = false) {
    const ui = ensureImageFloatingUI();
    if (!ui) return;
    const pop = ui.floatingImgPopover;
    pop.classList.toggle('lt-result-error', isError);
    pop.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'lt-img-popover-header';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lt-img-popover-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      pop.style.display = 'none';
    });
    header.appendChild(titleSpan);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.textContent = bodyText;

    pop.appendChild(header);
    pop.appendChild(body);
    pop.style.display = 'block';

    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const popW = Math.min(340, vw - 24);
    const left = Math.max(12, Math.min(x - popW / 2, vw - popW - 12));
    const top = Math.max(12, Math.min(y + 12, vh - 260));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  async function handleImageTranslateClick(img, clientX, clientY) {
    const ui = ensureImageFloatingUI();
    if (!ui) return;
    const btn = ui.floatingImgBtn;

    const rect = btn.getBoundingClientRect();
    const posX = clientX || rect.left;
    const posY = clientY || rect.bottom;

    btn.disabled = true;
    btn.textContent = '识图中...';

    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.id || !chrome.runtime?.sendMessage) {
        throw new Error('扩展上下文已失效，请刷新当前领英页面（F5）');
      }
      const response = await chrome.runtime.sendMessage({
        type: 'TRANSLATE_IMAGE',
        payload: {
          imageUrl: pickBestImageUrl(img),
          targetLang: currentSettings.targetLang,
          settings: currentSettings
        }
      });
      if (!response || !response.ok) {
        throw new Error(response?.error || '图片翻译失败');
      }

      if (response.result.usedEngine === 'local-ocr-overlay' && Array.isArray(response.result.regions)) {
        renderSideBySideImageOverlay(img, response.result);
      } else {
        showImagePopover(posX, posY, 'Vision AI 识图翻译', response.result.translatedText, false);
      }
    } catch (err) {
      showImagePopover(posX, posY, '识图失败', err.message || '图片翻译失败', true);
    } finally {
      btn.disabled = false;
      btn.textContent = '译图';
    }
  }

  function attachImageTranslator(img) {
    if (!img || img.dataset.ltImgAttached === '1') return;
    if (!isTranslatableContentImage(img)) return;
    img.dataset.ltImgAttached = '1';

    img.addEventListener('mouseenter', () => {
      if (hideImgBtnTimer) clearTimeout(hideImgBtnTimer);
      const ui = ensureImageFloatingUI();
      if (!ui) return;
      activeHoverImg = img;
      ui.floatingImgBtn.textContent = '译图';
      ui.floatingImgBtn.style.display = 'inline-flex';
      positionFloatingImgBtn();
    });

    img.addEventListener('mouseleave', () => {
      hideImgBtnTimer = setTimeout(() => {
        if (floatingImgBtn && !floatingImgBtn.disabled) {
          floatingImgBtn.style.display = 'none';
        }
      }, 250);
    });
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
