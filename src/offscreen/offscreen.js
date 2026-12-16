import Tesseract from '../../vendor/tesseract/tesseract.esm.min.js';
import { fitTextInBox, splitLineByGaps } from './text-layout.js';

const { createWorker } = Tesseract;

let ocrWorkerPromise = null;

async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    const workerPath = chrome.runtime.getURL('vendor/tesseract/worker.min.js');
    const corePath = chrome.runtime.getURL('vendor/tesseract/tesseract-core-simd-lstm.wasm.js');
    ocrWorkerPromise = createWorker('eng', 1, {
      workerPath,
      corePath,
      workerBlobURL: false
    })
      .then(async (worker) => {
        const sparseMode = Tesseract.PSM?.SPARSE_TEXT || '11';
        await worker.setParameters({ tessedit_pageseg_mode: sparseMode });
        return worker;
      })
      .catch((err) => {
        ocrWorkerPromise = null;
        throw err;
      });
  }
  return ocrWorkerPromise;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = dataUrl;
  });
}

const PURE_NUMBER_OR_AMOUNT_RE = /^[\s$€£¥%+\-–—.,:/()0-9kKmMbB]+$/;

function extractCleanLineRegions(blocks, imgW, imgH) {
  const regions = [];
  const imgArea = Math.max(1, imgW * imgH);

  (blocks || []).forEach((block) => {
    (block.paragraphs || []).forEach((para) => {
      (para.lines || []).forEach((line) => {
        const lineBbox = line.bbox;
        if (!lineBbox) return;
        const lineH = Math.max(1, lineBbox.y1 - lineBbox.y0);
        const rawWords = (line.words || []).filter((w) => w && w.bbox);

        const subGroups =
          rawWords.length > 0
            ? splitLineByGaps(rawWords, lineH).map((g) => {
                const confs = g.words.map((w) => (typeof w.confidence === 'number' ? w.confidence : 0));
                const avgConf = confs.reduce((s, c) => s + c, 0) / Math.max(1, confs.length);
                return { text: g.text, bbox: g.bbox, confidence: avgConf, words: g.words };
              })
            : [
                {
                  text: String(line.text || ''),
                  bbox: lineBbox,
                  confidence: typeof line.confidence === 'number' ? line.confidence : 0,
                  words: []
                }
              ];

        subGroups.forEach((group) => {
          const rawText = String(group.text || '')
            .replace(/\s+/g, ' ')
            .trim();
          const nonSpace = rawText.replace(/\s+/g, '');
          if (nonSpace.length < 2) return;

          if (group.confidence < 55) return;

          const alnumCount = (nonSpace.match(/[A-Za-z0-9]/g) || []).length;
          if (alnumCount / nonSpace.length < 0.6) return;

          if (PURE_NUMBER_OR_AMOUNT_RE.test(nonSpace)) return;

          const bbox = group.bbox;
          const bboxW = bbox.x1 - bbox.x0;
          const bboxH = bbox.y1 - bbox.y0;
          if (bboxW < 6 || bboxH < 6) return;
          if (bboxH > imgH * 0.15 || bboxW * bboxH > imgArea * 0.2) return;

          const wordRects = (group.words || [])
            .filter((w) => (typeof w.confidence === 'number' ? w.confidence : 0) >= 50 && w.bbox)
            .map((w) => ({
              x0: w.bbox.x0,
              y0: w.bbox.y0,
              x1: w.bbox.x1,
              y1: w.bbox.y1
            }));

          regions.push({
            text: rawText,
            confidence: group.confidence,
            bbox: {
              x0: bbox.x0,
              y0: bbox.y0,
              x1: bbox.x1,
              y1: bbox.y1
            },
            eraseRects: wordRects.length > 0 ? wordRects : [{ ...bbox }]
          });
        });
      });
    });
  });

  return regions;
}

function sampleRowColor(ctx, x0, x1, y, imgW, imgH) {
  const sy = Math.max(0, Math.min(imgH - 1, Math.round(y)));
  const sx = Math.max(0, Math.round(x0));
  const sw = Math.max(1, Math.min(imgW - sx, Math.round(x1 - x0)));
  const data = ctx.getImageData(sx, sy, sw, 1).data;
  const rs = [];
  const gs = [];
  const bs = [];
  const step = Math.max(1, Math.floor(sw / 24));
  for (let i = 0; i < sw; i += step) {
    const idx = i * 4;
    rs.push(data[idx]);
    gs.push(data[idx + 1]);
    bs.push(data[idx + 2]);
  }
  const mid = (arr) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)] ?? 255;
  };
  return [mid(rs), mid(gs), mid(bs)];
}

function sampleTextColor(ctx, rects, bgRgb, imgW, imgH) {
  const [br, bg, bb] = bgRgb;
  const samples = [];

  rects.forEach((rect) => {
    const sx = Math.max(0, Math.round(rect.x0));
    const sy = Math.max(0, Math.round(rect.y0));
    const sw = Math.max(1, Math.min(imgW - sx, Math.round(rect.x1 - rect.x0)));
    const sh = Math.max(1, Math.min(imgH - sy, Math.round(rect.y1 - rect.y0)));
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    const step = Math.max(1, Math.floor((sw * sh) / 200));
    for (let i = 0; i < sw * sh; i += step) {
      const idx = i * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const dist = Math.hypot(r - br, g - bg, b - bb);
      samples.push({ r, g, b, dist });
    }
  });

  if (samples.length === 0) {
    const bgLum = 0.299 * br + 0.587 * bg + 0.114 * bb;
    return bgLum < 140 ? '#ffffff' : '#111111';
  }

  samples.sort((a, b) => b.dist - a.dist);
  const topCount = Math.max(1, Math.ceil(samples.length * 0.2));
  const top = samples.slice(0, topCount);
  const mid = (arr) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)] ?? 0;
  };
  const tr = mid(top.map((s) => s.r));
  const tg = mid(top.map((s) => s.g));
  const tb = mid(top.map((s) => s.b));

  const contrast = Math.hypot(tr - br, tg - bg, tb - bb);
  if (contrast < 60) {
    const bgLum = 0.299 * br + 0.587 * bg + 0.114 * bb;
    return bgLum < 140 ? '#ffffff' : '#111111';
  }
  return `rgb(${tr},${tg},${tb})`;
}

/**
 * Sample text color before erasing, then erase each word bbox using top/bottom border gradient.
 */
function buildInpaintedBackground(img, regions) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);

  // Sample colors first before mutating canvas pixels
  const prepared = regions.map((region) => {
    const [r1, g1, b1] = sampleRowColor(ctx, region.bbox.x0, region.bbox.x1, region.bbox.y0 - 2, w, h);
    const [r2, g2, b2] = sampleRowColor(ctx, region.bbox.x0, region.bbox.x1, region.bbox.y1 + 2, w, h);
    const bgAvg = [Math.round((r1 + r2) / 2), Math.round((g1 + g2) / 2), Math.round((b1 + b2) / 2)];
    region.textColor = sampleTextColor(ctx, region.eraseRects, bgAvg, w, h);

    const eraseOps = region.eraseRects.map((rect) => {
      const pad = 2;
      const x0 = Math.max(0, rect.x0 - pad);
      const y0 = Math.max(0, rect.y0 - pad);
      const x1 = Math.min(w, rect.x1 + pad);
      const y1 = Math.min(h, rect.y1 + pad);
      const topC = sampleRowColor(ctx, x0, x1, y0 - 2, w, h);
      const botC = sampleRowColor(ctx, x0, x1, y1 + 2, w, h);
      return { x0, y0, x1, y1, topC, botC };
    });
    return eraseOps;
  });

  prepared.forEach((eraseOps) => {
    eraseOps.forEach(({ x0, y0, x1, y1, topC, botC }) => {
      const grad = ctx.createLinearGradient(0, y0, 0, y1);
      grad.addColorStop(0, `rgb(${topC[0]},${topC[1]},${topC[2]})`);
      grad.addColorStop(1, `rgb(${botC[0]},${botC[1]},${botC[2]})`);
      ctx.fillStyle = grad;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    });
  });

  return canvas.toDataURL('image/jpeg', 0.92);
}

async function composeTranslatedImage(cleanedDataUrl, regions) {
  const img = await loadImage(cleanedDataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);

  const fontFamily = '"Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';

  (regions || []).forEach((region) => {
    if (!region.translatedText || !region.bbox) return;
    const bboxW = Math.max(12, region.bbox.x1 - region.bbox.x0);
    const bboxH = Math.max(12, region.bbox.y1 - region.bbox.y0);

    const measure = (str, size) => {
      ctx.font = `bold ${size}px ${fontFamily}`;
      return ctx.measureText(str).width;
    };

    const { fontSize, lines } = fitTextInBox(measure, region.translatedText, bboxW, bboxH, {
      maxFont: Math.round(bboxH * 0.9)
    });

    ctx.font = `bold ${fontSize}px ${fontFamily}`;
    ctx.fillStyle = region.textColor || '#111111';
    ctx.textBaseline = 'top';

    const lineHeight = fontSize * 1.2;
    const totalH = lines.length * lineHeight;
    const startY = Math.max(region.bbox.y0, region.bbox.y0 + (bboxH - totalH) / 2);

    lines.forEach((lineText, idx) => {
      ctx.fillText(lineText, region.bbox.x0, startY + idx * lineHeight);
    });
  });

  return canvas.toDataURL('image/jpeg', 0.92);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;

  if (message.type === 'OCR_IMAGE') {
    (async () => {
      const { dataUrl } = message.payload || {};
      if (!dataUrl) {
        sendResponse({ ok: false, error: 'Missing image dataUrl' });
        return;
      }

      const [img, worker] = await Promise.all([loadImage(dataUrl), getOcrWorker()]);
      const { data } = await worker.recognize(dataUrl, {}, { blocks: true });
      const regions = extractCleanLineRegions(data?.blocks, img.naturalWidth, img.naturalHeight);

      if (regions.length === 0) {
        sendResponse({ ok: false, error: '未在图片中识别到清晰可翻译文字' });
        return;
      }

      const cleanedDataUrl = buildInpaintedBackground(img, regions);

      sendResponse({
        ok: true,
        imageWidth: img.naturalWidth,
        imageHeight: img.naturalHeight,
        cleanedDataUrl,
        regions
      });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'OCR recognition failed' });
    });
    return true;
  }

  if (message.type === 'COMPOSE_IMAGE') {
    (async () => {
      const { cleanedDataUrl, regions } = message.payload || {};
      if (!cleanedDataUrl) {
        sendResponse({ ok: false, error: 'Missing cleanedDataUrl' });
        return;
      }
      const composedDataUrl = await composeTranslatedImage(cleanedDataUrl, regions || []);
      sendResponse({ ok: true, composedDataUrl });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'Image composition failed' });
    });
    return true;
  }

  return false;
});
