import { normalizeAllCapsForTranslation } from '../offscreen/text-layout.js';

const REQUEST_TIMEOUT_MS = 15000;
const OLLAMA_TIMEOUT_MS = 45000;
const OLLAMA_TAGS_TIMEOUT_MS = 4000;

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function stripThinkingTags(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function rankOllamaModel(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'qwen3:8b-local') return 0;
  if (n.startsWith('qwen') && !n.includes('xfollower') && !n.includes('-vl')) return 1;
  if (n.startsWith('qwen') && !n.includes('xfollower')) return 2;
  if (n.startsWith('qwen')) return 3;
  return 4;
}

/**
 * List installed local Ollama models sorted with general Qwen models first.
 */
export async function listOllamaModels(baseUrl = 'http://127.0.0.1:11434') {
  const cleanBase = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${cleanBase}/api/tags`, {}, OLLAMA_TAGS_TIMEOUT_MS);
  if (!res.ok) {
    throw new Error(`Ollama 服务响应异常 HTTP ${res.status}`);
  }
  const data = await res.json();
  const models = Array.isArray(data?.models)
    ? data.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean)
    : [];
  return models.slice().sort((a, b) => rankOllamaModel(a) - rankOllamaModel(b) || a.localeCompare(b));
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

/**
 * Translate text locally via Ollama /api/chat (Qwen with think: false).
 */
export async function translateWithOllama(text, targetLang, settings = {}) {
  const baseUrl = String(settings.ollamaBaseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const model = String(settings.ollamaModel || 'qwen3:8b-local').trim();
  const lang = targetLang || 'zh-CN';

  const systemPrompt =
    `You are a professional LinkedIn translator. Translate the user text naturally, fluently, and idiomatically into ${lang}. ` +
    'Preserve line breaks, hashtags, @mentions, and URLs. Handle company, brand, and product names accurately: ' +
    'keep recognizable international brands intact or use their established local names (e.g. PwC -> 普华永道, Ogilvy -> 奥美; preserve Bel, Kimi, DigiAlps, LinkedIn) instead of awkward literal translations. ' +
    'Return ONLY the translated text without explanations or surrounding quotes.';

  const res = await fetchWithTimeout(
    `${baseUrl}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        keep_alive: '15m',
        options: { temperature: 0.15 },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: text }
        ]
      })
    },
    OLLAMA_TIMEOUT_MS
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const hint = res.status === 403 ? '（请检查 OLLAMA_ORIGINS 是否允许扩展访问）' : '';
    throw new Error(`Ollama HTTP ${res.status}${hint}: ${errText.slice(0, 120)}`);
  }

  const data = await res.json();
  const cleaned = stripThinkingTags(data?.message?.content);
  if (!cleaned) {
    throw new Error('Empty Ollama translation response');
  }

  return {
    translatedText: cleaned,
    detectedLang: '',
    usedEngine: 'ollama'
  };
}

/**
 * Batch-translate OCR image regions via Ollama structured JSON output, with sequential per-item fallback.
 */
export async function translateRegionsWithOllama(texts, targetLang, settings = {}) {
  const list = Array.isArray(texts) ? texts : [];
  if (list.length === 0) return [];
  if (list.length === 1) {
    const single = await translateWithOllama(list[0], targetLang, settings);
    return [single.translatedText];
  }

  const baseUrl = String(settings.ollamaBaseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const model = String(settings.ollamaModel || 'qwen3:8b-local').trim();
  const lang = targetLang || 'zh-CN';

  const systemPrompt =
    `You translate OCR text regions extracted from a LinkedIn image into ${lang}. ` +
    'Given JSON {"items": [...]}, return strictly a JSON object {"translations": [...]} with the EXACT same length ' +
    `(${list.length}) and order. Keep phrasing concise so translated text fits compact boxes, translate slogans idiomatically, ` +
    'and handle company/brand/product names naturally (keep brand tokens or use standard localized names like PwC -> 普华永道).';

  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/chat`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          format: 'json',
          keep_alive: '15m',
          options: { temperature: 0.1 },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify({ items: list }) }
          ]
        })
      },
      OLLAMA_TIMEOUT_MS
    );

    if (res.ok) {
      const data = await res.json();
      const raw = stripThinkingTags(data?.message?.content);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.translations) && parsed.translations.length === list.length) {
        return parsed.translations.map((item, idx) => {
          const val = String(item ?? '').trim();
          return val || list[idx];
        });
      }
    }
  } catch {
    // Fall back to sequential per-item translation below
  }

  const results = [];
  for (let i = 0; i < list.length; i += 1) {
    const res = await translateWithOllama(list[i], targetLang, settings);
    results.push(res.translatedText);
  }
  return results;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchImageAsDataUrl(imageUrl) {
  const imgRes = await fetchWithTimeout(imageUrl);
  if (!imgRes.ok) {
    throw new Error(`图片读取失败 HTTP ${imgRes.status}`);
  }
  const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
  const buf = await imgRes.arrayBuffer();
  return `data:${contentType};base64,${arrayBufferToBase64(buf)}`;
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('src/offscreen/offscreen.html');
  if (typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  }
  await chrome.offscreen.createDocument({
    url: 'src/offscreen/offscreen.html',
    reasons: ['WORKERS'],
    justification: 'Run local Tesseract.js OCR worker for LinkedIn image translation'
  });
  await new Promise((r) => setTimeout(r, 150));
}

const IMAGE_CACHE_MAX = 30;
const imageTranslationCache = new Map();

export function clearImageTranslationCache() {
  imageTranslationCache.clear();
}

/**
 * Extract text regions locally via PP-OCRv4 / Tesseract in offscreen document, then batch-translate.
 */
export async function translateImageLocalOCR(imageUrl, targetLang, settings = {}) {
  const engineKey =
    settings.engine === 'ollama'
      ? `ollama:${settings.ollamaModel || 'qwen3:8b-local'}`
      : settings.engine || 'auto';
  const cacheKey = `${imageUrl}|${targetLang}|${engineKey}`;
  if (imageTranslationCache.has(cacheKey)) {
    const cached = imageTranslationCache.get(cacheKey);
    imageTranslationCache.delete(cacheKey);
    imageTranslationCache.set(cacheKey, cached);
    return { ...cached, fromCache: true };
  }

  const dataUrl = await fetchImageAsDataUrl(imageUrl);
  await ensureOffscreenDocument();
  const ocrRes = await chrome.runtime.sendMessage({
    type: 'OCR_IMAGE',
    payload: { dataUrl }
  });
  if (!ocrRes || !ocrRes.ok || !Array.isArray(ocrRes.regions) || ocrRes.regions.length === 0) {
    throw new Error(ocrRes?.error || '本地 OCR 未识别到清晰文字');
  }

  const normalizedInputs = ocrRes.regions.map((r) => normalizeAllCapsForTranslation(r.text));
  const useOllama = settings.engine === 'ollama';
  const useOpenAI = !useOllama && settings.engine === 'openai' && Boolean(settings.openaiApiKey);
  const translationEngine = useOllama ? 'ollama' : useOpenAI ? 'openai' : 'google';

  let translatedRegions;
  if (useOllama) {
    const translatedList = await translateRegionsWithOllama(normalizedInputs, targetLang, settings);
    translatedRegions = ocrRes.regions.map((r, i) => ({
      ...r,
      translatedText: String(translatedList[i] || r.text).trim()
    }));
  } else {
    const translateFn = (txt) =>
      useOpenAI ? translateWithOpenAI(txt, targetLang, settings) : translateWithGoogle(txt, targetLang);

    const joined = normalizedInputs.join('\n');
    const batchRes = await translateFn(joined);
    const splitLines = String(batchRes.translatedText || '').split('\n');

    if (splitLines.length === ocrRes.regions.length) {
      translatedRegions = ocrRes.regions.map((r, i) => ({
        ...r,
        translatedText: splitLines[i].trim()
      }));
    } else {
      translatedRegions = await Promise.all(
        ocrRes.regions.map(async (r, i) => {
          const res = await translateFn(normalizedInputs[i]);
          return { ...r, translatedText: res.translatedText };
        })
      );
    }
  }

  const composeRes = await chrome.runtime.sendMessage({
    type: 'COMPOSE_IMAGE',
    payload: {
      cleanedDataUrl: ocrRes.cleanedDataUrl,
      regions: translatedRegions
    }
  });
  if (!composeRes || !composeRes.ok || !composeRes.composedDataUrl) {
    throw new Error(composeRes?.error || '图片合成失败');
  }

  const finalResult = {
    usedEngine: 'local-ocr-overlay',
    translationEngine,
    ocrEngine: ocrRes.ocrEngine || 'tesseract',
    imageWidth: ocrRes.imageWidth,
    imageHeight: ocrRes.imageHeight,
    cleanedDataUrl: ocrRes.cleanedDataUrl || '',
    composedDataUrl: composeRes.composedDataUrl,
    regions: translatedRegions,
    translatedText: translatedRegions.map((r) => r.translatedText).join('\n'),
    fromCache: false
  };

  if (imageTranslationCache.size >= IMAGE_CACHE_MAX) {
    const oldestKey = imageTranslationCache.keys().next().value;
    if (oldestKey !== undefined) imageTranslationCache.delete(oldestKey);
  }
  imageTranslationCache.set(cacheKey, finalResult);

  return finalResult;
}

/**
 * Fetch an image in background (bypassing page CORS) and translate it via Vision LLM.
 */
export async function translateImageWithVision(imageUrl, targetLang, settings) {
  const baseUrl = String(settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiKey = String(settings.openaiApiKey || '').trim();
  const model = String(settings.openaiModel || 'gpt-4o-mini').trim();

  if (!apiKey && !baseUrl.includes('localhost') && !baseUrl.includes('127.0.0.1')) {
    throw new Error('请先在插件弹窗填写支持视觉的 AI API Key（如 gpt-4o-mini / gemini-2.5-flash）');
  }

  const dataUrl = await fetchImageAsDataUrl(imageUrl);

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const prompt =
    `请识别这张领英图片中的所有文字与图表要点，并自然准确地翻译成 ${targetLang}。` +
    '按清晰的分点或结构化格式输出，仅返回译文内容，不要多余寒暄。';

  const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ]
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Vision HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Empty Vision translation response');
  }

  return {
    translatedText: content.trim(),
    usedEngine: 'vision-llm'
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === 'LIST_OLLAMA_MODELS') {
      listOllamaModels(message.payload?.baseUrl)
        .then((models) => sendResponse({ ok: true, models }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || '无法连接本地 Ollama' }));
      return true;
    }

    if (message.type === 'CLEAR_IMAGE_CACHE') {
      clearImageTranslationCache();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'TRANSLATE_IMAGE') {
      (async () => {
        const { imageUrl, targetLang, settings } = message.payload || {};
        if (!imageUrl) {
          sendResponse({ ok: false, error: 'Missing imageUrl' });
          return;
        }
        const useVision = settings?.engine === 'openai' && Boolean(String(settings?.openaiApiKey || '').trim());
        const result = useVision
          ? await translateImageWithVision(imageUrl, targetLang || 'zh-CN', settings || {})
          : await translateImageLocalOCR(imageUrl, targetLang || 'zh-CN', settings || {});
        sendResponse({ ok: true, result });
      })().catch((err) => {
        sendResponse({ ok: false, error: err?.message || 'Image translation failed' });
      });
      return true;
    }

    if (message.type !== 'TRANSLATE_TEXT') {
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

      if (engine === 'ollama') {
        try {
          const result = await translateWithOllama(text, targetLang, settings || {});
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
