import Tesseract from '../../vendor/tesseract/tesseract.esm.min.js';
import * as esearchOcr from '../../vendor/onnx/esearch-ocr.js';
import * as ort from '../../vendor/onnx/ort.min.mjs';
import {
  computeMatchedFontSize,
  computeOcrScale,
  filterNoiseWords,
  fitTextInBox,
  formatTranslatedChinese,
  inferRegionAlignments,
  isLikelyCodeLine,
  mergeParagraphRegions,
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
    if (Math.abs(otherMidY - midY) >= bboxH * 0.75) return;
    if (other.bbox.x1 <= bbox.x0 + 4) {
      hardMinX = Math.max(hardMinX, Math.floor(other.bbox.x1) + 6);
    }
    if (other.bbox.x0 >= bbox.x1 - 4) {
      hardMaxX = Math.min(hardMaxX, Math.ceil(other.bbox.x0) - 6);
    }
  });

  const maxExpand = Math.min(Math.max(40, Math.round(bboxW * 0.9)), 140);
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

function eraseWithStrokeMask(ctx, x0, y0, x1, y1, bgRgb) {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const sw = Math.max(1, Math.ceil(x1) - sx);
  const sh = Math.max(1, Math.ceil(y1) - sy);
  const imgData = ctx.getImageData(sx, sy, sw, sh);
  const d = imgData.data;
  const [br, bg, bb] = bgRgb;

  const mask = new Uint8Array(sw * sh);
  for (let i = 0; i < sw * sh; i += 1) {
    const idx = i * 4;
    const dist = Math.hypot(d[idx] - br, d[idx + 1] - bg, d[idx + 2] - bb);
    if (dist >= 36) {
      mask[i] = 1;
    }
  }

  const dilated = new Uint8Array(mask);
  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      const i = y * sw + x;
      if (!mask[i]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= sh) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= sw) continue;
          dilated[ny * sw + nx] = 1;
        }
      }
    }
  }

  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      const i = y * sw + x;
      if (!dilated[i]) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let count = 0;
      for (let dy = -2; dy <= 2; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= sh) continue;
        for (let dx = -2; dx <= 2; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= sw) continue;
          const ni = ny * sw + nx;
          if (!dilated[ni]) {
            const pIdx = ni * 4;
            sr += d[pIdx];
            sg += d[pIdx + 1];
            sb += d[pIdx + 2];
            count += 1;
          }
        }
      }
      const pOut = i * 4;
      if (count > 0) {
        d[pOut] = Math.round((sr / count) * 0.65 + br * 0.35);
        d[pOut + 1] = Math.round((sg / count) * 0.65 + bg * 0.35);
        d[pOut + 2] = Math.round((sb / count) * 0.65 + bb * 0.35);
      } else {
        d[pOut] = br;
        d[pOut + 1] = bg;
        d[pOut + 2] = bb;
      }
    }
  }

  ctx.putImageData(imgData, sx, sy);
}

/**
 * Sample text color and glyph ink metrics before erasing, then erase each word bbox
 * with 4-side dominant color fill (or stroke-mask inpainting on textured backgrounds).
 */
function buildInpaintedBackground(img, regions) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);

  inferRegionAlignments(regions, w);

  // Sample colors, alignment safe bounds, and glyph metrics first before mutating canvas pixels
  const prepared = regions.map((region) => {
    const bgInfo = sampleDominantBorderColor(ctx, region.bbox, w, h);
    region.bgColor = bgInfo.rgb;
    region.isTexturedBg = bgInfo.isTextured;
    region.textColor = sampleTextColor(ctx, region.eraseRects, bgInfo.rgb, w, h);
    const { inkHeight, isBold } = measureInkMetrics(ctx, region.eraseRects, bgInfo.rgb, w, h);
    region.inkHeight = inkHeight;
    region.isBold = isBold;
    const { safeX0, safeX1 } = probeSafeHorizontalBounds(ctx, region, bgInfo.rgb, w, h, regions);
    region.safeX0 = safeX0;
    region.safeX1 = safeX1;

    const pad = Math.min(5, Math.max(2, Math.round((region.medianWordHeight || 14) * 0.14)));
    const eraseOps = region.eraseRects.map((rect) => {
      const x0 = Math.max(0, rect.x0 - pad);
      const y0 = Math.max(0, rect.y0 - pad);
      const x1 = Math.min(w, rect.x1 + pad);
      const y1 = Math.min(h, rect.y1 + pad);
      const rectBg = sampleDominantBorderColor(ctx, rect, w, h);
      return { x0, y0, x1, y1, rectBg };
    });
    return eraseOps;
  });

  prepared.forEach((eraseOps) => {
    eraseOps.forEach(({ x0, y0, x1, y1, rectBg }) => {
      if (rectBg.isTextured) {
        eraseWithStrokeMask(ctx, x0, y0, x1, y1, rectBg.rgb);
      } else {
        const [r, g, b] = rectBg.rgb;
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      }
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
  inferRegionAlignments(regionList, w);

  const computedFonts = regionList.map((region) => {
    if (!region || !region.bbox) return 14;
    const drawY = Math.max(2, Math.min(h - 14, Math.round(region.bbox.y0)));
    const bboxH = Math.max(12, Math.min(Math.round(region.bbox.y1) - drawY, h - drawY - 4));
    return computeMatchedFontSize({
      inkHeight: region.inkHeight,
      medianWordHeight: region.medianWordHeight,
      bboxH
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

    const origX0 = Math.max(4, Math.min(w - 16, Math.round(region.bbox.x0)));
    const origX1 = Math.max(origX0 + 12, Math.min(w - 4, Math.round(region.bbox.x1)));
    const drawY = Math.max(2, Math.min(h - 14, Math.round(region.bbox.y0)));
    const origW = Math.max(12, origX1 - origX0);
    const bboxH = Math.max(12, Math.min(Math.round(region.bbox.y1) - drawY, h - drawY - 4));

    const targetFont = computedFonts[idx];
    const weight = region.isBold === false ? '600' : 'bold';
    const align = region.align || 'left';
    const lineCount = Math.max(1, region.lineCount || 1);

    const measure = (str, size) => {
      ctx.font = `${weight} ${size}px ${fontFamily}`;
      return ctx.measureText(str).width;
    };

    const safeX0 = typeof region.safeX0 === 'number' ? Math.max(4, region.safeX0) : origX0;
    const safeX1 = typeof region.safeX1 === 'number' ? Math.min(w - 4, region.safeX1) : origX1;
    const neededW = measure(displayText, targetFont);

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

    const allowedW = Math.max(12, drawX1 - drawX0);
    const maxBoxH = Math.max(bboxH, Math.round(targetFont * 1.25 * lineCount));
    const { fontSize, lines } = fitTextInBox(measure, displayText, allowedW, maxBoxH, {
      preferredFont: targetFont,
      maxFont: Math.round(targetFont * 1.05)
    });

    ctx.font = `${weight} ${fontSize}px ${fontFamily}`;
    ctx.fillStyle = region.textColor || '#111111';
    ctx.textBaseline = 'top';
    ctx.textAlign = align;

    const lineHeight = fontSize * 1.2;
    const totalH = lines.length * lineHeight;
    const startY = Math.max(drawY, drawY + (bboxH - totalH) / 2);
    const clipH = Math.min(h - drawY + 2, Math.max(bboxH, totalH) + 4);
    const anchorX = align === 'center' ? (drawX0 + drawX1) / 2 : align === 'right' ? drawX1 : drawX0;

    const [tr, tg, tb] = parseRgbString(region.textColor);
    const [br, bg, bb] = Array.isArray(region.bgColor) ? region.bgColor : [255, 255, 255];
    const fgLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
    const contrast = Math.hypot(tr - br, tg - bg, tb - bb);
    const needsStroke = Boolean(region.isTexturedBg) || contrast < 95;

    ctx.save();
    if (region.angle && Math.abs(region.angle) > 0.05) {
      const centerY = drawY + bboxH / 2;
      ctx.translate(anchorX, centerY);
      ctx.rotate(region.angle);
      if (needsStroke) {
        ctx.strokeStyle = fgLum > 140 ? 'rgba(0,0,0,0.78)' : 'rgba(255,255,255,0.88)';
        ctx.lineWidth = Math.max(1.5, Math.round(fontSize * 0.1));
        ctx.lineJoin = 'round';
      }
      lines.forEach((lineText, lineIdx) => {
        const yOff = startY - centerY + lineIdx * lineHeight;
        if (needsStroke) ctx.strokeText(lineText, 0, yOff);
        ctx.fillText(lineText, 0, yOff);
      });
    } else {
      ctx.beginPath();
      ctx.rect(drawX0 - 2, drawY - 2, allowedW + 4, clipH);
      ctx.clip();
      if (needsStroke) {
        ctx.strokeStyle = fgLum > 140 ? 'rgba(0,0,0,0.78)' : 'rgba(255,255,255,0.88)';
        ctx.lineWidth = Math.max(1.5, Math.round(fontSize * 0.1));
        ctx.lineJoin = 'round';
      }
      lines.forEach((lineText, lineIdx) => {
        const ly = startY + lineIdx * lineHeight;
        if (needsStroke) ctx.strokeText(lineText, anchorX, ly);
        ctx.fillText(lineText, anchorX, ly);
      });
    }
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

      regions = mergeParagraphRegions(regions, img.naturalWidth);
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
