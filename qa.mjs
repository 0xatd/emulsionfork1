#!/usr/bin/env node
// Minimal headless QA probe for Emulsion: node qa.mjs [js-expression] [screenshot.png]
// Launches its own headless Chrome, loads the app, prints eval result + page errors.
const PORT = 9231;
const URL_ = process.env.EMULSION_URL || 'http://localhost:8741';

import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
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
  `--user-data-dir=${tmpdir()}/emulsion-qa-profile`, '--window-size=1280,800',
  '--enable-unsafe-swiftshader', // software WebGL where there's no GPU (CI, containers)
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
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));

let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push(m.params.exceptionDetails?.exception?.description || JSON.stringify(m.params.exceptionDetails));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    errors.push(m.params.entry.text);
  }
};
const send = (method, params = {}) =>
  new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });

await send('Page.enable');
await send('Runtime.enable');
await send('Log.enable');
await send('Page.navigate', { url: URL_ });
await new Promise((r) => setTimeout(r, 5000));

const expr = process.argv[2] || 'document.title';
const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
console.log('EVAL:', JSON.stringify(res.result?.result?.value ?? res.result));
console.log('ERRORS:', errors.length ? JSON.stringify(errors, null, 1) : 'none');

if (process.argv[3]) {
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(process.argv[3], Buffer.from(shot.result.data, 'base64'));
  console.log('SHOT:', process.argv[3]);
}
// no process.exit() — it truncates unflushed stdout on large outputs
ws.close();
proc.kill();
