import fs from 'node:fs';
import path from 'node:path';

function syncGroup(targetRel, files) {
  const targetDir = path.resolve(targetRel);
  fs.mkdirSync(targetDir, { recursive: true });
  files.forEach(([src, dest]) => {
    fs.copyFileSync(path.resolve(src), path.join(targetDir, dest));
  });
  console.log(`Synced ${files.length} files to ${targetDir}`);
}

syncGroup('vendor/tesseract', [
  ['node_modules/tesseract.js/dist/tesseract.esm.min.js', 'tesseract.esm.min.js'],
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js']
]);

syncGroup('vendor/onnx', [
  ['node_modules/esearch-ocr/dist/esearch-ocr.js', 'esearch-ocr.js'],
  ['node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs', 'ort.min.mjs'],
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.mjs'],
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm', 'ort-wasm-simd-threaded.asyncify.wasm'],
  ['node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_det_infer.onnx', 'det.onnx'],
  ['node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_rec_infer.onnx', 'rec.onnx'],
  ['node_modules/@gutenye/ocr-models/assets/ppocr_keys_v1.txt', 'ppocr_keys_v1.txt']
]);
