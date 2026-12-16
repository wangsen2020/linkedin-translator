import '../shared/constants.js';

const DEFAULT_SETTINGS = {
  enabled: true,
  targetLang: 'zh-CN',
  inputTargetLang: 'en',
  engine: 'auto',
  autoTranslateFeed: false,
  autoTranslateChat: true,
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiApiKey: '',
  openaiModel: 'gpt-4o-mini'
};

const TARGET_LANGUAGES = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' }
];

const SETTINGS_KEY = 'lt_settings';
const CACHE_KEY = 'lt_translation_cache';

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

function toggleOpenAIBox() {
  els.openaiBox.hidden = els.engineSelect.value !== 'openai';
}

function readForm() {
  return {
    enabled: els.enabledToggle.checked,
    targetLang: els.targetLang.value,
    inputTargetLang: els.inputTargetLang.value,
    engine: els.engineSelect.value,
    autoTranslateChat: els.autoTranslateChat.checked,
    autoTranslateFeed: els.autoTranslateFeed.checked,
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
  els.openaiBaseUrl.value = settings.openaiBaseUrl || DEFAULT_SETTINGS.openaiBaseUrl;
  els.openaiApiKey.value = settings.openaiApiKey || '';
  els.openaiModel.value = settings.openaiModel || DEFAULT_SETTINGS.openaiModel;
  toggleOpenAIBox();
}

async function persistSettings() {
  const next = readForm();
  if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
    await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
  }
  els.saveStatus.textContent = '已自动保存 ✓';
  setTimeout(() => {
    els.saveStatus.textContent = '配置自动保存 · 输入框按 Alt+T 翻译';
  }, 1500);
}

async function initPopup() {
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

  [
    els.enabledToggle,
    els.targetLang,
    els.inputTargetLang,
    els.engineSelect,
    els.autoTranslateChat,
    els.autoTranslateFeed
  ].forEach((el) => {
    el.addEventListener('change', () => {
      toggleOpenAIBox();
      persistSettings();
    });
  });

  [els.openaiBaseUrl, els.openaiApiKey, els.openaiModel].forEach((el) => {
    el.addEventListener('change', persistSettings);
    el.addEventListener('blur', persistSettings);
  });

  els.clearCacheBtn.addEventListener('click', async () => {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.remove(CACHE_KEY);
    }
    els.saveStatus.textContent = '翻译缓存已清空 ✓';
    setTimeout(() => {
      els.saveStatus.textContent = '配置自动保存 · 输入框按 Alt+T 翻译';
    }, 1500);
  });
}

initPopup();
