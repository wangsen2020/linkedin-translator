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

    const worker = await getOcrWorker();
    const { data } = await worker.recognize(dataUrl);
    const text = String(data?.text || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!text) {
      sendResponse({ ok: false, error: '未在图片中识别到可翻译文字' });
      return;
    }

    sendResponse({ ok: true, text });
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'OCR recognition failed' });
  });

  return true;
});
