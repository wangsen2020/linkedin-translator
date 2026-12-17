import '../shared/constants.js';

const DEFAULT_SETTINGS = {
  enabled: true,
  targetLang: 'zh-CN',
  inputTargetLang: 'en',
  engine: 'auto',
  autoTranslateFeed: true,
  autoTranslateChat: true,
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3:8b-local',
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
  els.saveStatus.textContent = '已自动保存 ✓';
  setTimeout(() => {
    els.saveStatus.textContent = '配置自动保存 · 输入框按 Alt+T 翻译';
  }, 1500);
}

async function refreshOllamaModels() {
  const baseUrl = els.ollamaBaseUrl.value.trim() || DEFAULT_SETTINGS.ollamaBaseUrl;
  const currentSelected = els.ollamaModel.value.trim() || DEFAULT_SETTINGS.ollamaModel;
  els.refreshOllamaBtn.disabled = true;
  els.refreshOllamaBtn.textContent = '检测中...';
  els.ollamaStatus.textContent = '正在读取本地 Ollama 模型...';

  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      renderOllamaModelOptions([], currentSelected);
      els.ollamaStatus.textContent = '非扩展环境，保留默认模型配置';
      return;
    }
    const resp = await chrome.runtime.sendMessage({
      type: 'LIST_OLLAMA_MODELS',
      payload: { baseUrl }
    });
    if (!resp?.ok) {
      throw new Error(resp?.error || '连接失败');
    }
    const models = Array.isArray(resp.models) ? resp.models : [];
    if (models.length === 0) {
      renderOllamaModelOptions([], currentSelected);
      els.ollamaStatus.textContent = '已连接 Ollama，但未检测到已安装模型';
      return;
    }
    const chosen = models.includes(currentSelected) ? currentSelected : models[0];
    renderOllamaModelOptions(models, chosen);
    els.ollamaStatus.textContent = `已检测到 ${models.length} 个本地模型 ✓`;
    if (chosen !== currentSelected) {
      await persistSettings();
    }
  } catch (err) {
    renderOllamaModelOptions([], currentSelected);
    els.ollamaStatus.textContent = `未连接本地 Ollama (${err?.message || '请确认服务已启动'})`;
  } finally {
    els.refreshOllamaBtn.disabled = false;
    els.refreshOllamaBtn.textContent = '刷新';
  }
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
    els.saveStatus.textContent = '翻译缓存已清空 ✓';
    setTimeout(() => {
      els.saveStatus.textContent = '配置自动保存 · 输入框按 Alt+T 翻译';
    }, 1500);
  });
}

initPopup();
