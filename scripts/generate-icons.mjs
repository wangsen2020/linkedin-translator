import fs from 'node:fs';
import path from 'node:path';

const svgPath = path.resolve('assets/logo.svg');
const svgText = fs.readFileSync(svgPath, 'utf8');
const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgText, 'utf8').toString('base64')}`;

async function renderViaCdp() {
  const created = await (
    await fetch('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' })
  ).json();

  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let nextId = 1;
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++;
      const handler = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) {
          ws.removeEventListener('message', handler);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    const evalRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error('Failed to load SVG'));
          img.src = ${JSON.stringify(svgDataUrl)};
        });

        const hiCanvas = document.createElement('canvas');
        hiCanvas.width = 512;
        hiCanvas.height = 512;
        const hiCtx = hiCanvas.getContext('2d');
        hiCtx.imageSmoothingEnabled = true;
        hiCtx.imageSmoothingQuality = 'high';
        hiCtx.drawImage(img, 0, 0, 512, 512);

        const out = {};
        for (const size of [128, 48, 16]) {
          const c = document.createElement('canvas');
          c.width = size;
          c.height = size;
          const ctx = c.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(hiCanvas, 0, 0, size, size);
          out[size] = c.toDataURL('image/png').replace(/^data:image\\/png;base64,/, '');
        }
        return out;
      })()`,
      awaitPromise: true,
      returnByValue: true
    });

    const icons = evalRes?.result?.value;
    if (!icons || !icons[128]) {
      throw new Error('CDP failed to rasterize SVG icons');
    }

    const outDir = path.resolve('assets');
    fs.mkdirSync(outDir, { recursive: true });
    [16, 48, 128].forEach((size) => {
      const file = path.join(outDir, `icon-${size}.png`);
      fs.writeFileSync(file, Buffer.from(icons[size], 'base64'));
      console.log(`Generated ${file}`);
    });
  } finally {
    ws.close();
    await fetch(`http://127.0.0.1:9222/json/close/${created.id}`).catch(() => {});
  }
}

await renderViaCdp();
