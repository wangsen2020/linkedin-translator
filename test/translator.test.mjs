import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cache = require('../src/shared/cache.js');
const localAI = require('../src/shared/local-ai.js');
import {
  translateWithGoogle,
  translateWithOpenAI,
  translateWithOllama,
  translateRegionsWithOllama,
  listOllamaModels,
  translateImageWithVision,
  translateImageLocalOCR,
  clearImageTranslationCache
} from '../src/background/service-worker.js';
import {
  wrapText,
  balanceWrapLines,
  fitTextInBox,
  splitLineByGaps,
  computeOcrScale,
  scaleBlocks,
  filterNoiseWords,
  computeMatchedFontSize,
  normalizePaddleOcrRegions,
  inferRegionAlignments,
  isLikelyCodeLine,
  postProcessOcrText,
  formatTranslatedChinese,
  mergeParagraphRegions,
  mergeSameLineRegions,
  computeOrientedBoxFromPolygon,
  isLikelyLogoOrBrandText,
  extractProperNounBrands,
  hasAlignedTextSibling,
  normalizeAllCapsForTranslation
} from '../src/offscreen/text-layout.js';
import { inpaintPatch, inpaintOrientedPatch } from '../src/offscreen/inpaint.js';

describe('Cache & Local AI', () => {
  beforeEach(() => {
    cache.clearMemoryCache();
    clearImageTranslationCache();
  });

  it('stores and retrieves cached translations by engine and targetLang', async () => {
    await cache.setCachedTranslation('google', 'zh-CN', 'Hello LinkedIn', {
      translatedText: '你好领英',
      usedEngine: 'google'
    });
    const hit = await cache.getCachedTranslation('google', 'zh-CN', 'Hello LinkedIn');
    expect(hit).not.toBeNull();
    expect(hit.translatedText).toBe('你好领英');

    const miss = await cache.getCachedTranslation('openai', 'zh-CN', 'Hello LinkedIn');
    expect(miss).toBeNull();
  });

  it('returns null gracefully when Chrome Translator API is unavailable', async () => {
    const res = await localAI.translateWithChromeLocal('Hello world', 'zh-CN');
    expect(res).toBeNull();
  });

  it('preserves paragraph and bullet line breaks when Chrome Translator collapses newlines', async () => {
    const prevTranslator = globalThis.Translator;
    const prevDetector = globalThis.LanguageDetector;
    const dict = {
      'Para 1.': '第一段。\n',
      'Key benefits:': '主要优势：',
      '- Item A': '- 项目 A',
      '- Item B': '- 项目 B'
    };
    globalThis.LanguageDetector = {
      availability: async () => 'available',
      create: async () => ({
        detect: async () => [{ detectedLanguage: 'en', confidence: 0.99 }]
      })
    };
    globalThis.Translator = {
      availability: async () => 'available',
      create: async () => ({
        translate: async (s) => dict[s] ?? String(s).replace(/\s+/g, ' ')
      })
    };
    try {
      const res = await localAI.translateWithChromeLocal(
        'Para 1.\n\nKey benefits:\n- Item A\n- Item B',
        'zh-CN'
      );
      expect(res).not.toBeNull();
      expect(res.usedEngine).toBe('chrome-local');
      expect(res.translatedText).toBe('第一段。\n\n主要优势：\n- 项目 A\n- 项目 B');
    } finally {
      if (prevTranslator === undefined) delete globalThis.Translator;
      else globalThis.Translator = prevTranslator;
      if (prevDetector === undefined) delete globalThis.LanguageDetector;
      else globalThis.LanguageDetector = prevDetector;
    }
  });
});

describe('Background Translation Engines', () => {
  it('parses Google Translate gtx array response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [[['你好，', 'Hello, '], ['世界', 'world']], null, 'en']
    });
    vi.stubGlobal('fetch', mockFetch);

    const res = await translateWithGoogle('Hello, world', 'zh-CN');
    expect(res.translatedText).toBe('你好，世界');
    expect(res.detectedLang).toBe('en');
    expect(res.usedEngine).toBe('google');
    vi.unstubAllGlobals();
  });

  it('calls OpenAI-compatible chat completions endpoint', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Looking forward to connecting!' } }]
      })
    });
    vi.stubGlobal('fetch', mockFetch);

    const res = await translateWithOpenAI('期待与您建立联系！', 'en', {
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiApiKey: 'test-key',
      openaiModel: 'gpt-4o-mini'
    });
    expect(res.translatedText).toBe('Looking forward to connecting!');
    expect(res.usedEngine).toBe('openai');
    vi.unstubAllGlobals();
  });

  it('fetches image and sends Vision multimodal payload', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '1. 销售漏斗阶段\n2. 评论“SALES”获取资料' } }]
        })
      });
    vi.stubGlobal('fetch', mockFetch);

    const res = await translateImageWithVision(
      'https://media.licdn.com/dms/image/v2/demo.png',
      'zh-CN',
      {
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiApiKey: 'test-key',
        openaiModel: 'gpt-4o-mini'
      }
    );
    expect(res.usedEngine).toBe('vision-llm');
    expect(res.translatedText).toContain('销售漏斗');
    vi.unstubAllGlobals();
  });

  it('runs local OCR via offscreen document and translates extracted text without API key', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([255, 216, 255]).buffer
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [[['普华永道与 Guidewire', 'PwC and Guidewire']], null, 'en']
      });
    vi.stubGlobal('fetch', mockFetch);
    const sendMessageMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        imageWidth: 800,
        imageHeight: 600,
        cleanedDataUrl: 'data:image/jpeg;base64,AAA',
        regions: [
          {
            text: 'PwC and Guidewire',
            bbox: { x0: 40, y0: 100, x1: 420, y1: 160 },
            textColor: 'rgb(0,0,0)'
          }
        ]
      })
      .mockResolvedValueOnce({
        ok: true,
        composedDataUrl: 'data:image/jpeg;base64,BBB'
      });

    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        getContexts: vi.fn().mockResolvedValue([{ documentUrl: 'chrome-extension://test/src/offscreen/offscreen.html' }]),
        sendMessage: sendMessageMock
      },
      offscreen: { createDocument: vi.fn() }
    });

    const res = await translateImageLocalOCR(
      'https://media.licdn.com/dms/image/v2/demo.jpg',
      'zh-CN',
      { engine: 'auto' }
    );
    expect(res.usedEngine).toBe('local-ocr-overlay');
    expect(res.imageWidth).toBe(800);
    expect(res.composedDataUrl).toBe('data:image/jpeg;base64,BBB');
    expect(res.regions[0].translatedText).toBe('普华永道与 Guidewire');
    expect(res.regions[0].bbox).toEqual({ x0: 40, y0: 100, x1: 420, y1: 160 });
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock.mock.calls[1][0].type).toBe('COMPOSE_IMAGE');
    expect(res.fromCache).toBe(false);

    const cachedRes = await translateImageLocalOCR(
      'https://media.licdn.com/dms/image/v2/demo.jpg',
      'zh-CN',
      { engine: 'auto' }
    );
    expect(cachedRes.fromCache).toBe(true);
    expect(cachedRes.composedDataUrl).toBe('data:image/jpeg;base64,BBB');
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it('lists Ollama models prioritizing general Qwen, translates with think:false, and handles structured JSON batches + fallback', async () => {
    // 1) listOllamaModels sorting
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { name: 'llama3.2:latest' },
            { name: 'qwen3:8b-xfollower-v3' },
            { name: 'qwen3:4b-local' },
            { name: 'qwen3:8b-local' }
          ]
        })
      })
    );
    const models = await listOllamaModels('http://127.0.0.1:11434');
    expect(models).toEqual(['qwen3:8b-local', 'qwen3:4b-local', 'qwen3:8b-xfollower-v3', 'llama3.2:latest']);

    // 2) translateWithOllama disables thinking and strips stray <think> tags
    const chatMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        message: { content: '<think>reasoning</think>\n在 Bel 的每一天：招募有使命感企业的人才。' }
      })
    });
    vi.stubGlobal('fetch', chatMock);
    const textRes = await translateWithOllama('Mon quotidien chez Bel', 'zh-CN', {
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3:8b-local'
    });
    expect(textRes.usedEngine).toBe('ollama');
    expect(textRes.translatedText).toBe('在 Bel 的每一天：招募有使命感企业的人才。');
    const reqBody = JSON.parse(chatMock.mock.calls[0][1].body);
    expect(reqBody.think).toBe(false);
    expect(reqBody.stream).toBe(false);

    // 3) translateRegionsWithOllama JSON mode + fallback on mismatched array length
    const batchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify({ translations: ['以善为本', '以乐为源'] }) }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify({ translations: ['只返回了一项'] }) }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: { content: '第一项译文' } })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: { content: '第二项译文' } })
      });
    vi.stubGlobal('fetch', batchMock);

    const exactBatch = await translateRegionsWithOllama(['GUIDED BY GOOD', 'POWERED BY JOY'], 'zh-CN', {
      ollamaModel: 'qwen3:8b-local'
    });
    expect(exactBatch).toEqual(['以善为本', '以乐为源']);
    expect(JSON.parse(batchMock.mock.calls[0][1].body).format).toBe('json');

    const fallbackBatch = await translateRegionsWithOllama(['Item 1', 'Item 2'], 'zh-CN', {
      ollamaModel: 'qwen3:8b-local'
    });
    expect(fallbackBatch).toEqual(['第一项译文', '第二项译文']);

    // 4) translateImageLocalOCR routes to Ollama when engine === 'ollama'
    const imgOcrFetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([255, 216, 255]).buffer
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify({ translations: ['以善为指引', '加入 Bel'] }) }
        })
      });
    vi.stubGlobal('fetch', imgOcrFetchMock);
    const sendMsgMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        ocrEngine: 'paddleocr-v4',
        imageWidth: 800,
        imageHeight: 600,
        cleanedDataUrl: 'data:image/jpeg;base64,AAA',
        regions: [
          { text: 'GUIDED BY GOOD', bbox: { x0: 40, y0: 40, x1: 220, y1: 64 } },
          { text: 'Join Bel', bbox: { x0: 40, y0: 100, x1: 180, y1: 124 } }
        ]
      })
      .mockResolvedValueOnce({
        ok: true,
        composedDataUrl: 'data:image/jpeg;base64,OLLAMA_IMG'
      });
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        getContexts: vi.fn().mockResolvedValue([{ documentUrl: 'chrome-extension://test/src/offscreen/offscreen.html' }]),
        sendMessage: sendMsgMock
      },
      offscreen: { createDocument: vi.fn() }
    });

    const imgRes = await translateImageLocalOCR('https://media.licdn.com/dms/image/v2/bel.jpg', 'zh-CN', {
      engine: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3:8b-local'
    });
    expect(imgRes.translationEngine).toBe('ollama');
    expect(imgRes.regions.map((r) => r.translatedText)).toEqual(['以善为指引', '加入 Bel']);
    vi.unstubAllGlobals();
  });
});

describe('Offscreen Text Layout', () => {
  const fakeMeasure = (s, f) => [...s].length * f;

  it('shrinks font size so text fits inside box width and height', () => {
    const res = fitTextInBox(fakeMeasure, '你好世界你好世界', 80, 20, { maxFont: 18 });
    expect(res.fontSize).toBeLessThanOrEqual(18);
    res.lines.forEach((line) => {
      expect(fakeMeasure(line, res.fontSize)).toBeLessThanOrEqual(80);
    });
  });

  it('clamps to minFont and wraps multi-line for long text in a small box', () => {
    const res = fitTextInBox(fakeMeasure, '这是一段很长的中文翻译文本需要放进小区域内显示', 60, 24, {
      maxFont: 18,
      minFont: 8
    });
    expect(res.fontSize).toBeGreaterThanOrEqual(8);
    expect(res.lines.length).toBeGreaterThan(1);
  });

  it('keeps ASCII tokens intact in wrapText when box is wide enough', () => {
    const lines = wrapText(fakeMeasure, 'Hello Guidewire world', 120, 10);
    expect(lines.some((l) => l.includes('Guidewire'))).toBe(true);
  });

  it('splits wide horizontal gaps into separate regions and keeps tight words together', () => {
    const twoCols = splitLineByGaps(
      [
        { text: '10', bbox: { x0: 10, y0: 100, x1: 35, y1: 120 }, confidence: 90 },
        { text: 'clients', bbox: { x0: 42, y0: 100, x1: 120, y1: 120 }, confidence: 92 },
        { text: 'at', bbox: { x0: 126, y0: 100, x1: 145, y1: 120 }, confidence: 91 },
        { text: '$2,000', bbox: { x0: 152, y0: 100, x1: 200, y1: 120 }, confidence: 88 },
        { text: '9', bbox: { x0: 400, y0: 100, x1: 415, y1: 120 }, confidence: 90 },
        { text: 'clients', bbox: { x0: 422, y0: 100, x1: 500, y1: 120 }, confidence: 91 },
        { text: 'at', bbox: { x0: 506, y0: 100, x1: 525, y1: 120 }, confidence: 89 },
        { text: '$2,200', bbox: { x0: 532, y0: 100, x1: 600, y1: 120 }, confidence: 90 }
      ],
      20
    );
    expect(twoCols.length).toBe(2);
    expect(twoCols[0].text).toBe('10 clients at $2,000');
    expect(twoCols[0].bbox).toEqual({ x0: 10, y0: 100, x1: 200, y1: 120 });
    expect(twoCols[1].text).toBe('9 clients at $2,200');
    expect(twoCols[1].bbox).toEqual({ x0: 400, y0: 100, x1: 600, y1: 120 });

    const oneCol = splitLineByGaps(
      [
        { text: 'All', bbox: { x0: 10, y0: 20, x1: 40, y1: 40 }, confidence: 95 },
        { text: 'that', bbox: { x0: 48, y0: 20, x1: 90, y1: 40 }, confidence: 94 },
        { text: 'fear.', bbox: { x0: 98, y0: 20, x1: 150, y1: 40 }, confidence: 93 }
      ],
      20
    );
    expect(oneCol.length).toBe(1);
    expect(oneCol[0].text).toBe('All that fear.');
    expect(oneCol[0].medianWordHeight).toBe(20);
  });

  it('computes OCR scale factor, scales blocks back, filters noise words, and matches glyph font size', () => {
    expect(computeOcrScale(400, 400)).toBe(3);
    expect(computeOcrScale(800, 600)).toBe(2);
    expect(computeOcrScale(1400, 900)).toBe(1);

    const scaled = scaleBlocks(
      [
        {
          bbox: { x0: 30, y0: 60, x1: 300, y1: 120 },
          paragraphs: [
            {
              bbox: { x0: 30, y0: 60, x1: 300, y1: 120 },
              lines: [
                {
                  bbox: { x0: 30, y0: 60, x1: 300, y1: 120 },
                  words: [{ text: 'Hello', bbox: { x0: 30, y0: 60, x1: 150, y1: 120 }, confidence: 92 }]
                }
              ]
            }
          ]
        }
      ],
      3
    );
    expect(scaled[0].bbox).toEqual({ x0: 10, y0: 20, x1: 100, y1: 40 });
    expect(scaled[0].paragraphs[0].lines[0].words[0].bbox).toEqual({ x0: 10, y0: 20, x1: 50, y1: 40 });

    const filtered = filterNoiseWords([
      { text: 'Proud', bbox: { x0: 10, y0: 10, x1: 60, y1: 30 }, confidence: 94 },
      { text: 'to', bbox: { x0: 66, y0: 12, x1: 86, y1: 30 }, confidence: 91 },
      { text: 'J', bbox: { x0: 95, y0: 10, x1: 105, y1: 30 }, confidence: 48 },
      { text: '|', bbox: { x0: 110, y0: 2, x1: 115, y1: 80 }, confidence: 82 }
    ]);
    expect(filtered.map((w) => w.text)).toEqual(['Proud', 'to']);

    const matched = computeMatchedFontSize({ inkHeight: 20, medianWordHeight: 22, bboxH: 24 });
    expect(matched).toBe(18);
    expect(
      computeMatchedFontSize({
        inkHeight: 36,
        coreHeight: 21,
        medianWordHeight: 42,
        bboxH: 44,
        text: 'Enterprise AI solutions'
      })
    ).toBe(29);
    expect(
      computeMatchedFontSize({
        inkHeight: 22,
        coreHeight: 20,
        medianWordHeight: 26,
        bboxH: 26,
        text: 'YOUR FUTURE IS WAITING'
      })
    ).toBe(21);
    expect(
      computeMatchedFontSize({
        inkHeight: 7,
        coreHeight: 5,
        medianWordHeight: 8,
        bboxH: 8,
        text: 'Agents'
      })
    ).toBe(6);

    const fitted = fitTextInBox(fakeMeasure, '你好世界', 200, 26, {
      preferredFont: 22,
      maxFont: 24
    });
    expect(fitted.fontSize).toBe(22);
  });

  it('normalizes PaddleOCR polygon results and filters numbers, ratings, and low-confidence items', () => {
    const res = normalizePaddleOcrRegions(
      {
        src: [
          {
            text: 'Blazor Data Grid',
            mean: 0.96,
            box: [
              [40, 50],
              [340, 52],
              [340, 120],
              [40, 118]
            ]
          },
          {
            text: '4.5/5',
            mean: 0.99,
            box: [
              [50, 200],
              [110, 200],
              [110, 224],
              [50, 224]
            ]
          },
          {
            text: '$20,000',
            mean: 0.98,
            box: [
              [120, 200],
              [220, 200],
              [220, 230],
              [120, 230]
            ]
          },
          {
            text: 'noise line',
            mean: 0.35,
            box: [
              [10, 10],
              [100, 10],
              [100, 30],
              [10, 30]
            ]
          }
        ]
      },
      800,
      800
    );

    expect(res.length).toBe(1);
    expect(res[0].text).toBe('Blazor Data Grid');
    expect(res[0].confidence).toBeCloseTo(96, 1);
    expect(res[0].bbox).toEqual({ x0: 40, y0: 50, x1: 340, y1: 120 });
    expect(res[0].medianWordHeight).toBe(68);
  });

  it('infers center, right, left, and chart-column alignments accurately', () => {
    const regions = inferRegionAlignments(
      [
        // Single centered headline at imgW=800 (cx=400)
        { bbox: { x0: 300, y0: 30, x1: 500, y1: 70 } },
        // Left-aligned 2-line stack (x0=40 constant)
        { bbox: { x0: 40, y0: 140, x1: 240, y1: 170 } },
        { bbox: { x0: 40, y0: 180, x1: 180, y1: 210 } },
        // Centered 2-line stack (cx=600 constant, left & right vary)
        { bbox: { x0: 520, y0: 140, x1: 680, y1: 170 } },
        { bbox: { x0: 550, y0: 180, x1: 650, y1: 210 } },
        // Chart column label at x=220..360 (not left edge, not center of image)
        { bbox: { x0: 220, y0: 500, x1: 360, y1: 530 } },
        // Right-aligned footer near right edge
        { bbox: { x0: 620, y0: 740, x1: 770, y1: 770 } }
      ],
      800
    );

    expect(regions[0].align).toBe('center');
    expect(regions[1].align).toBe('left');
    expect(regions[2].align).toBe('left');
    expect(regions[1].groupId).toBe(regions[2].groupId);
    expect(regions[3].align).toBe('center');
    expect(regions[4].align).toBe('center');
    expect(regions[3].groupId).toBe(regions[4].groupId);
    expect(regions[5].align).toBe('center');
    expect(regions[6].align).toBe('right');
  });

  it('balances multi-line wraps so trailing lines do not have single-character orphans', () => {
    // At fontSize=10 and boxW=60 (6 chars max per line), 7 chars wraps to [6, 1] naively,
    // whereas balanceWrapLines balances it to [4, 3].
    const balanced = balanceWrapLines(fakeMeasure, '一二三四五六七', 60, 10);
    expect(balanced).toEqual(['一二三四', '五六七']);

    const fitted = fitTextInBox(fakeMeasure, '一二三四五六七', 60, 30, {
      preferredFont: 10,
      maxFont: 10
    });
    expect(fitted.fontSize).toBe(10);
    expect(fitted.lines).toEqual(['一二三四', '五六七']);
  });

  it('detects code lines, cleans OCR Al/AI & CJK spacing, and merges stacked paragraphs', () => {
    expect(isLikelyCodeLine('<SfGrid TValue="OrderData">')).toBe(true);
    expect(isLikelyCodeLine('const handler = () => { return true; };')).toBe(true);
    expect(isLikelyCodeLine('AppState.addEventListener("change")')).toBe(true);
    expect(isLikelyCodeLine('Knows nothing about AI')).toBe(false);

    expect(postProcessOcrText('Reads Al news all day')).toBe('Reads AI news all day');
    expect(postProcessOcrText('Knows nothing about Al')).toBe('Knows nothing about AI');

    expect(formatTranslatedChinese('“ 我们真的完蛋了！ ”')).toBe('“我们真的完蛋了！”');
    expect(formatTranslatedChinese('关于AI和React19的说明')).toBe('关于 AI 和 React19 的说明');

    const merged = mergeParagraphRegions(
      [
        {
          text: 'Knows nothing',
          confidence: 95,
          medianWordHeight: 20,
          bbox: { x0: 40, y0: 400, x1: 200, y1: 422 },
          eraseRects: [{ x0: 40, y0: 400, x1: 200, y1: 422 }]
        },
        {
          text: 'about Al',
          confidence: 92,
          medianWordHeight: 20,
          bbox: { x0: 65, y0: 426, x1: 175, y1: 448 },
          eraseRects: [{ x0: 65, y0: 426, x1: 175, y1: 448 }]
        }
      ],
      800
    );
    expect(merged.length).toBe(1);
    expect(merged[0].text).toBe('Knows nothing about AI');
    expect(merged[0].lineCount).toBe(2);
    expect(merged[0].bbox).toEqual({ x0: 40, y0: 400, x1: 200, y1: 448 });
    expect(merged[0].eraseRects.length).toBe(2);
  });

  it('inpaintPatch seamlessly reconstructs diagonal gradient backgrounds and rejects black border outliers', () => {
    // 1) Diagonal peach gradient (24x16) with black text stroke inside innerRect (4..20, 4..12)
    const w = 24;
    const h = 16;
    const gradData = new Uint8ClampedArray(w * h * 4);
    const expectedRgb = (x, y) => [
      250 - Math.round((x / (w - 1)) * 15),
      210 + Math.round((y / (h - 1)) * 30),
      195 + Math.round((x / (w - 1)) * 20)
    ];

    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        const [r, g, b] = expectedRgb(x, y);
        gradData[idx] = r;
        gradData[idx + 1] = g;
        gradData[idx + 2] = b;
        gradData[idx + 3] = 255;
      }
    }

    // Paint black stroke block at x=10..13, y=7..8
    for (let y = 7; y <= 8; y += 1) {
      for (let x = 10; x <= 13; x += 1) {
        const idx = (y * w + x) * 4;
        gradData[idx] = 15;
        gradData[idx + 1] = 15;
        gradData[idx + 2] = 15;
      }
    }
    const untouchedCorner = [gradData[0], gradData[1], gradData[2]];

    inpaintPatch(gradData, w, h, { x0: 4, y0: 4, x1: 20, y1: 12 }, [242, 225, 205]);

    // Check stroke pixels recovered local gradient accurately (<= 4) and corner untouched
    for (let y = 7; y <= 8; y += 1) {
      for (let x = 10; x <= 13; x += 1) {
        const idx = (y * w + x) * 4;
        const [er, eg, eb] = expectedRgb(x, y);
        expect(Math.abs(gradData[idx] - er)).toBeLessThanOrEqual(4);
        expect(Math.abs(gradData[idx + 1] - eg)).toBeLessThanOrEqual(4);
        expect(Math.abs(gradData[idx + 2] - eb)).toBeLessThanOrEqual(4);
      }
    }
    expect([gradData[0], gradData[1], gradData[2]]).toEqual(untouchedCorner);

    // 2) White background with a solid black chart axis line at y=0..3 right above innerRect (y0=4..12)
    const axisData = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        const isAxis = y <= 3;
        const isText = y >= 6 && y <= 9 && x >= 8 && x <= 15;
        const val = isAxis || isText ? 10 : 254;
        axisData[idx] = val;
        axisData[idx + 1] = val;
        axisData[idx + 2] = val;
        axisData[idx + 3] = 255;
      }
    }

    inpaintPatch(axisData, w, h, { x0: 4, y0: 4, x1: 20, y1: 12 }, [254, 254, 254]);

    for (let y = 6; y <= 9; y += 1) {
      for (let x = 8; x <= 15; x += 1) {
        const idx = (y * w + x) * 4;
        expect(axisData[idx]).toBeGreaterThanOrEqual(250);
        expect(axisData[idx + 1]).toBeGreaterThanOrEqual(250);
        expect(axisData[idx + 2]).toBeGreaterThanOrEqual(250);
      }
    }

    // 3) Multi-color orange-to-blue photo gradient (36x20) with white text strokes inside innerRect (4..32, 4..16)
    const pw = 36;
    const ph = 20;
    const photoData = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y += 1) {
      for (let x = 0; x < pw; x += 1) {
        const idx = (y * pw + x) * 4;
        const isOrangeSide = x < pw / 2;
        photoData[idx] = isOrangeSide ? 220 : 20;
        photoData[idx + 1] = isOrangeSide ? 110 : 120;
        photoData[idx + 2] = isOrangeSide ? 50 : 175;
        photoData[idx + 3] = 255;
      }
    }
    // Paint white strokes across both halves
    for (let y = 8; y <= 11; y += 1) {
      for (let x = 7; x <= 12; x += 1) {
        const idx = (y * pw + x) * 4;
        photoData[idx] = 255;
        photoData[idx + 1] = 255;
        photoData[idx + 2] = 255;
      }
      for (let x = 23; x <= 28; x += 1) {
        const idx = (y * pw + x) * 4;
        photoData[idx] = 255;
        photoData[idx + 1] = 255;
        photoData[idx + 2] = 255;
      }
    }

    inpaintPatch(
      photoData,
      pw,
      ph,
      { x0: 4, y0: 4, x1: 32, y1: 16 },
      [20, 120, 175],
      { isTexturedBg: true, textColorRgb: [255, 255, 255] }
    );

    // Orange half strokes healed with orange glow (no teal block contamination)
    for (let y = 8; y <= 11; y += 1) {
      for (let x = 7; x <= 12; x += 1) {
        const idx = (y * pw + x) * 4;
        expect(photoData[idx]).toBeGreaterThanOrEqual(195);
        expect(photoData[idx + 2]).toBeLessThanOrEqual(75);
      }
      // Blue half strokes healed with blue background
      for (let x = 23; x <= 28; x += 1) {
        const idx = (y * pw + x) * 4;
        expect(photoData[idx]).toBeLessThanOrEqual(45);
        expect(photoData[idx + 2]).toBeGreaterThanOrEqual(155);
      }
    }

    // 4) Black canvas with diagonal green laser stripes ((x - y) mod 7 <= 1) cut by white text stroke
    const sw = 56;
    const sh = 36;
    const waveData = new Uint8ClampedArray(sw * sh * 4);
    const isGreenStripe = (x, y) => {
      const m = (((x - y) % 7) + 7) % 7;
      return m <= 1;
    };
    for (let y = 0; y < sh; y += 1) {
      for (let x = 0; x < sw; x += 1) {
        const idx = (y * sw + x) * 4;
        if (y >= 15 && y <= 20 && x >= 14 && x <= 42) {
          waveData[idx] = 255;
          waveData[idx + 1] = 255;
          waveData[idx + 2] = 255;
        } else if (isGreenStripe(x, y)) {
          waveData[idx] = 40;
          waveData[idx + 1] = 200;
          waveData[idx + 2] = 60;
        } else {
          waveData[idx] = 8;
          waveData[idx + 1] = 10;
          waveData[idx + 2] = 8;
        }
        waveData[idx + 3] = 255;
      }
    }

    inpaintPatch(
      waveData,
      sw,
      sh,
      { x0: 12, y0: 13, x1: 44, y1: 22 },
      [8, 10, 8],
      { isTexturedBg: false, textColorRgb: [255, 255, 255] }
    );

    let stripeHits = 0;
    let stripeTotal = 0;
    let darkGapOk = 0;
    let darkGapTotal = 0;
    for (let y = 16; y <= 19; y += 1) {
      for (let x = 16; x <= 40; x += 1) {
        const idx = (y * sw + x) * 4;
        // White stroke completely gone
        expect(waveData[idx]).toBeLessThanOrEqual(90);
        if (isGreenStripe(x, y)) {
          stripeTotal += 1;
          if (waveData[idx + 1] >= 100) stripeHits += 1;
        } else if ((((x - y) % 7) + 7) % 7 >= 3 && (((x - y) % 7) + 7) % 7 <= 5) {
          darkGapTotal += 1;
          if (waveData[idx + 1] <= 65) darkGapOk += 1;
        }
      }
    }
    expect(stripeHits / Math.max(1, stripeTotal)).toBeGreaterThanOrEqual(0.8);
    expect(darkGapOk / Math.max(1, darkGapTotal)).toBeGreaterThanOrEqual(0.8);
  });

  it('detects subtle head-to-tail tilt angles, guards divider lines, skips corner logos, and runs oriented inpaint', () => {
    // Subtle -2.3 degree tilted card row (200px wide, right end 8px higher than left start)
    const subtleBox = [
      [100, 100],
      [300, 92],
      [300, 108],
      [100, 116]
    ];
    const ob = computeOrientedBoxFromPolygon(subtleBox);
    expect(ob.angle).toBeCloseTo(Math.atan2(-8, 200), 4);
    expect((Math.abs(ob.angle) * 180) / Math.PI).toBeCloseTo(2.29, 1);
    expect(ob.h).toBeCloseTo(16, 1);
    expect(ob.w).toBeCloseTo(Math.hypot(200, -8), 1);

    // Logo / brand detection vs normal corner headings/footers
    expect(isLikelyLogoOrBrandText('DigiAlps', { x0: 660, y0: 20, x1: 770, y1: 55 }, 800, 450)).toBe(true);
    expect(isLikelyLogoOrBrandText('pwc', { x0: 30, y0: 25, x1: 95, y1: 58 }, 800, 800, { hasAdjacentGraphic: true })).toBe(true);
    expect(isLikelyLogoOrBrandText('anzdigital.com', { x0: 620, y0: 410, x1: 770, y1: 430 }, 800, 450)).toBe(true);
    expect(isLikelyLogoOrBrandText('MONEY // PRICES // 17 DEC 2026', { x0: 25, y0: 15, x1: 310, y1: 35 }, 800, 450)).toBe(false);
    expect(isLikelyLogoOrBrandText('Monty Media', { x0: 620, y0: 740, x1: 770, y1: 770 }, 800, 800)).toBe(false);

    // Divider guard prevents merging rows separated by a border while allowing same-cell lines
    const r1 = {
      text: '13 PLANS GO UP',
      confidence: 94,
      angle: ob.angle,
      orientedBox: { cx: 200, cy: 100, w: 180, h: 14, angle: ob.angle },
      bbox: { x0: 110, y0: 90, x1: 290, y1: 110 }
    };
    const r2 = {
      text: 'FROM 12 JAN 2027',
      confidence: 93,
      angle: ob.angle,
      orientedBox: { cx: 200, cy: 118, w: 180, h: 14, angle: ob.angle },
      bbox: { x0: 110, y0: 108, x1: 290, y1: 128 }
    };
    const r3 = {
      text: '3 COMBINED PLANS GO DOWN',
      confidence: 95,
      angle: ob.angle,
      orientedBox: { cx: 200, cy: 142, w: 190, h: 14, angle: ob.angle },
      bbox: { x0: 105, y0: 132, x1: 295, y1: 152 }
    };
    const merged = mergeParagraphRegions([r1, r2, r3], 800, {
      canMerge: (a, b) => !(a.text.includes('FROM 12 JAN') && b.text.includes('3 COMBINED'))
    });
    expect(merged.length).toBe(2);
    expect(merged[0].text).toBe('13 PLANS GO UP FROM 12 JAN 2027');
    expect(merged[0].lineCount).toBe(2);
    expect(Math.abs(merged[0].angle)).toBeGreaterThan(0.03);
    expect(merged[1].text).toBe('3 COMBINED PLANS GO DOWN');

    // Oriented patch inpainting restores rotated background under tilted dark stroke
    const pw = 36;
    const ph = 24;
    const rotData = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y += 1) {
      for (let x = 0; x < pw; x += 1) {
        const idx = (y * pw + x) * 4;
        rotData[idx] = 240;
        rotData[idx + 1] = 235;
        rotData[idx + 2] = 248;
        rotData[idx + 3] = 255;
      }
    }
    const rotOb = { cx: 18, cy: 12, w: 20, h: 8, angle: -0.15 };
    // Place dark foreground pixels both at center AND right on the box edges (testing dilation never fills 0,0,0 black)
    for (let x = 7; x <= 29; x += 1) {
      const edgeIdx = (8 * pw + x) * 4;
      rotData[edgeIdx] = 20;
      rotData[edgeIdx + 1] = 15;
      rotData[edgeIdx + 2] = 25;
    }
    const centerIdx = (12 * pw + 18) * 4;
    rotData[centerIdx] = 20;
    rotData[centerIdx + 1] = 15;
    rotData[centerIdx + 2] = 25;
    inpaintOrientedPatch(rotData, pw, ph, 0, 0, rotOb, 2, [240, 235, 248]);
    expect(rotData[centerIdx]).toBeGreaterThanOrEqual(235);
    expect(rotData[centerIdx + 2]).toBeGreaterThanOrEqual(244);
    for (let y = 5; y <= 19; y += 1) {
      for (let x = 4; x <= 32; x += 1) {
        const idx = (y * pw + x) * 4;
        expect(rotData[idx]).toBeGreaterThanOrEqual(230);
        expect(rotData[idx + 1]).toBeGreaterThanOrEqual(225);
        expect(rotData[idx + 2]).toBeGreaterThanOrEqual(235);
      }
    }
  });

  it('aligns full-width left-margin memo body lines to left while keeping short centered headings centered', () => {
    const regions = inferRegionAlignments(
      [
        // Centered heading ("CHRISTMAS CARDS")
        { bbox: { x0: 270, y0: 90, x1: 530, y1: 118 } },
        // Full-width single-line body paragraph whose midpoint is near imgW/2 (cx = 400)
        { bbox: { x0: 30, y0: 150, x1: 770, y1: 175 } },
        // Full-width body line 2 slightly separated
        { bbox: { x0: 30, y0: 230, x1: 760, y1: 255 } },
        // Right-aligned signature ("David Ogilvy")
        { bbox: { x0: 560, y0: 680, x1: 750, y1: 705 } }
      ],
      800
    );

    expect(regions[0].align).toBe('center');
    expect(regions[1].align).toBe('left');
    expect(regions[2].align).toBe('left');
    expect(regions[3].align).toBe('right');
  });

  it('keeps nearly equal-width left-aligned tilted lines left-aligned, recovers clipped ticker tails, and merges same-line fragments', () => {
    // Two tilted lines of nearly equal width (leftSpread ~ 2px in rotated coords, centerSpread ~ 1px)
    const ang = -0.04;
    const tiltedLines = inferRegionAlignments(
      [
        {
          angle: ang,
          orientedBox: { cx: 600, cy: 250, w: 200, h: 14, angle: ang },
          bbox: { x0: 500, y0: 240, x1: 700, y1: 260 }
        },
        {
          angle: ang,
          orientedBox: { cx: 601, cy: 268, w: 198, h: 14, angle: ang },
          bbox: { x0: 502, y0: 258, x1: 700, y1: 278 }
        }
      ],
      800
    );
    expect(tiltedLines[0].align).toBe('left');
    expect(tiltedLines[1].align).toBe('left');

    // Edge-clipped ticker tail with mean=0.48 and >=3 alnum chars is retained by normalizePaddleOcrRegions
    const norm = normalizePaddleOcrRegions(
      {
        src: [
          {
            text: '// CTV // FLAI',
            mean: 0.48,
            box: [
              [650, 420],
              [795, 418],
              [795, 438],
              [650, 440]
            ]
          }
        ]
      },
      800,
      450
    );
    expect(norm.length).toBe(1);
    expect(norm[0].text).toBe('// CTV // FLAI');

    // Same-line merger combines split ticker fragments while keeping wide two-column labels separate
    const sameLine = mergeSameLineRegions([
      {
        text: 'AS REPORTED // NOT TESTED',
        angle: 0,
        bbox: { x0: 20, y0: 420, x1: 620, y1: 440 },
        orientedBox: { cx: 320, cy: 430, w: 600, h: 20, angle: 0 }
      },
      {
        text: '// CTV // FLAI',
        angle: 0,
        bbox: { x0: 638, y0: 420, x1: 790, y1: 440 },
        orientedBox: { cx: 714, cy: 430, w: 152, h: 20, angle: 0 }
      },
      {
        text: 'Left Col',
        angle: 0,
        bbox: { x0: 50, y0: 300, x1: 150, y1: 320 },
        orientedBox: { cx: 100, cy: 310, w: 100, h: 20, angle: 0 }
      },
      {
        text: 'Right Col',
        angle: 0,
        bbox: { x0: 450, y0: 300, x1: 560, y1: 320 },
        orientedBox: { cx: 505, cy: 310, w: 110, h: 20, angle: 0 }
      }
    ]);
    expect(sameLine.length).toBe(3);
    const mergedTicker = sameLine.find((r) => r.text.includes('AS REPORTED'));
    expect(mergedTicker.text).toBe('AS REPORTED // NOT TESTED // CTV // FLAI');

    // Vertical divider / pill border guard keeps email and pill subject box locked at original positions
    const lockedBoxes = mergeSameLineRegions(
      [
        {
          text: 'Tasktechimp@gmail.com',
          angle: 0,
          bbox: { x0: 140, y0: 410, x1: 350, y1: 432 },
          orientedBox: { cx: 245, cy: 421, w: 210, h: 22, angle: 0 }
        },
        {
          text: 'aso remote writer Skillsdigital4u',
          angle: 0,
          bbox: { x0: 368, y0: 410, x1: 620, y1: 432 },
          orientedBox: { cx: 494, cy: 421, w: 252, h: 22, angle: 0 }
        }
      ],
      { canMergeSameLine: () => false }
    );
    expect(lockedBoxes.length).toBe(2);
    expect(lockedBoxes[0].bbox).toEqual({ x0: 140, y0: 410, x1: 350, y1: 432 });
    expect(lockedBoxes[1].bbox).toEqual({ x0: 368, y0: 410, x1: 620, y1: 432 });
  });

  it('normalizes ALL-CAPS text for translation while preserving short acronyms and mixed case', () => {
    expect(
      normalizeAllCapsForTranslation('CDS SUPERSTORES CYBER INCIDENT // PER THE COMPANY // NOT TESTED')
    ).toBe('CDS superstores cyber incident // per the company // not tested');

    expect(
      normalizeAllCapsForTranslation('PER CDS FAQ AND ITV, READ 17 DEC 2026. BREACH10DEC')
    ).toBe('Per CDS FAQ and ITV, read 17 DEC 2026. BREACH10DEC');

    expect(
      normalizeAllCapsForTranslation('SkillsDigital4u: Read FAQ & David Ogilvy')
    ).toBe('SkillsDigital4u: Read FAQ & David Ogilvy');
  });

  it('keeps single-line right-card rows left-aligned when sharing column x0 with siblings', () => {
    const regions = [
      {
        text: 'Row 1 wrapped',
        lines: [
          { text: 'THE RANGE: NAME, EMAIL AND', bbox: { x0: 510, y0: 180, x1: 710, y1: 196 } },
          { text: 'PHONE NUMBER AFFECTED', bbox: { x0: 510, y0: 202, x1: 690, y1: 218 } }
        ],
        bbox: { x0: 510, y0: 180, x1: 710, y1: 218 }
      },
      {
        text: 'THE RANGE: ORDER AND SOME CARD DETAILS MAY BE AFFECTED',
        lines: [
          { text: 'THE RANGE: ORDER AND SOME CARD', bbox: { x0: 510, y0: 250, x1: 748, y1: 266 } }
        ],
        bbox: { x0: 510, y0: 250, x1: 748, y1: 266 }
      },
      {
        text: 'David Ogilvy',
        lines: [{ text: 'David Ogilvy', bbox: { x0: 620, y0: 440, x1: 760, y1: 460 } }],
        bbox: { x0: 620, y0: 440, x1: 760, y1: 460 }
      }
    ];
    const aligned = inferRegionAlignments(regions, 800);
    expect(aligned[0].align).toBe('left');
    expect(aligned[1].align).toBe('left');
    expect(aligned[2].align).toBe('right');
  });

  it('does not merge sub-headings with smaller body lines directly below', () => {
    const merged = mergeParagraphRegions(
      [
        {
          text: 'Finance',
          confidence: 95,
          medianWordHeight: 12,
          bbox: { x0: 40, y0: 200, x1: 100, y1: 212 },
          eraseRects: [{ x0: 40, y0: 200, x1: 100, y1: 212 }]
        },
        {
          text: '10+ Authoritative Financial Data Sources',
          confidence: 92,
          medianWordHeight: 8,
          bbox: { x0: 40, y0: 216, x1: 190, y1: 224 },
          eraseRects: [{ x0: 40, y0: 216, x1: 190, y1: 224 }]
        }
      ],
      800
    );
    expect(merged.length).toBe(2);
    expect(merged[0].text).toBe('Finance');
    expect(merged[1].text).toBe('10+ Authoritative Financial Data Sources');
  });

  it('merges slightly overlapping horizontal same-line OCR fragments while keeping distinct columns separate', () => {
    const merged = mergeSameLineRegions([
      {
        text: 'Reassess',
        angle: 0.0271,
        orientedBox: { cx: 127.5, cy: 346.75, w: 166.06, h: 23.52, angle: 0.0271 },
        bbox: { x0: 44, y0: 333, x1: 211, y1: 361 }
      },
      {
        text: 'Operating Conditions: Have water quality or system needs changed?',
        angle: 0,
        orientedBox: { cx: 646.5, cy: 349, w: 891, h: 30, angle: 0 },
        bbox: { x0: 201, y0: 334, x1: 1092, y1: 364 }
      },
      {
        text: 'Separate Col',
        angle: 0,
        orientedBox: { cx: 1180, cy: 349, w: 90, h: 28, angle: 0 },
        bbox: { x0: 1135, y0: 335, x1: 1225, y1: 363 }
      }
    ]);
    expect(merged.length).toBe(2);
    expect(merged[0].text).toBe('Reassess Operating Conditions: Have water quality or system needs changed?');
    expect(merged[0].bbox).toEqual({ x0: 44, y0: 333, x1: 1092, y1: 364 });
    expect(merged[1].text).toBe('Separate Col');
  });

  it('filters position-independent stylized logos, body-matched brand nouns, compact badges, and scene noise', () => {
    const properNounBrands = extractProperNounBrands([
      { text: 'Enterprise AI Solutions Built for Your Industry' }, // Title-Case heading: excluded
      { text: 'My little part in our big mission:' },
      { text: 'empowering our people to shape the' },
      { text: 'next chapter of Bel in Asia. Today marks Ogilvy.' }
    ]);
    expect(properNounBrands.has('bel')).toBe(true);
    expect(properNounBrands.has('ogilvy')).toBe(true);
    expect(properNounBrands.has('asia')).toBe(false);
    expect(properNounBrands.has('today')).toBe(false);
    expect(properNounBrands.has('enterprise')).toBe(false);
    expect(properNounBrands.has('solutions')).toBe(false);

    // Position-independent stylized brands anywhere in the image
    const midBox = { x0: 220, y0: 300, x1: 290, y1: 330 };
    expect(isLikelyLogoOrBrandText('GoGo.', midBox, 800, 800)).toBe(true);
    expect(isLikelyLogoOrBrandText('squeeZ', midBox, 800, 800)).toBe(true);
    expect(isLikelyLogoOrBrandText('GoGo squeeZ', midBox, 800, 800)).toBe(true);
    expect(isLikelyLogoOrBrandText('YouTube', midBox, 800, 800)).toBe(true);

    // Proper-noun brand match, compact enclosed badge, and photo scene noise
    expect(isLikelyLogoOrBrandText('bel', { x0: 395, y0: 295, x1: 450, y1: 325 }, 512, 533, { properNounBrands })).toBe(true);
    expect(isLikelyLogoOrBrandText('ACME', midBox, 800, 800, { inCompactBadge: true })).toBe(true);
    expect(isLikelyLogoOrBrandText('9ooa', { x0: 218, y0: 23, x1: 354, y1: 68 }, 512, 533, { isSceneNoise: true })).toBe(true);

    // Translatable banners, buttons, and normal headings remain untouched
    expect(isLikelyLogoOrBrandText('GUIDED BY GOOD', { x0: 357, y0: 355, x1: 483, y1: 380 }, 512, 533)).toBe(false);
    expect(isLikelyLogoOrBrandText('Contact Sales', midBox, 800, 800)).toBe(false);
    expect(isLikelyLogoOrBrandText('Monty Media', midBox, 800, 800)).toBe(false);
    expect(isLikelyLogoOrBrandText('PwC and Guidewire', { x0: 40, y0: 220, x1: 420, y1: 270 }, 800, 800, { properNounBrands })).toBe(false);

    // Aligned siblings distinguish tabular cells outside a badge from isolated emblems
    const cellA = { bbox: { x0: 100, y0: 200, x1: 180, y1: 220 } };
    const cellB = { bbox: { x0: 100, y0: 230, x1: 185, y1: 250 } };
    const isolated = { bbox: { x0: 395, y0: 295, x1: 450, y1: 325 } };
    expect(hasAlignedTextSibling(cellA, [cellA, cellB], { x0: 90, y0: 195, x1: 190, y1: 225 })).toBe(true);
    expect(hasAlignedTextSibling(isolated, [isolated, cellA, cellB], { x0: 375, y0: 265, x1: 470, y1: 355 })).toBe(false);
  });
});

describe('LinkedIn DOM Injection & Popup CSS Rules', () => {
  it('injects translate button on feed post (2026 expandable-text-box & legacy), chat bubble, and composer without duplicating', () => {
    const dom = new JSDOM(`
      <div>
        <p><span data-testid="expandable-text-box">Are your teams ready for skills mastery? O'Reilly provides structured learning paths.</span></p>
      </div>
      <div class="msg-s-event-listitem__message-bubble">
        <p class="msg-s-event-listitem__body">Hi there, let us sync tomorrow.</p>
      </div>
      <div class="msg-form__contenteditable" contenteditable="true" role="textbox">你好，很高兴认识你</div>
    `);
    globalThis.document = dom.window.document;
    globalThis.Event = dom.window.Event;

    const linkedin = require('../src/content/linkedin.js');
    linkedin.setSettingsForTest({
      enabled: true,
      autoTranslateFeed: false,
      autoTranslateChat: false,
      targetLang: 'zh-CN',
      inputTargetLang: 'en'
    });

    expect(linkedin.isLikelyTargetLanguage('今天分享一下最近的工作进展和心得。', 'zh-CN')).toBe(true);
    expect(
      linkedin.isLikelyTargetLanguage(
        'Deploy an AI workforce for 智线云科技(北京)有限公司, built on technology designed to work.',
        'zh-CN'
      )
    ).toBe(false);

    const multilineDom = new JSDOM(
      '<span data-testid="expandable-text-box">Line 1<br><br>Line 2<p>Paragraph 3</p><div>Block 4</div></span>'
    );
    const extracted = linkedin.extractCleanText(
      multilineDom.window.document.querySelector('[data-testid="expandable-text-box"]')
    );
    expect(extracted).toBe('Line 1\n\nLine 2\nParagraph 3\nBlock 4');

    linkedin.scanLinkedInDom(dom.window.document);
    linkedin.scanLinkedInDom(dom.window.document); // second scan must not duplicate

    expect(dom.window.document.querySelectorAll('.lt-action-row').length).toBe(1);
    expect(dom.window.document.querySelectorAll('.lt-composer-btn').length).toBe(1);
    expect(dom.window.document.querySelectorAll('.lt-composer-lang').length).toBe(1);
    expect(dom.window.document.querySelectorAll('.lt-composer-detected').length).toBe(1);
    expect(dom.window.document.querySelectorAll('.lt-composer-preview').length).toBe(1);
    expect(dom.window.document.querySelectorAll('.lt-composer-apply-btn').length).toBe(2);
    expect(
      dom.window.document.querySelector('.msg-s-event-listitem__body').dataset.ltChatAttached
    ).toBe('1');
  });

  it('attaches image translate listener only to large content images without mutating parent layout', () => {
    const dom = new JSDOM(`
      <main>
        <div><img id="avatar" src="https://media.licdn.com/dms/image/v2/profile-displayphoto-shrink_100_100/avatar.jpg" width="48" height="48" /></div>
        <div><img id="post-img" src="https://media.licdn.com/dms/image/v2/D5622AQF/feedshare-shrink_800/post.jpg" width="600" height="400" /></div>
      </main>
    `);
    globalThis.document = dom.window.document;
    const linkedin = require('../src/content/linkedin.js');
    linkedin.setSettingsForTest({ enabled: true });
    linkedin.scanLinkedInDom(dom.window.document);

    expect(dom.window.document.getElementById('avatar').dataset.ltImgAttached).toBeUndefined();
    expect(dom.window.document.getElementById('post-img').dataset.ltImgAttached).toBe('1');
    expect(dom.window.document.querySelectorAll('.lt-img-wrap').length).toBe(0);
  });

  it('enforces no CSS gap and 30px compact control height in popup.css', () => {
    const css = fs.readFileSync(path.resolve('src/popup/popup.css'), 'utf8');
    expect(css).not.toMatch(/\b(row-|column-)?gap\s*:/);
    expect(css).toMatch(/\.lt-control\s*\{[\s\S]*height:\s*30px/);
    expect(css).toMatch(/\.lt-btn\s*\{[\s\S]*height:\s*30px/);
  });

  it('places .lt-action-row outside enclosing flex-row <a> repost cards and renders SVG icon+tip buttons', () => {
    const dom = new JSDOM(`
      <div id="feed-col" style="display:flex;flex-direction:column;width:550px">
        <a id="repost-link" href="https://example.com" style="display:flex;flex-direction:row;flex-wrap:nowrap">
          <p><span data-testid="expandable-text-box">When complex multi-angle projects lose reference geometry mid-way, teams scrape parts.</span></p>
        </a>
      </div>
    `);
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;

    const linkedin = require('../src/content/linkedin.js');
    linkedin.setSettingsForTest({ enabled: true, autoTranslateFeed: false, targetLang: 'zh-CN' });
    linkedin.scanLinkedInDom(dom.window.document);

    const linkEl = dom.window.document.getElementById('repost-link');
    const feedCol = dom.window.document.getElementById('feed-col');
    expect(linkEl.querySelector('.lt-action-row')).toBeNull();
    expect(feedCol.querySelectorAll(':scope > .lt-action-row').length).toBe(1);

    const btn = feedCol.querySelector('.lt-translate-btn');
    expect(btn.querySelector('svg.lt-icon-svg')).not.toBeNull();
    expect(btn.getAttribute('title')).toBeTruthy();
    expect(btn.getAttribute('aria-label')).toBeTruthy();
  });

  it('maintains 4-locale (en, zh_CN, ja, ko) i18n key parity, placeholder parity, and full coverage', () => {
    const locales = ['en', 'zh_CN', 'ja', 'ko'];
    const catalogs = {};
    locales.forEach((loc) => {
      const file = path.resolve(`_locales/${loc}/messages.json`);
      expect(fs.existsSync(file)).toBe(true);
      catalogs[loc] = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect([...(catalogs[loc].extDesc?.message || '')].length).toBeLessThanOrEqual(132);
    });

    const enKeys = Object.keys(catalogs.en).sort();
    const extractPlaceholders = (entry) =>
      Object.entries(entry?.placeholders || {})
        .map(([k, v]) => `${k}:${v.content}`)
        .sort();

    locales.forEach((loc) => {
      expect(Object.keys(catalogs[loc]).sort()).toEqual(enKeys);
      enKeys.forEach((k) => {
        expect(catalogs[loc][k].message.trim().length).toBeGreaterThan(0);
        expect(extractPlaceholders(catalogs[loc][k])).toEqual(extractPlaceholders(catalogs.en[k]));
      });
    });

    // Verify all t('key') calls in JS and data-i18n* attributes in HTML exist in _locales/en
    const usedKeys = new Set();
    const jsFiles = ['src/content/linkedin.js', 'src/popup/popup.js'];
    jsFiles.forEach((f) => {
      const src = fs.readFileSync(path.resolve(f), 'utf8');
      for (const m of src.matchAll(/\bt\(\s*['"]([A-Za-z0-9_]+)['"]/g)) {
        usedKeys.add(m[1]);
      }
      for (const call of src.matchAll(/\b(?:setIconButton|setComposerBtnContent)\([^;]*;/g)) {
        for (const m of call[0].matchAll(/['"]([a-z]+[A-Z][A-Za-z0-9_]*)['"]/g)) {
          usedKeys.add(m[1]);
        }
      }
    });
    const popupHtml = fs.readFileSync(path.resolve('src/popup/popup.html'), 'utf8');
    for (const m of popupHtml.matchAll(/data-i18n(?:-(?:title|aria-label|placeholder))?=["']([A-Za-z0-9_]+)["']/g)) {
      usedKeys.add(m[1]);
    }

    usedKeys.forEach((k) => {
      expect(catalogs.en[k], `Missing i18n key in en: ${k}`).toBeDefined();
    });
    enKeys
      .filter((k) => k !== 'extName' && k !== 'extDesc')
      .forEach((k) => {
        expect(usedKeys.has(k), `Unused i18n key in en: ${k}`).toBe(true);
      });
  });
});
