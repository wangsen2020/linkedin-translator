import Tesseract from '../../vendor/tesseract/tesseract.esm.min.js';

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
    }).catch((err) => {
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

function extractCleanRegions(blocks) {
  const regions = [];
  (blocks || []).forEach((block) => {
    (block.paragraphs || []).forEach((para) => {
      const rawText = String(para.text || '')
        .replace(/\s+/g, ' ')
        .trim();
      const conf = typeof para.confidence === 'number' ? para.confidence : 0;
      if (conf < 45 || rawText.length < 2 || !/[A-Za-z0-9]{2,}/.test(rawText)) {
        return;
      }
      if (para.bbox) {
        regions.push({
          text: rawText,
          bbox: {
            x0: para.bbox.x0,
            y0: para.bbox.y0,
            x1: para.bbox.x1,
            y1: para.bbox.y1
          }
        });
      }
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

/**
 * Erase original English text in each bbox using a gradient of its top/bottom border colors,
 * keeping the rest of the image background completely intact.
 */
function buildInpaintedBackground(img, regions) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);

  regions.forEach((region) => {
    const pad = 2;
    const x0 = Math.max(0, region.bbox.x0 - pad);
    const y0 = Math.max(0, region.bbox.y0 - pad);
    const x1 = Math.min(w, region.bbox.x1 + pad);
    const y1 = Math.min(h, region.bbox.y1 + pad);

    const [r1, g1, b1] = sampleRowColor(ctx, x0, x1, y0 - 2, w, h);
    const [r2, g2, b2] = sampleRowColor(ctx, x0, x1, y1 + 2, w, h);

    const grad = ctx.createLinearGradient(0, y0, 0, y1);
    grad.addColorStop(0, `rgb(${r1},${g1},${b1})`);
    grad.addColorStop(1, `rgb(${r2},${g2},${b2})`);
    ctx.fillStyle = grad;
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);

    const avgLum = (0.299 * (r1 + r2) + 0.587 * (g1 + g2) + 0.114 * (b1 + b2)) / 2;
    region.textColor = avgLum < 140 ? '#ffffff' : '#111827';
  });

  return canvas.toDataURL('image/jpeg', 0.92);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'OCR_IMAGE') {
    return false;
  }

  (async () => {
    const { dataUrl } = message.payload || {};
    if (!dataUrl) {
      sendResponse({ ok: false, error: 'Missing image dataUrl' });
      return;
    }

    const [img, worker] = await Promise.all([loadImage(dataUrl), getOcrWorker()]);
    const { data } = await worker.recognize(dataUrl, {}, { blocks: true });
    const regions = extractCleanRegions(data?.blocks);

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
});
