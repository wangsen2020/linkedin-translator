const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
let extTab = list.find((t) => t.type === 'page' && t.url.startsWith('chrome://extensions'));
let createdTemp = false;

if (!extTab) {
  const anyPage = list.find((t) => t.type === 'page');
  if (!anyPage) throw new Error('No page target on 9222');
  const ws0 = new WebSocket(anyPage.webSocketDebuggerUrl);
  await new Promise((r) => (ws0.onopen = r));
  const targetRes = await new Promise((res) => {
    ws0.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === 1) res(m.result);
    });
    ws0.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'chrome://extensions/' } }));
  });
  ws0.close();
  await new Promise((r) => setTimeout(r, 800));
  const list2 = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  extTab = list2.find((t) => t.id === targetRes.targetId);
  createdTemp = true;
}

if (!extTab) throw new Error('Could not open chrome://extensions tab');

const ws = new WebSocket(extTab.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 1;
const call = (method, params = {}) =>
  new Promise((res) => {
    const cid = id++;
    const handler = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === cid) {
        ws.removeEventListener('message', handler);
        res(msg.result);
      }
    };
    ws.addEventListener('message', handler);
    ws.send(JSON.stringify({ id: cid, method, params }));
  });

const reloadRes = await call('Runtime.evaluate', {
  expression: `(async () => {
    if (!chrome?.developerPrivate?.getExtensionsInfo) return { ok: false, error: 'developerPrivate unavailable' };
    const exts = await chrome.developerPrivate.getExtensionsInfo();
    const target = exts.find(e => e.name.includes('领英') || e.name.includes('LinkedIn') || (e.locationText || '').includes('linkedin-translator'));
    if (!target) return { ok: false, error: 'Extension not found', names: exts.map(e => e.name) };
    await chrome.developerPrivate.reload(target.id, { failQuietly: false });
    const after = await chrome.developerPrivate.getExtensionsInfo();
    const updated = after.find(e => e.id === target.id);
    return { ok: true, id: target.id, name: updated?.name, version: updated?.version };
  })()`,
  awaitPromise: true,
  returnByValue: true
});

console.log('Reload result:', JSON.stringify(reloadRes.result?.value || reloadRes, null, 2));

if (createdTemp) {
  await call('Target.closeTarget', { targetId: extTab.id });
}
ws.close();

// Refresh open LinkedIn tabs so content scripts re-attach cleanly
const afterList = await (await fetch('http://127.0.0.1:9222/json/list')).json();
for (const li of afterList.filter((t) => t.type === 'page' && t.url.includes('linkedin.com'))) {
  const wsLi = new WebSocket(li.webSocketDebuggerUrl);
  await new Promise((r) => (wsLi.onopen = r));
  wsLi.send(JSON.stringify({ id: 1, method: 'Page.reload', params: { ignoreCache: false } }));
  await new Promise((r) => setTimeout(r, 300));
  wsLi.close();
  console.log('Reloaded LinkedIn tab:', li.url);
}
