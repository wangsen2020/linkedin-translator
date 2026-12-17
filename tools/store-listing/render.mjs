import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const outDir = path.join(rootDir, 'tools', 'store-listing', 'out');
fs.mkdirSync(outDir, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const rel = urlPath === '/' ? 'tools/store-listing/showcase.html' : urlPath.replace(/^\/+/, '');
  const full = path.join(rootDir, rel);
  if (!full.startsWith(rootDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(full).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

async function cdpCall(ws, method, params = {}) {
  const id = Math.floor(Math.random() * 1e9);
  return new Promise((resolve, reject) => {
    const h = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) {
        ws.removeEventListener('message', h);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolve(m.result);
      }
    };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const bVer = await (await fetch('http://127.0.0.1:9222/json/version')).json();
const bWs = new WebSocket(bVer.webSocketDebuggerUrl);
await new Promise((r) => (bWs.onopen = r));

const specs = [
  { shot: '1', out: 'shot1-feed.jpg', width: 1280, height: 800 },
  { shot: '2', out: 'shot2-image.jpg', width: 1280, height: 800 },
  { shot: '3', out: 'shot3-settings.jpg', width: 1280, height: 800 },
  { shot: 'promo', out: 'promo-small.jpg', width: 440, height: 280 }
];

for (const spec of specs) {
  const url = `http://127.0.0.1:${port}/tools/store-listing/showcase.html?shot=${spec.shot}`;
  const { targetId } = await cdpCall(bWs, 'Target.createTarget', { url });
  await new Promise((r) => setTimeout(r, 900));
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const tab = list.find((t) => t.id === targetId);
  const tWs = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => (tWs.onopen = r));
  await cdpCall(tWs, 'Page.enable');
  await cdpCall(tWs, 'Runtime.enable');
  await cdpCall(tWs, 'Emulation.setDeviceMetricsOverride', {
    width: spec.width,
    height: spec.height,
    deviceScaleFactor: 1,
    mobile: false
  });
  for (let i = 0; i < 20; i += 1) {
    const r = await cdpCall(tWs, 'Runtime.evaluate', { expression: 'Boolean(window.__READY)', returnByValue: true });
    if (r.result?.value) break;
    await new Promise((r2) => setTimeout(r2, 200));
  }
  await cdpCall(tWs, 'Runtime.evaluate', { expression: 'document.fonts.ready', awaitPromise: true });
  await new Promise((r) => setTimeout(r, 300));
  const { data } = await cdpCall(tWs, 'Page.captureScreenshot', {
    format: 'jpeg',
    quality: 94,
    captureBeyondViewport: false
  });
  const outPath = path.join(outDir, spec.out);
  fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  console.log('RENDERED:', spec.out, spec.width + 'x' + spec.height);
  tWs.close();
  await cdpCall(bWs, 'Target.closeTarget', { targetId });
}

bWs.close();
server.close();
