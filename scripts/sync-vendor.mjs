import fs from 'node:fs';
import path from 'node:path';

const targetDir = path.resolve('vendor/tesseract');
fs.mkdirSync(targetDir, { recursive: true });

const filesToCopy = [
  ['node_modules/tesseract.js/dist/tesseract.esm.min.js', 'tesseract.esm.min.js'],
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js']
];

filesToCopy.forEach(([src, dest]) => {
  fs.copyFileSync(path.resolve(src), path.join(targetDir, dest));
});

console.log(`Synced ${filesToCopy.length} tesseract vendor files to ${targetDir}`);
