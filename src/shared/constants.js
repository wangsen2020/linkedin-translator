(function (root) {
  const APP_VERSION = '0.12.0';

  const DEFAULT_SETTINGS = {
    enabled: true,
    targetLang: 'zh-CN',
    inputTargetLang: 'en',
    engine: 'auto', // 'auto' | 'ollama' | 'google' | 'openai'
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

  const STORAGE_KEYS = {
    SETTINGS: 'lt_settings',
    CACHE: 'lt_translation_cache'
  };

  const exported = {
    APP_VERSION,
    DEFAULT_SETTINGS,
    TARGET_LANGUAGES,
    STORAGE_KEYS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.LTConstants = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
