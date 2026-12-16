import Tesseract from '../../vendor/tesseract/tesseract.esm.min.js';
import * as esearchOcr from '../../vendor/onnx/esearch-ocr.js';
import * as ort from '../../vendor/onnx/ort.min.mjs';
import {
  computeMatchedFontSize,
  computeOcrScale,
  filterNoiseWords,
  fitTextInBox,
  normalizePaddleOcrRegions,
  scaleBlocks,
  splitLineByGaps
} from './text-layout.js';

const { createWorker } = Tesseract;

let ocrWorkerPromise = null;
let paddleOcrPromise = null;

async function getPaddleOcr() {
  if (!paddleOcrPromise) {
    paddleOcrPromise = (async () => {
      if (ort?.env?.wasm) {
        ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/onnx/');
        ort.env.wasm.numThreads = 1;
      }

      const [detRes, recRes, dictRes] = await Promise.all([
        fetch(chrome.runtime.getURL('vendor/onnx/det.onnx')),
        fetch(chrome.runtime.getURL('vendor/onnx/rec.onnx')),
        fetch(chrome.runtime.getURL('vendor/onnx/ppocr_keys_v1.txt'))
      ]);
      if (!detRes.ok || !recRes.ok || !dictRes.ok) {
        throw new Error('Failed to load PP-OCRv4 local ONNX assets');
      }

      const [detBuf, recBuf, dictText] = await Promise.all([
        detRes.arrayBuffer(),
        recRes.arrayBuffer(),
        dictRes.text()
      ]);

      const buildConfig = (executionProviders) => ({
        ort,
        det: { input: new Uint8Array(detBuf) },
        rec: {
          input: new Uint8Array(recBuf),
          decodeDic: dictText,
          optimize: { space: true }
        },
        ortOption: { executionProviders }
      });

      try {
        return await esearchOcr.init(buildConfig(['webgpu', 'wasm']));
      } catch (webgpuErr) {
        console.warn('[LT] PP-OCRv4 WebGPU init failed, retrying WASM only:', webgpuErr);
        return await esearchOcr.init(buildConfig(['wasm']));
      }
    })().catch((err) => {
      paddleOcrPromise = null;
      throw err;
    });
  }
  return paddleOcrPromise;
}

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
        const rawWords = filterNoiseWords(line.words || []);

        const subGroups =
          rawWords.length > 0
            ? splitLineByGaps(rawWords, lineH).map((g) => {
                const confs = g.words.map((w) => (typeof w.confidence === 'number' ? w.confidence : 0));
                const avgConf = confs.reduce((s, c) => s + c, 0) / Math.max(1, confs.length);
                return {
                  text: g.text,
                  bbox: g.bbox,
                  confidence: avgConf,
                  words: g.words,
                  medianWordHeight: g.medianWordHeight
                };
              })
            : [
                {
                  text: String(line.text || ''),
                  bbox: lineBbox,
                  confidence: typeof line.confidence === 'number' ? line.confidence : 0,
                  words: [],
                  medianWordHeight: lineH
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
            medianWordHeight: group.medianWordHeight || bboxH,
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

function measureInkMetrics(ctx, rects, bgRgb, imgW, imgH) {
  const [br, bg, bb] = bgRgb;
  const wordInkHeights = [];
  let inkPixels = 0;
  let totalPixels = 0;

  (rects || []).forEach((rect) => {
    const sx = Math.max(0, Math.round(rect.x0));
    const sy = Math.max(0, Math.round(rect.y0));
    const sw = Math.max(1, Math.min(imgW - sx, Math.round(rect.x1 - rect.x0)));
    const sh = Math.max(1, Math.min(imgH - sy, Math.round(rect.y1 - rect.y0)));
    const data = ctx.getImageData(sx, sy, sw, sh).data;

    let minRow = sh;
    let maxRow = -1;
    for (let y = 0; y < sh; y += 1) {
      let rowHasInk = false;
      for (let x = 0; x < sw; x += 1) {
        const idx = (y * sw + x) * 4;
        const dist = Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb);
        totalPixels += 1;
        if (dist >= 48) {
          inkPixels += 1;
          rowHasInk = true;
        }
      }
      if (rowHasInk) {
        if (y < minRow) minRow = y;
        if (y > maxRow) maxRow = y;
      }
    }

    const wordInkH = maxRow >= minRow ? maxRow - minRow + 1 : 0;
    if (wordInkH >= 4) {
      wordInkHeights.push(wordInkH);
    }
  });

  wordInkHeights.sort((a, b) => a - b);
  const inkHeight = wordInkHeights.length > 0 ? wordInkHeights[Math.floor(wordInkHeights.length / 2)] : 0;
  const isBold = totalPixels > 0 ? inkPixels / totalPixels >= 0.28 : true;
  return { inkHeight, isBold };
}

/**
 * Sample text color and glyph ink metrics before erasing, then erase each word bbox using top/bottom border gradient.
 */
function buildInpaintedBackground(img, regions) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);

  // Sample colors and glyph metrics first before mutating canvas pixels
  const prepared = regions.map((region) => {
    const [r1, g1, b1] = sampleRowColor(ctx, region.bbox.x0, region.bbox.x1, region.bbox.y0 - 2, w, h);
    const [r2, g2, b2] = sampleRowColor(ctx, region.bbox.x0, region.bbox.x1, region.bbox.y1 + 2, w, h);
    const bgAvg = [Math.round((r1 + r2) / 2), Math.round((g1 + g2) / 2), Math.round((b1 + b2) / 2)];
    region.textColor = sampleTextColor(ctx, region.eraseRects, bgAvg, w, h);
    const { inkHeight, isBold } = measureInkMetrics(ctx, region.eraseRects, bgAvg, w, h);
    region.inkHeight = inkHeight;
    region.isBold = isBold;

    const pad = Math.min(5, Math.max(2, Math.round((region.medianWordHeight || 14) * 0.14)));
    const eraseOps = region.eraseRects.map((rect) => {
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
  const regionList = regions || [];

  regionList.forEach((region) => {
    if (!region.translatedText || !region.bbox) return;
    const drawX = Math.max(2, Math.min(w - 14, Math.round(region.bbox.x0)));
    const drawY = Math.max(2, Math.min(h - 14, Math.round(region.bbox.y0)));
    const bboxW = Math.max(12, Math.min(Math.round(region.bbox.x1) - drawX, w - drawX - 4));
    const bboxH = Math.max(12, Math.min(Math.round(region.bbox.y1) - drawY, h - drawY - 4));

    const targetFont = computeMatchedFontSize({
      inkHeight: region.inkHeight,
      medianWordHeight: region.medianWordHeight,
      bboxH
    });
    const weight = region.isBold === false ? '600' : 'bold';

    const midY = (region.bbox.y0 + region.bbox.y1) / 2;
    const rightNeighbors = regionList.filter(
      (other) =>
        other !== region &&
        other.bbox &&
        Math.abs((other.bbox.y0 + other.bbox.y1) / 2 - midY) < bboxH * 0.7 &&
        other.bbox.x0 > region.bbox.x1 - 4
    );
    const allowedW =
      rightNeighbors.length === 0
        ? Math.min(Math.round(bboxW * 1.18), w - drawX - 4)
        : Math.min(
            bboxW,
            Math.max(12, Math.round(Math.min(...rightNeighbors.map((o) => o.bbox.x0)) - drawX - 4))
          );

    const measure = (str, size) => {
      ctx.font = `${weight} ${size}px ${fontFamily}`;
      return ctx.measureText(str).width;
    };

    const { fontSize, lines } = fitTextInBox(
      measure,
      region.translatedText,
      allowedW,
      Math.max(bboxH, Math.round(targetFont * 1.25)),
      {
        preferredFont: targetFont,
        maxFont: Math.round(targetFont * 1.05)
      }
    );

    ctx.font = `${weight} ${fontSize}px ${fontFamily}`;
    ctx.fillStyle = region.textColor || '#111111';
    ctx.textBaseline = 'top';

    const lineHeight = fontSize * 1.2;
    const totalH = lines.length * lineHeight;
    const startY = Math.max(drawY, drawY + (bboxH - totalH) / 2);
    const clipH = Math.min(h - drawY + 2, Math.max(bboxH, totalH) + 4);

    ctx.save();
    ctx.beginPath();
    ctx.rect(drawX - 2, drawY - 2, allowedW + 4, clipH);
    ctx.clip();
    lines.forEach((lineText, idx) => {
      ctx.fillText(lineText, drawX, startY + idx * lineHeight);
    });
    ctx.restore();
  });

  return canvas.toDataURL('image/jpeg', 0.92);
}

async function recognizeWithUpscale(worker, img, dataUrl) {
  const scale = computeOcrScale(img.naturalWidth, img.naturalHeight);
  if (scale <= 1) {
    const { data } = await worker.recognize(dataUrl, {}, { blocks: true });
    return { blocks: data?.blocks || [], scale: 1 };
  }

  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = Math.round(img.naturalWidth * scale);
  ocrCanvas.height = Math.round(img.naturalHeight * scale);
  const octx = ocrCanvas.getContext('2d');
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(img, 0, 0, ocrCanvas.width, ocrCanvas.height);

  let blocks = [];
  try {
    const { data } = await worker.recognize(ocrCanvas, {}, { blocks: true });
    blocks = data?.blocks || [];
  } catch {
    const upscaledUrl = ocrCanvas.toDataURL('image/png');
    const { data } = await worker.recognize(upscaledUrl, {}, { blocks: true });
    blocks = data?.blocks || [];
  }
  return { blocks: scaleBlocks(blocks, scale), scale };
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

      const img = await loadImage(dataUrl);
      let regions = [];
      let ocrEngine = 'paddleocr-v4';

      try {
        const paddle = await getPaddleOcr();
        const paddleCanvas = document.createElement('canvas');
        paddleCanvas.width = img.naturalWidth;
        paddleCanvas.height = img.naturalHeight;
        paddleCanvas.getContext('2d').drawImage(img, 0, 0);
        const paddleRes = await paddle.ocr(paddleCanvas);
        regions = normalizePaddleOcrRegions(paddleRes, img.naturalWidth, img.naturalHeight);
      } catch (paddleErr) {
        console.warn('[LT] PP-OCRv4 failed, falling back to Tesseract:', paddleErr);
        regions = [];
      }

      if (regions.length === 0) {
        ocrEngine = 'tesseract';
        const worker = await getOcrWorker();
        const { blocks } = await recognizeWithUpscale(worker, img, dataUrl);
        regions = extractCleanLineRegions(blocks, img.naturalWidth, img.naturalHeight);
      }

      if (regions.length === 0) {
        sendResponse({ ok: false, error: '未在图片中识别到清晰可翻译文字' });
        return;
      }

      const cleanedDataUrl = buildInpaintedBackground(img, regions);

      sendResponse({
        ok: true,
        ocrEngine,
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
