#!/usr/bin/env node
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BASE = process.env.TEST_URL || 'http://localhost:3000';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const password = (() => {
  const envPath = path.join(__dirname, '../.env');
  if (!existsSync(envPath)) return 'painters';
  const m = readFileSync(envPath, 'utf8').match(/^ROOM_PASSWORD=(.*)$/m);
  return m ? m[1].trim() : 'painters';
})();

let passed = 0;
let failed = 0;
let token = '';

function ok(n) { passed++; console.log(`  ✓ ${n}`); }
function fail(n, d) { failed++; console.error(`  ✗ ${n}: ${d}`); }
async function test(n, fn) { try { await fn(); ok(n); } catch (e) { fail(n, e.message); } }

function openWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE.replace('http', 'ws') + `/ws?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => reject(new Error('welcome timeout')), 5000);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'welcome') {
        clearTimeout(timer);
        resolve({ ws, welcome: msg.payload });
      }
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

console.log(`\nTesting ${BASE}\n`);

await test('auth', async () => {
  const res = await fetch(`${BASE}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw new Error(String(res.status));
  token = (await res.json()).token;
});

await test('per-user undo does not clear others strokes', async () => {
  const a = await openWs();
  const b = await openWs();
  const sheetId = a.welcome.canvas.sheetId;
  const strokeA = crypto.randomUUID?.() || `a-${Date.now()}`;
  const strokeB = crypto.randomUUID?.() || `b-${Date.now()}`;

  a.ws.send(JSON.stringify({
    type: 'stroke_end',
    payload: { sheetId, id: strokeA, color: '#000', width: 0.002, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] },
  }));
  b.ws.send(JSON.stringify({
    type: 'stroke_end',
    payload: { sheetId, id: strokeB, color: '#f00', width: 0.002, points: [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }] },
  }));

  await new Promise((r) => setTimeout(r, 100));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 5000);
    b.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'canvas') {
        const ids = (msg.payload.strokes || []).map((s) => s.id);
        clearTimeout(timer);
        if (!ids.includes(strokeB)) reject(new Error('B stroke missing after A undo'));
        else if (ids.includes(strokeA)) reject(new Error('A stroke still present'));
        else resolve();
      }
    });
    a.ws.send(JSON.stringify({ type: 'undo', payload: { sheetId } }));
  });

  a.ws.close();
  b.ws.close();
});

await test('sheet view is local', async () => {
  const a = await openWs();
  const b = await openWs();
  // create second sheet alone path via propose from a while b also connected needs vote
  a.ws.send(JSON.stringify({ type: 'sheet_propose' }));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('vote timeout')), 5000);
    b.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sheet_vote') {
        b.ws.send(JSON.stringify({ type: 'sheet_vote', payload: { approve: true } }));
      }
      if (msg.type === 'sheets' && msg.payload.sheets.length >= 2) {
        clearTimeout(timer);
        resolve(msg.payload);
      }
    });
  });

  // B should still be able to view first sheet without forcing A
  const firstId = a.welcome.canvas.sheetId;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('view timeout')), 5000);
    b.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'canvas' && msg.payload.sheetId === firstId) {
        clearTimeout(timer);
        resolve();
      }
    });
    b.ws.send(JSON.stringify({ type: 'sheet_view', payload: { sheetId: firstId } }));
  });
  a.ws.close();
  b.ws.close();
});

await test('sheet create closes vote for everyone', async () => {
  const a = await openWs();
  const b = await openWs();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 8000);
    let aEnd = false;
    let bEnd = false;
    const maybeDone = () => {
      if (aEnd && bEnd) {
        clearTimeout(timer);
        resolve();
      }
    };
    a.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sheet_vote_end') { aEnd = true; maybeDone(); }
    });
    b.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sheet_vote') {
        b.ws.send(JSON.stringify({ type: 'sheet_vote', payload: { approve: true } }));
      }
      if (msg.type === 'sheet_vote_end') { bEnd = true; maybeDone(); }
    });
    a.ws.send(JSON.stringify({ type: 'sheet_propose' }));
  });
  a.ws.close();
  b.ws.close();
});

await test('save endpoint', async () => {
  // 1x1 png
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const res = await fetch(`${BASE}/api/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pngBase64: png, sheetTitle: 'Лист 1', authorName: 'Test' }),
  });
  if (!res.ok) throw new Error(String(res.status));
  const data = await res.json();
  if (!data.filename) throw new Error('no filename');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
