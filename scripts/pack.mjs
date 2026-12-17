import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const rootDir = process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

if (manifest.version !== pkg.version) {
  throw new Error(`Version mismatch: manifest=${manifest.version}, package=${pkg.version}`);
}

const version = manifest.version;
const distDir = path.join(rootDir, 'dist');
const stageDir = path.join(distDir, `stage-${version}`);
const zipPath = path.join(distDir, `linkedin-translator-${version}.zip`);

fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(stageDir, { recursive: true });

const entries = ['manifest.json', '_locales', 'assets', 'src', 'vendor'];
for (const rel of entries) {
  const srcPath = path.join(rootDir, rel);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing required package entry: ${rel}`);
  }
  fs.cpSync(srcPath, path.join(stageDir, rel), { recursive: true });
}

if (!fs.existsSync(path.join(stageDir, 'vendor', 'onnx', 'det.onnx'))) {
  throw new Error('Missing vendor/onnx/det.onnx. Run npm run postinstall first.');
}

// Use Windows built-in tar.exe or PowerShell Compress-Archive to create ZIP with forward-slash entries and root manifest.json.
try {
  execFileSync('tar.exe', ['-a', '-c', '-f', zipPath, '-C', stageDir, ...entries], {
    stdio: 'inherit'
  });
} catch {
  const psStage = path.join(stageDir, '*');
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${psStage.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
    ],
    { stdio: 'inherit' }
  );
}

fs.rmSync(stageDir, { recursive: true, force: true });

const listing = execFileSync('tar.exe', ['-t', '-f', zipPath], { encoding: 'utf8' })
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

if (!listing.includes('manifest.json')) {
  throw new Error(`Packaged ZIP missing root manifest.json! Found top entries: ${listing.slice(0, 10).join(', ')}`);
}

const bytes = fs.readFileSync(zipPath);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

console.log(
  JSON.stringify(
    {
      ok: true,
      version,
      zipPath,
      sizeBytes: bytes.length,
      sizeMB: Number((bytes.length / (1024 * 1024)).toFixed(2)),
      sha256
    },
    null,
    2
  )
);
