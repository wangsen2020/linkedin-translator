import Tesseract from '../../vendor/tesseract/tesseract.esm.min.js';
import * as esearchOcr from '../../vendor/onnx/esearch-ocr.js';
import * as ort from '../../vendor/onnx/ort.min.mjs';
import {
  computeMatchedFontSize,
  computeOcrScale,
  extractProperNounBrands,
  filterNoiseWords,
  fitTextInBox,
  formatTranslatedChinese,
  hasAlignedTextSibling,
  inferRegionAlignments,
  isLikelyCodeLine,
  isLikelyLogoOrBrandText,
  mergeParagraphRegions,
  normalizePaddleOcrRegions,
  scaleBlocks,
  splitLineByGaps
} from './text-layout.js';
import { inpaintOrientedPatch, inpaintPatch } from './inpaint.js';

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
          if (isLikelyCodeLine(rawText)) return;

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
  const wordCoreHeights = [];
  let activeInkSum = 0;
  let activeAreaSum = 0;

  (rects || []).forEach((rect) => {
    const sx = Math.max(0, Math.round(rect.x0));
    const sy = Math.max(0, Math.round(rect.y0));
    const sw = Math.max(1, Math.min(imgW - sx, Math.round(rect.x1 - rect.x0)));
    const sh = Math.max(1, Math.min(imgH - sy, Math.round(rect.y1 - rect.y0)));
    const data = ctx.getImageData(sx, sy, sw, sh).data;

    const rowCounts = new Int32Array(sh);
    const rowMinCol = new Int32Array(sh);
    const rowMaxCol = new Int32Array(sh);
    let peakRow = 0;

    for (let y = 0; y < sh; y += 1) {
      let rowInk = 0;
      let rMin = sw;
      let rMax = -1;
      for (let x = 0; x < sw; x += 1) {
        const idx = (y * sw + x) * 4;
        const dist = Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb);
        if (dist >= 48) {
          rowInk += 1;
          if (x < rMin) rMin = x;
          if (x > rMax) rMax = x;
        }
      }
      rowCounts[y] = rowInk;
      rowMinCol[y] = rMin;
      rowMaxCol[y] = rMax;
      if (rowInk > peakRow) peakRow = rowInk;
    }

    if (peakRow === 0) return;

    const spanThresh = Math.max(1, Math.round(peakRow * 0.12));
    const coreThresh = Math.max(1, Math.round(peakRow * 0.35));
    let minSpanY = sh;
    let maxSpanY = -1;
    let minCoreY = sh;
    let maxCoreY = -1;
    let minCol = sw;
    let maxCol = -1;
    let activeInk = 0;

    for (let y = 0; y < sh; y += 1) {
      const cnt = rowCounts[y];
      if (cnt >= spanThresh) {
        if (y < minSpanY) minSpanY = y;
        if (y > maxSpanY) maxSpanY = y;
        if (rowMinCol[y] < minCol) minCol = rowMinCol[y];
        if (rowMaxCol[y] > maxCol) maxCol = rowMaxCol[y];
        activeInk += cnt;
      }
      if (cnt >= coreThresh) {
        if (y < minCoreY) minCoreY = y;
        if (y > maxCoreY) maxCoreY = y;
      }
    }

    const spanH = maxSpanY >= minSpanY ? maxSpanY - minSpanY + 1 : 0;
    const coreH = maxCoreY >= minCoreY ? maxCoreY - minCoreY + 1 : 0;
    if (spanH >= 3) {
      wordInkHeights.push(spanH);
    }
    if (coreH >= 2) {
      wordCoreHeights.push(coreH);
    }
    if (spanH > 0 && maxCol >= minCol) {
      const activeColW = Math.max(1, maxCol - minCol + 1);
      activeInkSum += activeInk;
      activeAreaSum += spanH * activeColW;
    }
  });

  wordInkHeights.sort((a, b) => a - b);
  wordCoreHeights.sort((a, b) => a - b);
  const inkHeight = wordInkHeights.length > 0 ? wordInkHeights[Math.floor(wordInkHeights.length / 2)] : 0;
  const coreHeight = wordCoreHeights.length > 0 ? wordCoreHeights[Math.floor(wordCoreHeights.length / 2)] : 0;
  const activeDensity = activeAreaSum > 0 ? activeInkSum / activeAreaSum : 0;
  const isBold = inkHeight >= 12 ? activeDensity >= 0.37 : activeDensity >= 0.45;
  return { inkHeight, coreHeight, isBold };
}

function probeSafeHorizontalBounds(ctx, region, bgRgb, imgW, imgH, allRegions) {
  const bbox = region.bbox;
  const origX0 = Math.max(4, Math.floor(bbox.x0));
  const origX1 = Math.min(imgW - 4, Math.ceil(bbox.x1));
  const bboxW = Math.max(1, origX1 - origX0);
  const bboxH = Math.max(6, bbox.y1 - bbox.y0);
  const midY = (bbox.y0 + bbox.y1) / 2;

  let hardMinX = 4;
  let hardMaxX = imgW - 4;

  (allRegions || []).forEach((other) => {
    if (!other || other === region || !other.bbox) return;
    const otherMidY = (other.bbox.y0 + other.bbox.y1) / 2;
    const vertOverlap = Math.min(bbox.y1, other.bbox.y1) - Math.max(bbox.y0, other.bbox.y0);
    if (vertOverlap <= 0 && Math.abs(otherMidY - midY) >= bboxH * 0.75) return;
    if (other.bbox.x1 <= bbox.x0 + 4) {
      hardMinX = Math.max(hardMinX, Math.floor(other.bbox.x1) + 6);
    }
    if (other.bbox.x0 >= bbox.x1 - 4) {
      hardMaxX = Math.min(hardMaxX, Math.ceil(other.bbox.x0) - 6);
    }
  });

  const maxExpand = Math.min(Math.max(20, Math.round(bboxW * 0.65)), Math.round(Math.max(10, bboxH) * 6), 120);
  const leftLimit = Math.max(hardMinX, origX0 - maxExpand);
  const rightLimit = Math.min(hardMaxX, origX1 + maxExpand);

  const sampleYs = [];
  const yStart = bbox.y0 + bboxH * 0.2;
  const yEnd = bbox.y1 - bboxH * 0.2;
  for (let i = 0; i < 5; i += 1) {
    const sy = Math.max(0, Math.min(imgH - 1, Math.round(yStart + ((yEnd - yStart) * i) / 4)));
    sampleYs.push(sy);
  }

  const minY = Math.min(...sampleYs);
  const maxY = Math.max(...sampleYs);
  const stripH = Math.max(1, maxY - minY + 1);
  const stripX0 = Math.max(0, Math.min(leftLimit, origX0));
  const stripX1 = Math.min(imgW, Math.max(rightLimit, origX1));
  const stripW = Math.max(1, stripX1 - stripX0);
  const stripData = ctx.getImageData(stripX0, minY, stripW, stripH).data;
  const [br, bg, bb] = bgRgb;

  const isColumnSafe = (x) => {
    const localX = x - stripX0;
    if (localX < 0 || localX >= stripW) return false;
    let safeCount = 0;
    for (let i = 0; i < sampleYs.length; i += 1) {
      const localY = sampleYs[i] - minY;
      const idx = (localY * stripW + localX) * 4;
      const dist = Math.hypot(stripData[idx] - br, stripData[idx + 1] - bg, stripData[idx + 2] - bb);
      if (dist <= 45) safeCount += 1;
    }
    return safeCount >= 4;
  };

  let safeX0 = origX0;
  for (let x = Math.floor(bbox.x0) - 2; x >= leftLimit; x -= 2) {
    if (!isColumnSafe(x)) break;
    safeX0 = x;
  }

  let safeX1 = origX1;
  for (let x = Math.ceil(bbox.x1) + 2; x <= rightLimit; x += 2) {
    if (!isColumnSafe(x)) break;
    safeX1 = x;
  }

  return {
    safeX0: Math.min(origX0, safeX0),
    safeX1: Math.max(origX1, safeX1)
  };
}

function sampleDominantBorderColor(ctx, rect, imgW, imgH) {
  const rx0 = Math.max(0, Math.floor(rect.x0));
  const ry0 = Math.max(0, Math.floor(rect.y0));
  const rx1 = Math.min(imgW, Math.ceil(rect.x1));
  const ry1 = Math.min(imgH, Math.ceil(rect.y1));

  const ringX0 = Math.max(0, rx0 - 4);
  const ringY0 = Math.max(0, ry0 - 4);
  const ringX1 = Math.min(imgW, rx1 + 4);
  const ringY1 = Math.min(imgH, ry1 + 4);
  const rw = Math.max(1, ringX1 - ringX0);
  const rh = Math.max(1, ringY1 - ringY0);
  const data = ctx.getImageData(ringX0, ringY0, rw, rh).data;

  const pixels = [];
  const pushPixel = (gx, gy) => {
    const lx = gx - ringX0;
    const ly = gy - ringY0;
    if (lx < 0 || ly < 0 || lx >= rw || ly >= rh) return;
    const idx = (ly * rw + lx) * 4;
    pixels.push([data[idx], data[idx + 1], data[idx + 2]]);
  };

  const stepX = Math.max(1, Math.floor((rx1 - rx0) / 28));
  const stepY = Math.max(1, Math.floor((ry1 - ry0) / 14));

  for (let offset = 2; offset <= 4; offset += 1) {
    for (let x = rx0; x < rx1; x += stepX) {
      pushPixel(x, ry0 - offset);
      pushPixel(x, ry1 + offset - 1);
    }
    for (let y = ry0; y < ry1; y += stepY) {
      pushPixel(rx0 - offset, y);
      pushPixel(rx1 + offset - 1, y);
    }
  }

  if (pixels.length === 0) {
    return { rgb: [255, 255, 255], isTextured: false };
  }

  const buckets = new Map();
  let bestBucket = null;
  let bestCount = -1;

  pixels.forEach(([r, g, b]) => {
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    let entry = buckets.get(key);
    if (!entry) {
      entry = { count: 0, sr: 0, sg: 0, sb: 0 };
      buckets.set(key, entry);
    }
    entry.count += 1;
    entry.sr += r;
    entry.sg += g;
    entry.sb += b;
    if (entry.count > bestCount) {
      bestCount = entry.count;
      bestBucket = entry;
    }
  });

  const mr = Math.round(bestBucket.sr / bestBucket.count);
  const mg = Math.round(bestBucket.sg / bestBucket.count);
  const mb = Math.round(bestBucket.sb / bestBucket.count);

  let uniformCount = 0;
  pixels.forEach(([r, g, b]) => {
    if (Math.hypot(r - mr, g - mg, b - mb) <= 40) {
      uniformCount += 1;
    }
  });

  return {
    rgb: [mr, mg, mb],
    isTextured: uniformCount / pixels.length < 0.72
  };
}

function parseRgbString(colorStr) {
  const s = String(colorStr || '').trim().toLowerCase();
  if (s === '#ffffff' || s === '#fff') return [255, 255, 255];
  if (s === '#111111' || s === '#000000' || s === '#000') return [17, 17, 17];
  const m = s.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return [17, 17, 17];
}

function eraseWithCloneInpaint(ctx, rect, pad, imgW, imgH, bgModeRgb, opts = {}) {
  const hasTextColor = Array.isArray(opts.textColorRgb) && opts.textColorRgb.length >= 3;
  const margin = hasTextColor
    ? Math.min(24, Math.max(10, Math.round(Math.max(1, rect.y1 - rect.y0) * 0.55)))
    : 4;

  const toLocalExcludes = (px0, py0, px1, py1) =>
    Array.isArray(opts.remainingRects)
      ? opts.remainingRects
          .filter((r) => r && r.x1 > px0 && r.x0 < px1 && r.y1 > py0 && r.y0 < py1)
          .map((r) => ({
            x0: r.x0 - px0 - 2,
            y0: r.y0 - py0 - 2,
            x1: r.x1 - px0 + 2,
            y1: r.y1 - py0 + 2
          }))
      : undefined;

  const ob = rect.orientedBox;
  if (ob && Math.abs(ob.angle || 0) >= 0.014) {
    const cosA = Math.abs(Math.cos(ob.angle));
    const sinA = Math.abs(Math.sin(ob.angle));
    const halfW = ob.w / 2 + pad;
    const halfH = ob.h / 2 + pad;
    const extX = Math.ceil(halfW * cosA + halfH * sinA) + margin + 2;
    const extY = Math.ceil(halfW * sinA + halfH * cosA) + margin + 2;
    const px0 = Math.max(0, Math.floor(ob.cx - extX));
    const py0 = Math.max(0, Math.floor(ob.cy - extY));
    const px1 = Math.min(imgW, Math.ceil(ob.cx + extX));
    const py1 = Math.min(imgH, Math.ceil(ob.cy + extY));
    const pw = Math.max(1, px1 - px0);
    const ph = Math.max(1, py1 - py0);

    const imgData = ctx.getImageData(px0, py0, pw, ph);
    inpaintOrientedPatch(imgData.data, pw, ph, px0, py0, ob, pad, bgModeRgb, {
      ...opts,
      excludeRects: toLocalExcludes(px0, py0, px1, py1)
    });
    ctx.putImageData(imgData, px0, py0);
    return;
  }

  const ix0 = Math.max(0, Math.floor(rect.x0 - pad));
  const iy0 = Math.max(0, Math.floor(rect.y0 - pad));
  const ix1 = Math.min(imgW, Math.ceil(rect.x1 + pad));
  const iy1 = Math.min(imgH, Math.ceil(rect.y1 + pad));
  if (ix1 <= ix0 || iy1 <= iy0) return;

  const px0 = Math.max(0, ix0 - margin);
  const py0 = Math.max(0, iy0 - margin);
  const px1 = Math.min(imgW, ix1 + margin);
  const py1 = Math.min(imgH, iy1 + margin);
  const pw = Math.max(1, px1 - px0);
  const ph = Math.max(1, py1 - py0);

  const imgData = ctx.getImageData(px0, py0, pw, ph);
  inpaintPatch(
    imgData.data,
    imgData.width,
    imgData.height,
    { x0: ix0 - px0, y0: iy0 - py0, x1: ix1 - px0, y1: iy1 - py0 },
    bgModeRgb,
    {
      ...opts,
      excludeRects: toLocalExcludes(px0, py0, px1, py1)
    }
  );
  ctx.putImageData(imgData, px0, py0);
}

function hasAdjacentLogoGraphic(ctx, region, bgRgb, imgW, imgH, allRegions) {
  const b = region.bbox;
  const cx = (b.x0 + b.x1) / 2;
  const inCorner =
    (b.y1 <= imgH * 0.18 || b.y0 >= imgH * 0.85) && (cx <= imgW * 0.28 || cx >= imgW * 0.72);
  if (!inCorner) return false;
  if (b.x1 - b.x0 > imgW * 0.26) return false;

  const words = String(region.text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 2 || region.text.replace(/\s+/g, '').length > 18) return false;

  const bh = Math.max(12, Math.round(b.y1 - b.y0));
  const sideSize = Math.min(60, Math.max(16, Math.round(bh * 1.25)));
  const candidates = [
    { x0: Math.max(0, Math.round(b.x0 - sideSize - 2)), y0: Math.max(0, Math.round(b.y0 - 2)), x1: Math.max(0, Math.round(b.x0 - 2)), y1: Math.min(imgH, Math.round(b.y1 + 2)) },
    { x0: Math.min(imgW, Math.round(b.x1 + 2)), y0: Math.max(0, Math.round(b.y0 - 2)), x1: Math.min(imgW, Math.round(b.x1 + sideSize + 2)), y1: Math.min(imgH, Math.round(b.y1 + 2)) },
    { x0: Math.max(0, Math.round(b.x0)), y0: Math.max(0, Math.round(b.y0 - bh)), x1: Math.min(imgW, Math.round(b.x1)), y1: Math.max(0, Math.round(b.y0 - 2)) }
  ];

  const [br, bg, bb] = bgRgb;
  return candidates.some((box) => {
    const sw = box.x1 - box.x0;
    const sh = box.y1 - box.y0;
    if (sw < 10 || sh < 8) return false;

    const others = (allRegions || []).filter(
      (other) =>
        other &&
        other !== region &&
        other.bbox &&
        Math.min(box.x1, other.bbox.x1) > Math.max(box.x0, other.bbox.x0) &&
        Math.min(box.y1, other.bbox.y1) > Math.max(box.y0, other.bbox.y0)
    );

    const data = ctx.getImageData(box.x0, box.y0, sw, sh).data;
    const total = sw * sh;
    let chromatic = 0;
    let strongInk = 0;
    let activePixels = 0;
    for (let ly = 0; ly < sh; ly += 2) {
      const gy = box.y0 + ly;
      for (let lx = 0; lx < sw; lx += 2) {
        const gx = box.x0 + lx;
        const inOther = others.some(
          (o) => gx >= o.bbox.x0 - 1 && gx <= o.bbox.x1 + 1 && gy >= o.bbox.y0 - 1 && gy <= o.bbox.y1 + 1
        );
        if (inOther) continue;
        activePixels += 1;
        const idx = (ly * sw + lx) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const bVal = data[idx + 2];
        const dist = Math.hypot(r - br, g - bg, bVal - bb);
        if (dist >= 42 && Math.max(r, g, bVal) - Math.min(r, g, bVal) >= 40) {
          chromatic += 1;
        }
        if (dist >= 55) {
          strongInk += 1;
        }
      }
    }
    if (activePixels < Math.max(12, total * 0.04)) return false;
    return chromatic / activePixels >= 0.05 || strongInk / activePixels >= 0.14;
  });
}

function isInsideCompactBadge(ctx, region, bgRgb, imgW, imgH, allRegions) {
  const s = String(region?.text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const nonSpace = s.replace(/\s+/g, '');
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 2 || nonSpace.length > 14 || /[?!,;:]/.test(s)) {
    return false;
  }

  const [br, bg, bb] = bgRgb || [255, 255, 255];
  const chroma = Math.max(br, bg, bb) - Math.min(br, bg, bb);
  const lum = 0.299 * br + 0.587 * bg + 0.114 * bb;
  if (chroma < 32 && lum >= 155) return false;

  const b = region.bbox;
  const step = Math.max(2, Math.round(Math.min(imgW, imgH) / 260));
  const maxRadius = Math.round(Math.min(imgW, imgH) * 0.35);
  const px0 = Math.max(0, Math.floor(b.x0 - maxRadius));
  const py0 = Math.max(0, Math.floor(b.y0 - maxRadius));
  const px1 = Math.min(imgW, Math.ceil(b.x1 + maxRadius));
  const py1 = Math.min(imgH, Math.ceil(b.y1 + maxRadius));
  const pw = Math.max(1, px1 - px0);
  const ph = Math.max(1, py1 - py0);
  const gw = Math.floor(pw / step);
  const gh = Math.floor(ph / step);
  if (gw < 4 || gh < 4) return false;

  const data = ctx.getImageData(px0, py0, pw, ph).data;
  const visited = new Uint8Array(gw * gh);
  const qx = [];
  const qy = [];

  const matchesBg = (gx, gy, tol) => {
    const lx = gx * step;
    const ly = gy * step;
    if (lx < 0 || ly < 0 || lx >= pw || ly >= ph) return false;
    const idx = (ly * pw + lx) * 4;
    return Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb) <= tol;
  };

  const pushSeed = (imgX, imgY) => {
    const gx = Math.round((imgX - px0) / step);
    const gy = Math.round((imgY - py0) / step);
    if (gx < 0 || gx >= gw || gy < 0 || gy >= gh) return;
    const k = gy * gw + gx;
    if (!visited[k] && matchesBg(gx, gy, 42)) {
      visited[k] = 1;
      qx.push(gx);
      qy.push(gy);
    }
  };

  for (let x = Math.floor(b.x0) - 3; x <= Math.ceil(b.x1) + 3; x += step) {
    pushSeed(x, b.y0 - 3);
    pushSeed(x, b.y1 + 3);
  }
  for (let y = Math.floor(b.y0) - 3; y <= Math.ceil(b.y1) + 3; y += step) {
    pushSeed(b.x0 - 3, y);
    pushSeed(b.x1 + 3, y);
  }

  if (qx.length === 0) return false;

  const maxVisited = Math.ceil((imgW * imgH * 0.085) / (step * step));
  let head = 0;
  let minGx = gw;
  let maxGx = -1;
  let minGy = gh;
  let maxGy = -1;

  while (head < qx.length) {
    const gx = qx[head];
    const gy = qy[head];
    head += 1;

    const imgX = px0 + gx * step;
    const imgY = py0 + gy * step;
    if (imgX <= 2 || imgX >= imgW - 3 || imgY <= 2 || imgY >= imgH - 3) {
      return false;
    }
    if (
      (gx === 0 && px0 > 0) ||
      (gx === gw - 1 && px1 < imgW) ||
      (gy === 0 && py0 > 0) ||
      (gy === gh - 1 && py1 < imgH)
    ) {
      return false;
    }
    if (qx.length > maxVisited) {
      return false;
    }

    if (gx < minGx) minGx = gx;
    if (gx > maxGx) maxGx = gx;
    if (gy < minGy) minGy = gy;
    if (gy > maxGy) maxGy = gy;

    const dirs = [
      [gx + 1, gy],
      [gx - 1, gy],
      [gx, gy + 1],
      [gx, gy - 1]
    ];
    for (let i = 0; i < 4; i += 1) {
      const nx = dirs[i][0];
      const ny = dirs[i][1];
      if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
      const nk = ny * gw + nx;
      if (!visited[nk] && matchesBg(nx, ny, 45)) {
        visited[nk] = 1;
        qx.push(nx);
        qy.push(ny);
      }
    }
  }

  if (qx.length < 4 || maxGx < minGx || maxGy < minGy) return false;

  const minX = px0 + minGx * step;
  const maxX = px0 + (maxGx + 1) * step;
  const minY = py0 + minGy * step;
  const maxY = py0 + (maxGy + 1) * step;
  const blobW = Math.max(1, maxX - minX);
  const blobH = Math.max(1, maxY - minY);
  const blobAspect = blobW / blobH;
  const textH = Math.max(1, b.y1 - b.y0);

  if (blobAspect < 0.38 || blobAspect > 2.25) return false;
  if (blobH < textH * 1.45) return false;
  if (hasAlignedTextSibling(region, allRegions, { x0: minX, y0: minY, x1: maxX, y1: maxY })) {
    return false;
  }

  return true;
}

function isLikelyPhotoSceneNoise(region, bgInfo, allRegions) {
  const s = String(region?.text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const nonSpace = s.replace(/\s+/g, '');
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length !== 1 || nonSpace.length > 8) return false;
  if (/^[$€£¥+\-\d.,%]+$/.test(nonSpace) || /[\u4e00-\u9fff]/.test(nonSpace)) return false;
  if (bgInfo?.isTextured !== true) return false;
  if (hasAlignedTextSibling(region, allRegions)) return false;

  const conf = typeof region.confidence === 'number' ? region.confidence : 100;
  const digitMixedLower = /^(?:\d[a-z]{2,}|[a-z]+\d[a-z]+)$/.test(nonSpace);
  const steepPhotoTilt = Math.abs(region.angle || 0) >= 0.08;
  return conf < 86 || digitMixedLower || steepPhotoTilt;
}

function filterLogoRegions(ctx, regions, imgW, imgH) {
  const properNounBrands = extractProperNounBrands(regions);
  return (regions || []).filter((region) => {
    if (!region || !region.bbox) return false;
    if (isLikelyLogoOrBrandText(region.text, region.bbox, imgW, imgH, { properNounBrands })) {
      return false;
    }
    const bgInfo = sampleDominantBorderColor(ctx, region.bbox, imgW, imgH);
    const isSceneNoise = isLikelyPhotoSceneNoise(region, bgInfo, regions);
    const inCompactBadge = isInsideCompactBadge(ctx, region, bgInfo.rgb, imgW, imgH, regions);
    const hasAdjacentGraphic = hasAdjacentLogoGraphic(ctx, region, bgInfo.rgb, imgW, imgH, regions);
    return !isLikelyLogoOrBrandText(region.text, region.bbox, imgW, imgH, {
      properNounBrands,
      isSceneNoise,
      inCompactBadge,
      hasAdjacentGraphic
    });
  });
}

function hasDividerBetweenLines(ctx, lineA, lineB, imgW, imgH) {
  const ox0 = Math.max(0, Math.round(Math.max(lineA.bbox.x0, lineB.bbox.x0)));
  const ox1 = Math.min(imgW, Math.round(Math.min(lineA.bbox.x1, lineB.bbox.x1)));
  const spanW = ox1 - ox0;
  if (spanW < 18) return false;

  const avgA = ((lineA.angle || 0) + (lineB.angle || 0)) / 2;
  const cosA = Math.cos(avgA);
  const sinA = Math.sin(avgA);
  const midCx = (ox0 + ox1) / 2;
  const cyA = lineA.orientedBox?.cy ?? (lineA.bbox.y0 + lineA.bbox.y1) / 2;
  const cyB = lineB.orientedBox?.cy ?? (lineB.bbox.y0 + lineB.bbox.y1) / 2;
  const hA = lineA.orientedBox?.h || Math.max(8, lineA.bbox.y1 - lineA.bbox.y0);
  const hB = lineB.orientedBox?.h || Math.max(8, lineB.bbox.y1 - lineB.bbox.y0);

  const perpCenterDist =
    Math.abs(avgA) >= 0.014
      ? -((lineB.orientedBox?.cx ?? midCx) - (lineA.orientedBox?.cx ?? midCx)) * sinA + (cyB - cyA) * cosA
      : cyB - cyA;
  const gapPx = perpCenterDist - (hA + hB) / 2;
  if (gapPx < 4) return false;

  const midCy = (cyA + cyB) / 2;
  const vHalf = Math.max(1, Math.floor((gapPx - 2) / 2));

  const stripX0 = Math.max(0, Math.floor(ox0 - 4));
  const stripY0 = Math.max(0, Math.floor(midCy - vHalf - Math.abs(sinA) * (spanW / 2) - 4));
  const stripX1 = Math.min(imgW, Math.ceil(ox1 + 4));
  const stripY1 = Math.min(imgH, Math.ceil(midCy + vHalf + Math.abs(sinA) * (spanW / 2) + 4));
  const sw = Math.max(1, stripX1 - stripX0);
  const sh = Math.max(1, stripY1 - stripY0);
  const data = ctx.getImageData(stripX0, stripY0, sw, sh).data;

  const rs = [];
  const gs = [];
  const bs = [];
  const stepPix = Math.max(1, Math.floor((sw * sh) / 160));
  for (let i = 0; i < sw * sh; i += stepPix) {
    const idx = i * 4;
    rs.push(data[idx]);
    gs.push(data[idx + 1]);
    bs.push(data[idx + 2]);
  }
  const mid = (arr) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)] ?? 255;
  };
  const br = mid(rs);
  const bg = mid(gs);
  const bb = mid(bs);

  const uStep = Math.max(2, Math.floor(spanW / 40));
  for (let dv = -vHalf; dv <= vHalf; dv += 1) {
    let hit = 0;
    let total = 0;
    for (let u = -spanW / 2; u <= spanW / 2; u += uStep) {
      const gx = Math.round(midCx + u * cosA - dv * sinA);
      const gy = Math.round(midCy + u * sinA + dv * cosA);
      const lx = gx - stripX0;
      const ly = gy - stripY0;
      if (lx < 0 || lx >= sw || ly < 0 || ly >= sh) continue;
      const idx = (ly * sw + lx) * 4;
      total += 1;
      if (Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb) >= 32) {
        hit += 1;
      }
    }
    if (total >= 8 && hit / total >= 0.55) {
      return true;
    }
  }
  return false;
}

function hasVerticalDividerBetween(ctx, regionA, regionB, imgW, imgH) {
  if (!regionA?.bbox || !regionB?.bbox) return false;
  const bgA = sampleDominantBorderColor(ctx, regionA.bbox, imgW, imgH).rgb;
  const bgB = sampleDominantBorderColor(ctx, regionB.bbox, imgW, imgH).rgb;
  if (Math.hypot(bgA[0] - bgB[0], bgA[1] - bgB[1], bgA[2] - bgB[2]) >= 40) {
    return true;
  }

  const leftRegion = regionA.bbox.x0 <= regionB.bbox.x0 ? regionA : regionB;
  const rightRegion = leftRegion === regionA ? regionB : regionA;
  const gapX = rightRegion.bbox.x0 - leftRegion.bbox.x1;
  if (gapX < 4) return false;

  const oy0 = Math.max(0, Math.round(Math.max(leftRegion.bbox.y0, rightRegion.bbox.y0)));
  const oy1 = Math.min(imgH, Math.round(Math.min(leftRegion.bbox.y1, rightRegion.bbox.y1)));
  const sh = oy1 - oy0;
  if (sh < 6) return false;

  const stripX0 = Math.max(0, Math.ceil(leftRegion.bbox.x1) + 1);
  const stripX1 = Math.min(imgW, Math.floor(rightRegion.bbox.x0) - 1);
  const sw = stripX1 - stripX0;
  if (sw < 1) return false;

  const data = ctx.getImageData(stripX0, oy0, sw, sh).data;
  const rs = [];
  const gs = [];
  const bs = [];
  const stepPix = Math.max(1, Math.floor((sw * sh) / 120));
  for (let i = 0; i < sw * sh; i += stepPix) {
    const idx = i * 4;
    rs.push(data[idx]);
    gs.push(data[idx + 1]);
    bs.push(data[idx + 2]);
  }
  const mid = (arr) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)] ?? 255;
  };
  const br = mid(rs);
  const bg = mid(gs);
  const bb = mid(bs);

  const rowStep = Math.max(1, Math.floor(sh / 16));
  for (let lx = 0; lx < sw; lx += 1) {
    let hit = 0;
    let total = 0;
    for (let ly = 0; ly < sh; ly += rowStep) {
      const idx = (ly * sw + lx) * 4;
      total += 1;
      if (Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb) >= 32) {
        hit += 1;
      }
    }
    if (total >= 4 && hit / total >= 0.55) {
      return true;
    }
  }
  return false;
}

function hasLeftBulletIcon(ctx, region, bgRgb, imgW, imgH) {
  if (!region?.bbox) return false;
  const b = region.bbox;
  const bh = Math.max(1, Math.round(b.y1 - b.y0));
  const size = Math.min(26, Math.max(10, Math.round(bh * 1.1)));
  const x1 = Math.max(0, Math.round(b.x0 - 3));
  const x0 = Math.max(0, Math.round(x1 - size));
  const y0 = Math.max(0, Math.round(b.y0 - 2));
  const y1 = Math.min(imgH, Math.round(b.y1 + 2));
  const sw = x1 - x0;
  const sh = y1 - y0;
  if (sw < 6 || sh < 6) return false;

  const data = ctx.getImageData(x0, y0, sw, sh).data;
  const [br, bg, bb] = bgRgb;
  const total = sw * sh;
  let ink = 0;
  const colInk = new Uint8Array(sw);
  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      const idx = (y * sw + x) * 4;
      if (Math.hypot(data[idx] - br, data[idx + 1] - bg, data[idx + 2] - bb) >= 45) {
        ink += 1;
        colInk[x] = 1;
      }
    }
  }
  const inkRatio = ink / total;
  if (inkRatio < 0.12 || inkRatio > 0.65) return false;

  // Reject continuous vertical card borders: ink in top strip, middle, AND bottom strip in same column
  const topY0 = Math.max(0, Math.round(b.y0 - 5));
  const topY1 = Math.max(0, Math.round(b.y0 - 2));
  const botY0 = Math.min(imgH, Math.round(b.y1 + 2));
  const botY1 = Math.min(imgH, Math.round(b.y1 + 5));
  if (topY1 - topY0 >= 2 && botY1 - botY0 >= 2) {
    const topH = topY1 - topY0;
    const botH = botY1 - botY0;
    const topData = ctx.getImageData(x0, topY0, sw, topH).data;
    const botData = ctx.getImageData(x0, botY0, sw, botH).data;
    for (let x = 0; x < sw; x += 1) {
      if (!colInk[x]) continue;
      let hasTop = false;
      let hasBot = false;
      for (let dx = -1; dx <= 1; dx += 1) {
        const cx = x + dx;
        if (cx < 0 || cx >= sw) continue;
        for (let ty = 0; ty < topH && !hasTop; ty += 1) {
          const ti = (ty * sw + cx) * 4;
          if (Math.hypot(topData[ti] - br, topData[ti + 1] - bg, topData[ti + 2] - bb) >= 45) {
            hasTop = true;
          }
        }
        for (let by = 0; by < botH && !hasBot; by += 1) {
          const bi = (by * sw + cx) * 4;
          if (Math.hypot(botData[bi] - br, botData[bi + 1] - bg, botData[bi + 2] - bb) >= 45) {
            hasBot = true;
          }
        }
      }
      if (hasTop && hasBot) return false;
    }
  }

  return true;
}

/**
 * Sample text color and glyph ink metrics before erasing, then erase each word bbox
 * with per-column non-text background interpolation and feathered stroke-mask inpainting.
 */
function buildInpaintedBackground(srcCanvas, regions) {
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcCanvas, 0, 0);

  // Sample colors, alignment safe bounds, and glyph metrics first before mutating canvas pixels
  const flatOps = [];
  regions.forEach((region) => {
    const bgInfo = sampleDominantBorderColor(ctx, region.bbox, w, h);
    region.bgColor = bgInfo.rgb;
    region.isTexturedBg = bgInfo.isTextured;
    region.textColor = sampleTextColor(ctx, region.eraseRects, bgInfo.rgb, w, h);
    const { inkHeight, coreHeight, isBold } = measureInkMetrics(ctx, region.eraseRects, bgInfo.rgb, w, h);
    region.inkHeight = inkHeight;
    region.coreHeight = coreHeight;
    region.isBold = isBold;
    const { safeX0, safeX1 } = probeSafeHorizontalBounds(ctx, region, bgInfo.rgb, w, h, regions);
    region.safeX0 = safeX0;
    region.safeX1 = safeX1;

    const textColorRgb = parseRgbString(region.textColor);
    const pad = Math.min(6, Math.max(3, Math.round((region.medianWordHeight || 14) * 0.22)));
    region.eraseRects.forEach((rect) => {
      const rectBg = sampleDominantBorderColor(ctx, rect, w, h);
      flatOps.push({
        rect,
        pad,
        rectBg,
        textColorRgb,
        isTexturedBg: Boolean(region.isTexturedBg || rectBg.isTextured)
      });
    });
  });

  for (let i = 0; i < flatOps.length; i += 1) {
    const op = flatOps[i];
    const remainingRects = flatOps.slice(i + 1).map((o) => o.rect);
    eraseWithCloneInpaint(ctx, op.rect, op.pad, w, h, op.rectBg.rgb, {
      textColorRgb: op.textColorRgb,
      isTexturedBg: op.isTexturedBg,
      remainingRects
    });
  }

  return canvas.toDataURL('image/jpeg', 0.95);
}

async function composeTranslatedImage(cleanedDataUrl, regions) {
  const img = await loadImage(cleanedDataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const renderScale = Math.max(w, h) < 1100 ? 2 : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * renderScale);
  canvas.height = Math.round(h * renderScale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(renderScale, renderScale);
  ctx.drawImage(img, 0, 0, w, h);

  const fontFamily = '"Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';
  const regionList = regions || [];
  const missingAlign = regionList.filter((r) => r && !r.align);
  if (missingAlign.length > 0) {
    inferRegionAlignments(missingAlign, w);
  }

  const computedFonts = regionList.map((region) => {
    if (!region || !region.bbox) return 14;
    const lineCount = Math.max(1, region.lineCount || 1);
    const drawY = Math.max(2, Math.min(h - 6, Math.round(region.bbox.y0)));
    const rawBboxH = Math.max(4, Math.min(Math.round(region.bbox.y1) - drawY, h - drawY - 2));
    const singleLineH = region.orientedBox?.h
      ? Math.max(4, region.orientedBox.h / lineCount)
      : Math.max(4, rawBboxH / lineCount);
    return computeMatchedFontSize({
      inkHeight: region.inkHeight,
      coreHeight: region.coreHeight,
      medianWordHeight: region.medianWordHeight,
      bboxH: singleLineH,
      text: region.text
    });
  });

  const groupBuckets = new Map();
  regionList.forEach((region, idx) => {
    if (!region || region.groupId === undefined) return;
    if (!groupBuckets.has(region.groupId)) groupBuckets.set(region.groupId, []);
    groupBuckets.get(region.groupId).push(idx);
  });

  groupBuckets.forEach((idxs) => {
    if (idxs.length < 2) return;
    const fonts = idxs.map((idx) => computedFonts[idx]).slice().sort((a, b) => a - b);
    const minF = fonts[0];
    const maxF = fonts[fonts.length - 1];
    if (minF > 0 && maxF <= minF * 1.22) {
      const medF = fonts[Math.floor(fonts.length / 2)];
      idxs.forEach((idx) => {
        computedFonts[idx] = medF;
      });
    }
  });

  regionList.forEach((region, idx) => {
    if (!region.translatedText || !region.bbox) return;
    const displayText = formatTranslatedChinese(region.translatedText);
    if (!displayText) return;

    const origX0 = Math.max(2, Math.min(w - 8, Math.round(region.bbox.x0)));
    const origX1 = Math.max(origX0 + 6, Math.min(w - 2, Math.round(region.bbox.x1)));
    const drawY = Math.max(2, Math.min(h - 6, Math.round(region.bbox.y0)));
    const origW = Math.max(6, origX1 - origX0);
    const bboxH = Math.max(6, Math.min(Math.round(region.bbox.y1) - drawY, h - drawY - 2));

    const targetFont = computedFonts[idx];
    const minFitFont = Math.max(5, Math.min(8, Math.floor(targetFont * 0.65)));
    const weight = region.isBold === true ? '700' : '400';
    const align = region.align || 'left';
    const lineCount = Math.max(1, region.lineCount || 1);

    const measure = (str, size) => {
      ctx.font = `${weight} ${size}px ${fontFamily}`;
      return ctx.measureText(str).width;
    };

    const safeX0 = typeof region.safeX0 === 'number' ? Math.max(4, region.safeX0) : origX0;
    const safeX1 = typeof region.safeX1 === 'number' ? Math.min(w - 4, region.safeX1) : origX1;
    const neededW = measure(displayText, targetFont);

    const ob = region.orientedBox;
    const isTilted = ob && Math.abs(ob.angle || 0) >= 0.014;

    const [tr, tg, tb] = parseRgbString(region.textColor);
    const [br, bg, bb] = Array.isArray(region.bgColor) ? region.bgColor : [255, 255, 255];
    const fgLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
    const contrast = Math.hypot(tr - br, tg - bg, tb - bb);
    const needsShadow = Boolean(region.isTexturedBg) && contrast >= 75;
    const needsOutline = contrast < 75;

    ctx.fillStyle = region.textColor || '#111111';
    ctx.textAlign = align;

    if (isTilted) {
      const baseW = Math.max(12, ob.w);
      const baseH = Math.max(12, ob.h);
      const extraLeft = Math.max(0, origX0 - safeX0);
      const extraRight = Math.max(0, safeX1 - origX1);
      let drawW = baseW;
      if (lineCount === 1 && neededW > baseW * 1.02) {
        if (align === 'right') drawW = Math.min(baseW + extraLeft, Math.ceil(neededW) + 4);
        else if (align === 'center') drawW = Math.min(baseW + Math.min(extraLeft, extraRight) * 2, Math.ceil(neededW) + 4);
        else drawW = Math.min(baseW + extraRight, Math.ceil(neededW) + 4);
      } else if (lineCount >= 2) {
        const perLineNeed = Math.ceil(neededW / lineCount) + 8;
        if (perLineNeed > baseW) {
          if (align === 'right') drawW = Math.min(baseW + extraLeft, perLineNeed);
          else if (align === 'center') drawW = Math.min(baseW + Math.min(extraLeft, extraRight) * 2, perLineNeed);
          else drawW = Math.min(baseW + extraRight, perLineNeed);
        }
      }

      const maxBoxH = Math.max(baseH, Math.round(targetFont * 1.18 * lineCount));
      const { fontSize, lines } = fitTextInBox(measure, displayText, drawW, maxBoxH, {
        preferredFont: targetFont,
        maxFont: targetFont,
        minFont: minFitFont
      });

      ctx.font = `${weight} ${fontSize}px ${fontFamily}`;
      ctx.textBaseline = 'middle';

      const lineHeight = fontSize * 1.2;
      const totalH = lines.length * lineHeight;
      const clipH = Math.max(baseH, totalH) + 6;
      const localX0 =
        align === 'right' ? baseW / 2 - drawW : align === 'center' ? -drawW / 2 : -baseW / 2;
      const anchorLocalX =
        align === 'right' ? baseW / 2 : align === 'center' ? 0 : -baseW / 2;

      ctx.save();
      ctx.translate(ob.cx, ob.cy);
      ctx.rotate(ob.angle);
      ctx.beginPath();
      ctx.rect(localX0 - 2, -clipH / 2, drawW + 4, clipH);
      ctx.clip();
      if (needsShadow) {
        ctx.shadowColor = fgLum > 140 ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.65)';
        ctx.shadowBlur = Math.max(3, Math.round(fontSize * 0.16));
        ctx.shadowOffsetY = 1;
      } else if (needsOutline) {
        ctx.strokeStyle = fgLum > 140 ? 'rgba(0,0,0,0.78)' : 'rgba(255,255,255,0.88)';
        ctx.lineWidth = Math.max(1.5, Math.round(fontSize * 0.1));
        ctx.lineJoin = 'round';
      }
      lines.forEach((lineText, lineIdx) => {
        const yOff = (lineIdx - (lines.length - 1) / 2) * lineHeight;
        if (needsOutline) ctx.strokeText(lineText, anchorLocalX, yOff);
        ctx.fillText(lineText, anchorLocalX, yOff);
      });
      ctx.restore();
      return;
    }

    let drawX0 = origX0;
    let drawX1 = origX1;
    if (lineCount === 1 && neededW > origW * 1.02) {
      if (align === 'right') {
        drawX0 = Math.min(origX0, Math.max(safeX0, origX1 - Math.ceil(neededW) - 4));
      } else if (align === 'center') {
        const midX = (origX0 + origX1) / 2;
        const halfNeed = Math.ceil(neededW / 2) + 2;
        drawX0 = Math.min(origX0, Math.max(safeX0, Math.round(midX - halfNeed)));
        drawX1 = Math.max(origX1, Math.min(safeX1, Math.round(midX + halfNeed)));
      } else {
        drawX1 = Math.max(origX1, Math.min(safeX1, origX0 + Math.ceil(neededW) + 4));
      }
    } else if (lineCount >= 2) {
      const perLineNeed = Math.ceil(neededW / lineCount) + 8;
      if (perLineNeed > origW) {
        if (align === 'right') {
          drawX0 = Math.min(origX0, Math.max(safeX0, origX1 - perLineNeed));
        } else if (align === 'center') {
          const midX = (origX0 + origX1) / 2;
          const halfNeed = Math.ceil(perLineNeed / 2);
          drawX0 = Math.min(origX0, Math.max(safeX0, Math.round(midX - halfNeed)));
          drawX1 = Math.max(origX1, Math.min(safeX1, Math.round(midX + halfNeed)));
        } else {
          drawX1 = Math.max(origX1, Math.min(safeX1, origX0 + perLineNeed));
        }
      }
    }

    const allowedW = Math.max(6, drawX1 - drawX0);
    const maxBoxH = Math.max(bboxH, Math.round(targetFont * 1.18 * lineCount));
    const { fontSize, lines } = fitTextInBox(measure, displayText, allowedW, maxBoxH, {
      preferredFont: targetFont,
      maxFont: targetFont,
      minFont: minFitFont
    });

    ctx.font = `${weight} ${fontSize}px ${fontFamily}`;
    ctx.textBaseline = 'top';

    const lineHeight = fontSize * 1.2;
    const totalH = lines.length * lineHeight;
    const startY = Math.max(drawY, drawY + (bboxH - totalH) / 2);
    const clipH = Math.min(h - drawY + 2, Math.max(bboxH, totalH) + 4);
    const anchorX = align === 'center' ? (drawX0 + drawX1) / 2 : align === 'right' ? drawX1 : drawX0;

    ctx.save();
    ctx.beginPath();
    ctx.rect(drawX0 - 2, drawY - 2, allowedW + 4, clipH);
    ctx.clip();
    if (needsShadow) {
      ctx.shadowColor = fgLum > 140 ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.65)';
      ctx.shadowBlur = Math.max(3, Math.round(fontSize * 0.16));
      ctx.shadowOffsetY = 1;
    } else if (needsOutline) {
      ctx.strokeStyle = fgLum > 140 ? 'rgba(0,0,0,0.78)' : 'rgba(255,255,255,0.88)';
      ctx.lineWidth = Math.max(1.5, Math.round(fontSize * 0.1));
      ctx.lineJoin = 'round';
    }
    lines.forEach((lineText, lineIdx) => {
      const ly = startY + lineIdx * lineHeight;
      if (needsOutline) ctx.strokeText(lineText, anchorX, ly);
      ctx.fillText(lineText, anchorX, ly);
    });
    ctx.restore();
  });

  return canvas.toDataURL('image/jpeg', 0.95);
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
      const srcCanvas = document.createElement('canvas');
      srcCanvas.width = img.naturalWidth;
      srcCanvas.height = img.naturalHeight;
      const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
      srcCtx.drawImage(img, 0, 0);

      let regions = [];
      let ocrEngine = 'paddleocr-v4';
      let paddleInstance = null;

      try {
        paddleInstance = await getPaddleOcr();
        const paddleRes = await paddleInstance.ocr(srcCanvas);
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

      regions = filterLogoRegions(srcCtx, regions, img.naturalWidth, img.naturalHeight);

      if (regions.length === 0) {
        sendResponse({ ok: false, error: '未在图片中识别到清晰可翻译文字' });
        return;
      }

      const bulletCache = new WeakMap();
      const isBulletLine = (r) => {
        if (bulletCache.has(r)) return bulletCache.get(r);
        const bgInfo = sampleDominantBorderColor(srcCtx, r.bbox, img.naturalWidth, img.naturalHeight);
        const res = hasLeftBulletIcon(srcCtx, r, bgInfo.rgb, img.naturalWidth, img.naturalHeight);
        bulletCache.set(r, res);
        return res;
      };

      const lineColorCache = new WeakMap();
      const getLineTextColorRgb = (r) => {
        if (lineColorCache.has(r)) return lineColorCache.get(r);
        const bgInfo = sampleDominantBorderColor(srcCtx, r.bbox, img.naturalWidth, img.naturalHeight);
        const rects = Array.isArray(r.eraseRects) && r.eraseRects.length > 0 ? r.eraseRects : [r.bbox];
        const colStr = sampleTextColor(srcCtx, rects, bgInfo.rgb, img.naturalWidth, img.naturalHeight);
        const rgb = parseRgbString(colStr);
        lineColorCache.set(r, rgb);
        return rgb;
      };

      regions = mergeParagraphRegions(regions, img.naturalWidth, {
        canMergeSameLine: (a, b) =>
          !hasVerticalDividerBetween(srcCtx, a, b, img.naturalWidth, img.naturalHeight),
        canMerge: (a, b) => {
          if (hasDividerBetweenLines(srcCtx, a, b, img.naturalWidth, img.naturalHeight)) return false;
          if (isBulletLine(a) && isBulletLine(b)) return false;
          const ca = getLineTextColorRgb(a);
          const cb = getLineTextColorRgb(b);
          return Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]) < 95;
        }
      });
      const cleanedDataUrl = buildInpaintedBackground(srcCanvas, regions);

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
