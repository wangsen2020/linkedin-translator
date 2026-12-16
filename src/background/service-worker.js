const REQUEST_TIMEOUT_MS = 15000;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Translate text via Google Translate public endpoint.
 */
export async function translateWithGoogle(text, targetLang) {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: targetLang || 'zh-CN',
    dt: 't',
    q: text
  });
  const url = `https://translate.googleapis.com/translate_a/single?${params.toString()}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    throw new Error(`Google Translate HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Unexpected Google Translate response');
  }
  const translatedText = data[0].map((part) => (part && part[0] ? part[0] : '')).join('');
  const detectedLang = typeof data[2] === 'string' ? data[2] : '';
  return {
    translatedText,
    detectedLang,
    usedEngine: 'google'
  };
}

/**
 * Translate text via OpenAI-compatible Chat Completions endpoint.
 */
export async function translateWithOpenAI(text, targetLang, settings) {
  const baseUrl = String(settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiKey = String(settings.openaiApiKey || '').trim();
  const model = String(settings.openaiModel || 'gpt-4o-mini').trim();

  if (!apiKey && !baseUrl.includes('localhost') && !baseUrl.includes('127.0.0.1')) {
    throw new Error('Missing OpenAI API Key');
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const systemPrompt =
    `You are a professional LinkedIn translator. Translate the user text naturally and accurately into ${targetLang}. ` +
    'Preserve line breaks, hashtags, @mentions, and URLs. Return ONLY the translated text without explanations.';

  const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text }
      ]
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Empty LLM translation response');
  }

  return {
    translatedText: content.trim(),
    detectedLang: '',
    usedEngine: 'openai'
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'TRANSLATE_TEXT') {
      return false;
    }

    (async () => {
      const { text, targetLang, engine, settings } = message.payload || {};
      if (!text || !String(text).trim()) {
        sendResponse({ ok: false, error: 'Empty text' });
        return;
      }

      if (engine === 'openai') {
        try {
          const result = await translateWithOpenAI(text, targetLang, settings || {});
          sendResponse({ ok: true, result });
          return;
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
          return;
        }
      }

      const result = await translateWithGoogle(text, targetLang);
      sendResponse({ ok: true, result });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'Translation failed' });
    });

    return true;
  });
}
