#!/usr/bin/env node
// Headless Emulsion export driver: forces frame production via CDP screencast
// (headless Chrome idles rAF otherwise), clicks ⏺ Export, waits for the upload.
// Usage: node export.mjs <shot-name-label> <seconds> [framesDir]
const PORT = 9232;
const URL_ = process.env.EMULSION_URL || 'http://localhost:8741';
const [, , label = 'export', secs = '6', framesDir] = process.argv;

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

// EMULSION_CHROME overrides; otherwise first Chrome/Chromium found (mac/linux/win)
const CHROME = process.env.EMULSION_CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find((p) => existsSync(p));
if (!CHROME) {
  console.error('No Chrome/Chromium found — set EMULSION_CHROME to your browser binary');
  process.exit(1);
}

const proc = execFile(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${tmpdir()}/emulsion-export-profile`, '--window-size=1440,900',
  '--enable-unsafe-swiftshader',
  ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), // Chrome's sandbox refuses to run as root
  '--no-first-run', 'about:blank',
], () => {});
// wait for the debug port instead of a fixed sleep — cold starts vary a lot
const targets = await (async () => {
  for (let i = 0; i < 60; i++) {
    try { return await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error('Chrome debug port never came up');
})();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));

let id = 0;
const pending = new Map();
let frameNo = 0;
if (framesDir) mkdirSync(framesDir, { recursive: true });
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Page.screencastFrame') {
    if (framesDir) writeFileSync(`${framesDir}/f${String(frameNo++).padStart(5, '0')}.jpg`,
      Buffer.from(m.params.data, 'base64'));
    ws.send(JSON.stringify({ id: ++id, method: 'Page.screencastFrameAck',
      params: { sessionId: m.params.sessionId } }));
  }
};
const send = (method, params = {}) =>
  new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: URL_ });
await new Promise((r) => setTimeout(r, 4000));
// keep the frame pipeline hot for the whole recording
await send('Page.startScreencast', { format: 'jpeg', quality: 55, everyNthFrame: 1 });

const evalJs = (expression) => send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
await evalJs(`document.getElementById('shotName').value = ${JSON.stringify(label)};
  document.getElementById('recBtn').click(); 'started'`);

const waitMs = (+secs) * 1000 + 9000;
const res = await evalJs(`new Promise(r => setTimeout(() => r(JSON.stringify({
  badge: document.getElementById('recbadge').style.display,
  toast: document.getElementById('toast').textContent,
  time: document.getElementById('timeLabel').textContent })), ${waitMs}))`);
console.log('RESULT:', res.result?.result?.value);
console.log('frames:', frameNo);

await send('Page.stopScreencast');
ws.close();
proc.kill();
