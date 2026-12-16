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

function getImageDimensions(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('Failed to measure image dimensions'));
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

    const [{ width, height }, worker] = await Promise.all([
      getImageDimensions(dataUrl),
      getOcrWorker()
    ]);

    const { data } = await worker.recognize(dataUrl, {}, { blocks: true });
    const regions = extractCleanRegions(data?.blocks);

    if (regions.length === 0) {
      sendResponse({ ok: false, error: '未在图片中识别到清晰可翻译文字' });
      return;
    }

    sendResponse({
      ok: true,
      imageWidth: width,
      imageHeight: height,
      regions
    });
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'OCR recognition failed' });
  });

  return true;
});
