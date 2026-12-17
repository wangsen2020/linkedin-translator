import '../shared/constants.js';
import '../shared/i18n.js';

const { DEFAULT_SETTINGS, TARGET_LANGUAGES, STORAGE_KEYS } = globalThis.LTConstants;
const { t, localize, uiLang } = globalThis.LTI18n;

const SETTINGS_KEY = STORAGE_KEYS.SETTINGS;
const CACHE_KEY = STORAGE_KEYS.CACHE;

const els = {
  enabledToggle: document.getElementById('enabledToggle'),
  targetLang: document.getElementById('targetLang'),
  inputTargetLang: document.getElementById('inputTargetLang'),
  engineSelect: document.getElementById('engineSelect'),
  autoTranslateChat: document.getElementById('autoTranslateChat'),
  autoTranslateFeed: document.getElementById('autoTranslateFeed'),
  openaiBox: document.getElementById('openaiBox'),
  openaiBaseUrl: document.getElementById('openaiBaseUrl'),
  openaiApiKey: document.getElementById('openaiApiKey'),
  openaiModel: document.getElementById('openaiModel'),
  ollamaBox: document.getElementById('ollamaBox'),
  ollamaBaseUrl: document.getElementById('ollamaBaseUrl'),
  ollamaModel: document.getElementById('ollamaModel'),
  refreshOllamaBtn: document.getElementById('refreshOllamaBtn'),
  ollamaStatus: document.getElementById('ollamaStatus'),
  saveStatus: document.getElementById('saveStatus'),
  clearCacheBtn: document.getElementById('clearCacheBtn'),
  ltVersion: document.getElementById('ltVersion')
};

function populateLanguages(selectEl) {
  selectEl.innerHTML = '';
  TARGET_LANGUAGES.forEach((lang) => {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = `${lang.label} (${lang.code})`;
    selectEl.appendChild(opt);
  });
}

function renderOllamaModelOptions(models, preferred) {
  const unique = [];
  const seen = new Set();
  const pushUnique = (m) => {
    const v = String(m || '').trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    unique.push(v);
  };
  (models || []).forEach(pushUnique);
  pushUnique(preferred);
  if (unique.length === 0) pushUnique(DEFAULT_SETTINGS.ollamaModel);

  els.ollamaModel.innerHTML = '';
  unique.forEach((name) => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    els.ollamaModel.appendChild(opt);
  });
  els.ollamaModel.value = unique.includes(preferred) ? preferred : unique[0];
}

function toggleEngineBoxes() {
  els.openaiBox.hidden = els.engineSelect.value !== 'openai';
  els.ollamaBox.hidden = els.engineSelect.value !== 'ollama';
}

function readForm() {
  return {
    enabled: els.enabledToggle.checked,
    targetLang: els.targetLang.value,
    inputTargetLang: els.inputTargetLang.value,
    engine: els.engineSelect.value,
    autoTranslateChat: els.autoTranslateChat.checked,
    autoTranslateFeed: els.autoTranslateFeed.checked,
    ollamaBaseUrl: els.ollamaBaseUrl.value.trim() || DEFAULT_SETTINGS.ollamaBaseUrl,
    ollamaModel: els.ollamaModel.value.trim() || DEFAULT_SETTINGS.ollamaModel,
    openaiBaseUrl: els.openaiBaseUrl.value.trim() || DEFAULT_SETTINGS.openaiBaseUrl,
    openaiApiKey: els.openaiApiKey.value.trim(),
    openaiModel: els.openaiModel.value.trim() || DEFAULT_SETTINGS.openaiModel
  };
}

function applyForm(settings) {
  els.enabledToggle.checked = Boolean(settings.enabled);
  els.targetLang.value = settings.targetLang || DEFAULT_SETTINGS.targetLang;
  els.inputTargetLang.value = settings.inputTargetLang || DEFAULT_SETTINGS.inputTargetLang;
  els.engineSelect.value = settings.engine || DEFAULT_SETTINGS.engine;
  els.autoTranslateChat.checked = Boolean(settings.autoTranslateChat);
  els.autoTranslateFeed.checked = Boolean(settings.autoTranslateFeed);
  els.ollamaBaseUrl.value = settings.ollamaBaseUrl || DEFAULT_SETTINGS.ollamaBaseUrl;
  renderOllamaModelOptions([], settings.ollamaModel || DEFAULT_SETTINGS.ollamaModel);
  els.openaiBaseUrl.value = settings.openaiBaseUrl || DEFAULT_SETTINGS.openaiBaseUrl;
  els.openaiApiKey.value = settings.openaiApiKey || '';
  els.openaiModel.value = settings.openaiModel || DEFAULT_SETTINGS.openaiModel;
  toggleEngineBoxes();
}

async function persistSettings() {
  const next = readForm();
  if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
    await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
  }
  els.saveStatus.textContent = `${t('popupSaved')} ✓`;
  setTimeout(() => {
    els.saveStatus.textContent = t('popupStatusIdle');
  }, 1500);
}

async function refreshOllamaModels() {
  const baseUrl = els.ollamaBaseUrl.value.trim() || DEFAULT_SETTINGS.ollamaBaseUrl;
  const currentSelected = els.ollamaModel.value.trim() || DEFAULT_SETTINGS.ollamaModel;
  const iconSvg = els.refreshOllamaBtn.querySelector('svg');
  els.refreshOllamaBtn.disabled = true;
  if (iconSvg) iconSvg.classList.add('lt-icon-spin');
  els.ollamaStatus.textContent = t('popupOllamaScanning');

  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      renderOllamaModelOptions([], currentSelected);
      els.ollamaStatus.textContent = t('popupOllamaNonExt');
      return;
    }
    const resp = await chrome.runtime.sendMessage({
      type: 'LIST_OLLAMA_MODELS',
      payload: { baseUrl }
    });
    if (!resp?.ok) {
      throw new Error(resp?.error || t('popupOllamaConnectFail'));
    }
    const models = Array.isArray(resp.models) ? resp.models : [];
    if (models.length === 0) {
      renderOllamaModelOptions([], currentSelected);
      els.ollamaStatus.textContent = t('popupOllamaEmpty');
      return;
    }
    const chosen = models.includes(currentSelected) ? currentSelected : models[0];
    renderOllamaModelOptions(models, chosen);
    els.ollamaStatus.textContent = `${t('popupOllamaFound', models.length)} ✓`;
    if (chosen !== currentSelected) {
      await persistSettings();
    }
  } catch (err) {
    renderOllamaModelOptions([], currentSelected);
    els.ollamaStatus.textContent = t('popupOllamaError', err?.message || t('popupOllamaFallbackReason'));
  } finally {
    els.refreshOllamaBtn.disabled = false;
    if (iconSvg) iconSvg.classList.remove('lt-icon-spin');
  }
}

async function initPopup() {
  document.documentElement.lang = uiLang();
  localize(document);

  populateLanguages(els.targetLang);
  populateLanguages(els.inputTargetLang);

  if (typeof chrome !== 'undefined' && chrome.runtime?.getManifest) {
    els.ltVersion.textContent = `v${chrome.runtime.getManifest().version}`;
  }

  let saved = {};
  if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
    const res = await chrome.storage.sync.get(SETTINGS_KEY);
    saved = res[SETTINGS_KEY] || {};
  }
  applyForm({ ...DEFAULT_SETTINGS, ...saved });

  if (els.engineSelect.value === 'ollama') {
    refreshOllamaModels();
  }

  [
    els.enabledToggle,
    els.targetLang,
    els.inputTargetLang,
    els.engineSelect,
    els.autoTranslateChat,
    els.autoTranslateFeed,
    els.ollamaModel
  ].forEach((el) => {
    el.addEventListener('change', () => {
      toggleEngineBoxes();
      persistSettings();
      if (el === els.engineSelect && els.engineSelect.value === 'ollama') {
        refreshOllamaModels();
      }
    });
  });

  [els.openaiBaseUrl, els.openaiApiKey, els.openaiModel].forEach((el) => {
    el.addEventListener('change', persistSettings);
    el.addEventListener('blur', persistSettings);
  });

  [els.ollamaBaseUrl].forEach((el) => {
    el.addEventListener('change', () => {
      persistSettings();
      if (els.engineSelect.value === 'ollama') {
        refreshOllamaModels();
      }
    });
    el.addEventListener('blur', persistSettings);
  });

  els.refreshOllamaBtn.addEventListener('click', refreshOllamaModels);

  els.clearCacheBtn.addEventListener('click', async () => {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.remove(CACHE_KEY);
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'CLEAR_IMAGE_CACHE' }).catch(() => {});
    }
    els.saveStatus.textContent = `${t('popupCacheCleared')} ✓`;
    setTimeout(() => {
      els.saveStatus.textContent = t('popupStatusIdle');
    }, 1500);
  });
}

initPopup();
