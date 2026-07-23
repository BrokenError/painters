const BOARD_W = 1200;
const BOARD_H = 800;
const MIN_POINT_DIST_NORM = 0.0015;

function createId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let token = sessionStorage.getItem('painters_token');
let ws = null;
let wsConnected = false;
let reconnectTimer = null;
let myId = null;
let myName = null;
let myColor = '#111';
let participants = [];
let sheets = [];
let lastSheetId = null;
let viewingSheetId = null;
let editable = true;
let canUndo = false;
let canRedo = false;
let currentTool = 'draw';
let currentColor = '#000000';
let brushSizePx = 3;
let selectedBubbleId = null;
let isDrawing = false;
let currentStroke = null;
let pendingBubblePos = null;
let activePointerId = null;
let panMode = false;
let lastPan = null;
let view = { scale: 1, x: 0, y: 0 };
let pinchStartDist = null;
let pinchStartScale = 1;
let voteState = null;
let cursorThrottle = 0;
let pendingCursor = null;
let cursorRaf = null;
let pointers = new Map();
let composeReady = false;

const composeCanvas = document.createElement('canvas');
const composeCtx = composeCanvas.getContext('2d', { willReadFrequently: true });
composeCanvas.width = BOARD_W;
composeCanvas.height = BOARD_H;

const loginScreen = document.getElementById('login-screen');
const canvasScreen = document.getElementById('canvas-screen');
const loginForm = document.getElementById('login-form');
const passwordInput = document.getElementById('password-input');
const loginError = document.getElementById('login-error');
const loginBtn = document.getElementById('login-btn');
const joinUrlEl = document.getElementById('join-url');
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const board = document.getElementById('board');
const wrapper = document.getElementById('canvas-wrapper');
const bubblesLayer = document.getElementById('bubbles-layer');
const cursorsLayer = document.getElementById('cursors-layer');
const statusEl = document.getElementById('status');
const toolDraw = document.getElementById('tool-draw');
const toolFill = document.getElementById('tool-fill');
const toolEraser = document.getElementById('tool-eraser');
const toolText = document.getElementById('tool-text');
const toolHand = document.getElementById('tool-hand');
const btnUndo = document.getElementById('btn-undo');
const btnRedo = document.getElementById('btn-redo');
const btnSave = document.getElementById('btn-save');
const colorPicker = document.getElementById('color-picker');
const colorHex = document.getElementById('color-hex');
const brushSize = document.getElementById('brush-size');
const bubbleScale = document.getElementById('bubble-scale');
const textInputBar = document.getElementById('text-input-bar');
const bubbleTextInput = document.getElementById('bubble-text-input');
const bubbleCancel = document.getElementById('bubble-cancel');
const myNameEl = document.getElementById('my-name');
const peopleCountEl = document.getElementById('people-count');
const peopleListEl = document.getElementById('people-list');
const sheetTabs = document.getElementById('sheet-tabs');
const btnNewSheet = document.getElementById('btn-new-sheet');
const readonlyBadge = document.getElementById('readonly-badge');
const voteModal = document.getElementById('vote-modal');
const voteMessage = document.getElementById('vote-message');
const voteProgress = document.getElementById('vote-progress');
const voteYes = document.getElementById('vote-yes');
const voteNo = document.getElementById('vote-no');
const toastEl = document.getElementById('toast');

const remoteStrokes = new Map();
const remoteFills = [];
const bubbles = new Map();
const remoteCursors = new Map();

fitView();

async function init() {
  try {
    const res = await fetch('/api/info', { cache: 'no-store' });
    const info = await res.json();
    if (info.joinUrl) joinUrlEl.textContent = `Ссылка для участников: ${info.joinUrl}`;
  } catch { /* ignore */ }

  if (token) {
    const ok = await openSession(token);
    if (!ok) clearSession();
  }
}

function brushWidthNorm() {
  return Math.max(0.001, brushSizePx / BOARD_W);
}

function eraserRadiusNorm() {
  return Math.max(0.008, (brushSizePx * 2.5) / BOARD_W);
}

function setColor(value) {
  let hex = String(value || '#000000').trim();
  if (!hex.startsWith('#')) hex = `#${hex}`;
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  currentColor = hex.toLowerCase();
  colorPicker.value = currentColor;
  colorHex.value = currentColor;
}

colorPicker.addEventListener('input', () => setColor(colorPicker.value));
colorHex.addEventListener('change', () => setColor(colorHex.value));
brushSize.addEventListener('input', () => { brushSizePx = Number(brushSize.value); });
bubbleScale.addEventListener('input', () => {
  if (!selectedBubbleId || !editable) return;
  const scale = Number(bubbleScale.value) / 100;
  scaleBubbleLocal(selectedBubbleId, scale);
  send({ type: 'bubble_scale', payload: { id: selectedBubbleId, scale } });
});

document.getElementById('people-count').addEventListener('click', (e) => {
  e.stopPropagation();
  peopleListEl.classList.toggle('open');
});
document.getElementById('my-name').addEventListener('click', (e) => {
  e.stopPropagation();
  peopleListEl.classList.toggle('open');
});
document.addEventListener('click', () => peopleListEl.classList.remove('open'));

function clearSession() {
  token = null;
  myId = null;
  myName = null;
  participants = [];
  wsConnected = false;
  sessionStorage.removeItem('painters_token');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  loginScreen.classList.remove('hidden');
  canvasScreen.classList.add('hidden');
  voteModal.classList.add('hidden');
  updatePresenceUI();
}

async function openSession(authToken) {
  token = authToken;
  sessionStorage.setItem('painters_token', token);
  showCanvas();
  statusEl.textContent = 'Подключение…';
  statusEl.className = 'status';
  const connected = await connectAndWaitForWelcome();
  if (!connected) {
    clearSession();
    loginError.textContent = 'Не удалось подключиться по WebSocket.';
    loginError.classList.remove('hidden');
    return false;
  }
  return true;
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  loginBtn.disabled = true;
  try {
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ password: passwordInput.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      loginError.textContent = data.error || 'Ошибка входа';
      loginError.classList.remove('hidden');
      return;
    }
    await openSession(data.token);
  } catch {
    loginError.textContent = 'Не удалось подключиться к серверу';
    loginError.classList.remove('hidden');
  } finally {
    loginBtn.disabled = false;
  }
});

function showCanvas() {
  loginScreen.classList.add('hidden');
  canvasScreen.classList.remove('hidden');
  resizeCanvas();
  fitView();
  applyView();
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(BOARD_W * dpr);
  canvas.height = Math.floor(BOARD_H * dpr);
  canvas.style.width = `${BOARD_W}px`;
  canvas.style.height = `${BOARD_H}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (composeReady) blitCompose();
  else {
    rebuildCompose();
    blitCompose();
  }
  layoutBubbles();
}

function fitView() {
  const pad = 40;
  const scale = Math.min(
    (wrapper.clientWidth - pad) / BOARD_W,
    (wrapper.clientHeight - pad) / BOARD_H,
    1.2,
  );
  view.scale = Math.max(0.25, scale || 1);
  view.x = 0;
  view.y = 0;
}

function applyView() {
  board.style.transform = `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
}

window.addEventListener('resize', () => {
  resizeCanvas();
  applyView();
});

function toNorm(local) {
  return { x: local.x / BOARD_W, y: local.y / BOARD_H };
}

function fromNorm(pt) {
  return { x: pt.x * BOARD_W, y: pt.y * BOARD_H };
}

function getBoardPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * BOARD_W,
    y: ((e.clientY - rect.top) / rect.height) * BOARD_H,
  };
}

function wsUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws?token=${encodeURIComponent(token)}`;
}

function connectAndWaitForWelcome() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 10000);
    connectWebSocket({
      onWelcome: () => finish(true),
      onFail: () => finish(false),
    });
  });
}

function connectWebSocket(hooks = {}) {
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  wsConnected = false;
  const socket = new WebSocket(wsUrl());
  ws = socket;

  socket.onopen = () => {
    statusEl.textContent = 'Подключение…';
    statusEl.className = 'status';
  };

  socket.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'welcome') {
      wsConnected = true;
      statusEl.textContent = 'Подключено';
      statusEl.className = 'status connected';
      myId = msg.payload.id;
      myName = msg.payload.name;
      myColor = msg.payload.color || '#111';
      participants = msg.payload.participants || [];
      updatePresenceUI();
      applyRoomMeta(msg.payload.room);
      viewingSheetId = msg.payload.canvas?.sheetId || lastSheetId;
      applyCanvas(msg.payload.canvas);
      applyHistory(msg.payload.history);
      if (msg.payload.room?.vote) showVote(msg.payload.room.vote);
      hooks.onWelcome?.();
      return;
    }

    handleMessage(msg);
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    wsConnected = false;
    if (ev.code === 4001 || ev.code === 1008) {
      hooks.onFail?.();
      clearSession();
      loginError.textContent = 'Сессия истекла. Введите пароль снова.';
      loginError.classList.remove('hidden');
      return;
    }
    if (hooks.onWelcome) {
      hooks.onFail?.();
      return;
    }
    statusEl.textContent = 'Отключено — переподключение…';
    statusEl.className = 'status disconnected';
    scheduleReconnect();
  };

  socket.onerror = () => {
    statusEl.textContent = 'Ошибка соединения';
    statusEl.className = 'status disconnected';
  };
}

function scheduleReconnect() {
  if (reconnectTimer || !token) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (token && !wsConnected) connectWebSocket();
  }, 1500);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    const payload = { ...(msg.payload || {}), sheetId: viewingSheetId };
    ws.send(JSON.stringify({ ...msg, payload }));
  }
}

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

function updatePresenceUI() {
  myNameEl.textContent = myName || '';
  myNameEl.style.color = myColor;
  peopleCountEl.textContent = String(participants.length || 0);
  peopleListEl.innerHTML = '';
  for (const p of participants) {
    const el = document.createElement('div');
    el.className = 'people-item' + (p.id === myId ? ' me' : '');
    el.innerHTML = `<span style="color:${p.color || '#333'}">●</span> ${p.id === myId ? `${p.name} (вы)` : p.name}`;
    peopleListEl.appendChild(el);
  }
}

function applyRoomMeta(meta) {
  if (!meta) return;
  sheets = meta.sheets || [];
  lastSheetId = meta.lastSheetId || sheets[sheets.length - 1]?.id;
  renderSheetTabs();
}

function applyHistory(flags) {
  canUndo = Boolean(flags?.canUndo);
  canRedo = Boolean(flags?.canRedo);
  btnUndo.disabled = !canUndo;
  btnRedo.disabled = !canRedo;
}

function applyCanvas(snapshot) {
  if (!snapshot) return;
  if (snapshot.sheetId && snapshot.sheetId !== viewingSheetId) return;
  editable = Boolean(snapshot.editable);
  readonlyBadge.classList.toggle('hidden', editable);
  remoteStrokes.clear();
  remoteFills.length = 0;
  bubblesLayer.innerHTML = '';
  bubbles.clear();
  selectedBubbleId = null;
  for (const stroke of snapshot.strokes || []) {
    remoteStrokes.set(stroke.id, { ...stroke, points: [...(stroke.points || [])] });
  }
  for (const fill of snapshot.fills || []) remoteFills.push({ ...fill });
  rebuildCompose();
  blitCompose();
  for (const bubble of snapshot.bubbles || []) addBubble(bubble);
}

function renderSheetTabs() {
  sheetTabs.innerHTML = '';
  for (const sheet of sheets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sheet-tab'
      + (sheet.id === viewingSheetId ? ' active' : '')
      + (sheet.editable ? '' : ' locked');
    btn.textContent = sheet.title;
    btn.addEventListener('click', () => {
      if (sheet.id === viewingSheetId) return;
      viewingSheetId = sheet.id;
      renderSheetTabs();
      send({ type: 'sheet_view', payload: { sheetId: sheet.id } });
    });
    sheetTabs.appendChild(btn);
  }
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'presence':
      participants = msg.payload.participants || [];
      updatePresenceUI();
      break;
    case 'sheets':
      sheets = msg.payload.sheets || [];
      lastSheetId = msg.payload.lastSheetId;
      hideVote();
      renderSheetTabs();
      editable = viewingSheetId === lastSheetId;
      readonlyBadge.classList.toggle('hidden', editable);
      break;
    case 'canvas':
      if (msg.payload?.sheetId === viewingSheetId) applyCanvas(msg.payload);
      break;
    case 'history':
      applyHistory(msg.payload);
      break;
    case 'cursor_move':
      updateRemoteCursor(msg.payload);
      break;
    case 'stroke_start':
      if (msg.payload?.sheetId === viewingSheetId) startRemoteStroke(msg.payload);
      break;
    case 'stroke_point':
      if (msg.payload?.sheetId === viewingSheetId) addRemotePoint(msg.payload);
      break;
    case 'stroke_end':
      if (msg.payload?.sheetId === viewingSheetId) finishRemoteStroke(msg.payload);
      break;
    case 'fill':
      if (msg.payload?.sheetId === viewingSheetId) {
        remoteFills.push({ ...msg.payload });
        applyFloodFillOn(composeCtx, msg.payload.x, msg.payload.y, msg.payload.color);
        blitCompose();
      }
      break;
    case 'bubble_add':
      if (msg.payload?.sheetId === viewingSheetId) addBubble(msg.payload);
      break;
    case 'bubble_move':
      if (msg.payload?.sheetId === viewingSheetId) moveBubble(msg.payload.id, msg.payload.x, msg.payload.y);
      break;
    case 'bubble_scale':
      if (msg.payload?.sheetId === viewingSheetId) scaleBubbleLocal(msg.payload.id, msg.payload.scale);
      break;
    case 'strokes_erase':
      if (msg.payload?.sheetId === viewingSheetId) removeStrokes(msg.payload.ids);
      break;
    case 'sheet_vote':
      showVote(msg.payload);
      break;
    case 'sheet_vote_end':
      hideVote();
      break;
    case 'toast':
      showToast(msg.payload.message);
      break;
  }
}

function showVote(vote) {
  voteState = vote;
  voteMessage.textContent = vote.message
    || `${vote.proposerName || 'Участник'} предлагает создать новый лист.`;
  const yesCount = Object.values(vote.votes || {}).filter(Boolean).length;
  voteProgress.textContent = `Согласились: ${yesCount} / ${vote.needed?.length || 0}`;
  const alreadyVoted = vote.votes?.[myId] === true;
  const isProposer = vote.proposerId === myId;
  voteYes.disabled = alreadyVoted;
  voteYes.classList.toggle('hidden', isProposer && alreadyVoted);
  voteNo.textContent = isProposer ? 'Отменить' : 'Отклонить';
  voteNo.disabled = false;
  voteModal.classList.remove('hidden');
}

function hideVote() {
  voteState = null;
  voteModal.classList.add('hidden');
  voteYes.classList.remove('hidden');
}

function redrawAll() {
  rebuildCompose();
  blitCompose();
}

function blitCompose(extraStroke = null) {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, BOARD_W, BOARD_H);
  ctx.drawImage(composeCanvas, 0, 0);
  if (extraStroke) drawStrokeOn(ctx, extraStroke);
}

function orderedDrawables() {
  const items = [];
  for (const stroke of remoteStrokes.values()) {
    items.push({ kind: 'stroke', order: stroke.order ?? 0, stroke });
  }
  for (const fill of remoteFills) {
    items.push({ kind: 'fill', order: fill.order ?? 0, fill });
  }
  items.sort((a, b) => a.order - b.order);
  return items;
}

function rebuildCompose() {
  composeCtx.setTransform(1, 0, 0, 1, 0, 0);
  composeCtx.clearRect(0, 0, BOARD_W, BOARD_H);
  composeCtx.fillStyle = '#ffffff';
  composeCtx.fillRect(0, 0, BOARD_W, BOARD_H);
  composeCtx.lineCap = 'round';
  composeCtx.lineJoin = 'round';

  for (const item of orderedDrawables()) {
    if (item.kind === 'stroke') drawStrokeOn(composeCtx, item.stroke);
    else applyFloodFillOn(composeCtx, item.fill.x, item.fill.y, item.fill.color);
  }
  composeReady = true;
}

function strokeWidthPx(stroke) {
  return Math.max(1, (stroke.width || brushWidthNorm()) * BOARD_W);
}

function drawStrokeOn(target, stroke) {
  if (!stroke.points?.length) return;
  const points = stroke.points.map(fromNorm);
  target.save();
  target.strokeStyle = stroke.color || '#000';
  target.fillStyle = stroke.color || '#000';
  target.lineWidth = strokeWidthPx(stroke);
  target.lineCap = 'round';
  target.lineJoin = 'round';
  target.beginPath();
  target.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) target.lineTo(points[i].x, points[i].y);
  if (points.length === 1) {
    target.arc(points[0].x, points[0].y, strokeWidthPx(stroke) / 2, 0, Math.PI * 2);
    target.fill();
  } else {
    target.stroke();
  }
  target.restore();
}

function drawStroke(stroke) {
  drawStrokeOn(ctx, stroke);
}

function hexToRgba(hex) {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
    255,
  ];
}

function colorsMatch(a, i, b, tol = 8) {
  return Math.abs(a[i] - b[0]) <= tol
    && Math.abs(a[i + 1] - b[1]) <= tol
    && Math.abs(a[i + 2] - b[2]) <= tol
    && Math.abs(a[i + 3] - b[3]) <= tol;
}

function applyFloodFillOn(target, nx, ny, colorHexValue) {
  const x0 = Math.floor(nx * BOARD_W);
  const y0 = Math.floor(ny * BOARD_H);
  if (x0 < 0 || y0 < 0 || x0 >= BOARD_W || y0 >= BOARD_H) return;

  const image = target.getImageData(0, 0, BOARD_W, BOARD_H);
  const data = image.data;
  const w = BOARD_W;
  const h = BOARD_H;
  const start = (y0 * w + x0) * 4;
  const targetColor = [data[start], data[start + 1], data[start + 2], data[start + 3]];
  const fill = hexToRgba(colorHexValue);
  if (colorsMatch(data, start, fill, 0)) return;

  const stack = [[x0, y0]];
  const seen = new Uint8Array(w * h);

  while (stack.length) {
    const [x, y] = stack.pop();
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const idx = y * w + x;
    if (seen[idx]) continue;
    const i = idx * 4;
    if (!colorsMatch(data, i, targetColor)) continue;
    seen[idx] = 1;
    data[i] = fill[0];
    data[i + 1] = fill[1];
    data[i + 2] = fill[2];
    data[i + 3] = 255;
    stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
  }

  target.putImageData(image, 0, 0);
}

function startRemoteStroke(payload) {
  remoteStrokes.set(payload.id, { ...payload, points: [...(payload.points || [])] });
  blitCompose(payload);
}

function addRemotePoint(payload) {
  const stroke = remoteStrokes.get(payload.strokeId);
  if (!stroke) return;
  stroke.points.push({ x: payload.x, y: payload.y });
  blitCompose(stroke);
}

function finishRemoteStroke(payload) {
  remoteStrokes.set(payload.id, { ...payload, points: [...(payload.points || [])] });
  drawStrokeOn(composeCtx, payload);
  blitCompose();
}

function removeStrokes(ids) {
  for (const id of ids) remoteStrokes.delete(id);
  rebuildCompose();
  blitCompose();
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function findStrokesAtPoint(nx, ny, radius) {
  const hitIds = [];
  for (const stroke of remoteStrokes.values()) {
    const points = stroke.points || [];
    const hitRadius = radius + (stroke.width || brushWidthNorm()) / 2;
    for (let i = 0; i < points.length; i++) {
      if (Math.hypot(nx - points[i].x, ny - points[i].y) <= hitRadius) {
        hitIds.push(stroke.id);
        break;
      }
      if (i > 0) {
        const dist = distanceToSegment(nx, ny, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y);
        if (dist <= hitRadius) {
          hitIds.push(stroke.id);
          break;
        }
      }
    }
  }
  return hitIds;
}

function eraseAtNorm(n) {
  const hitIds = findStrokesAtPoint(n.x, n.y, eraserRadiusNorm());
  if (hitIds.length > 0) {
    removeStrokes(hitIds);
    send({ type: 'strokes_erase', payload: { ids: hitIds } });
  }
}

function updateRemoteCursor(payload) {
  if (!payload?.id || payload.id === myId) return;
  if (payload.visible === false || (payload.sheetId && payload.sheetId !== viewingSheetId)) {
    const existing = remoteCursors.get(payload.id);
    if (existing) {
      existing.el.remove();
      remoteCursors.delete(payload.id);
    }
    return;
  }
  let entry = remoteCursors.get(payload.id);
  if (!entry) {
    const el = document.createElement('div');
    el.className = 'cursor-label';
    el.innerHTML = `<div class="cursor-dot"></div><div class="cursor-name"></div>`;
    cursorsLayer.appendChild(el);
    entry = { el, nameEl: el.querySelector('.cursor-name'), dotEl: el.querySelector('.cursor-dot') };
    remoteCursors.set(payload.id, entry);
  }
  entry.dotEl.style.background = payload.color || '#111';
  entry.nameEl.style.background = payload.color || '#111';
  entry.nameEl.textContent = payload.name || 'Участник';
  const local = fromNorm({ x: payload.x, y: payload.y });
  entry.el.style.left = `${local.x}px`;
  entry.el.style.top = `${local.y}px`;
}

function emitCursor(norm, visible = true) {
  pendingCursor = { x: norm.x, y: norm.y, visible };
  if (cursorRaf) return;
  cursorRaf = requestAnimationFrame(() => {
    cursorRaf = null;
    if (!pendingCursor) return;
    const now = Date.now();
    if (pendingCursor.visible && now - cursorThrottle < 33) return;
    cursorThrottle = now;
    const payload = pendingCursor;
    pendingCursor = null;
    // Direct send without forcing sheetId overwrite issues — use raw ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'cursor_move',
        payload: {
          sheetId: viewingSheetId,
          x: payload.x,
          y: payload.y,
          visible: payload.visible,
        },
      }));
    }
  });
}

function setTool(tool) {
  currentTool = tool;
  toolDraw.classList.toggle('active', tool === 'draw');
  toolFill.classList.toggle('active', tool === 'fill');
  toolEraser.classList.toggle('active', tool === 'eraser');
  toolText.classList.toggle('active', tool === 'text');
  toolHand.classList.toggle('active', tool === 'hand');
  canvas.style.cursor = tool === 'hand' ? 'grab'
    : tool === 'text' ? 'text'
      : tool === 'eraser' ? 'cell'
        : tool === 'fill' ? 'crosshair'
          : 'crosshair';
  textInputBar.classList.add('hidden');
  pendingBubblePos = null;
}

function onPointerDown(e) {
  if (!wsConnected) return;
  if (activePointerId !== null && activePointerId !== e.pointerId) return;

  e.preventDefault();
  activePointerId = e.pointerId;
  try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }

  if (selectedBubbleId && currentTool !== 'text') {
    selectedBubbleId = null;
    layoutBubbles();
  }

  const boardPt = getBoardPoint(e);
  const norm = toNorm(boardPt);

  if (currentTool === 'hand') {
    panMode = true;
    lastPan = { x: e.clientX, y: e.clientY };
    canvas.style.cursor = 'grabbing';
    return;
  }

  if (!editable) {
    showToast('Этот лист только для просмотра. Переключитесь на последний.');
    return;
  }

  emitCursor(norm, true);

  if (currentTool === 'fill') {
    const fill = { id: createId(), x: norm.x, y: norm.y, color: currentColor, order: Date.now() };
    remoteFills.push(fill);
    applyFloodFillOn(composeCtx, fill.x, fill.y, fill.color);
    blitCompose();
    send({ type: 'fill', payload: fill });
    return;
  }

  if (currentTool === 'text') {
    pendingBubblePos = norm;
    textInputBar.classList.remove('hidden');
    bubbleTextInput.value = '';
    bubbleTextInput.focus();
    return;
  }

  isDrawing = true;

  if (currentTool === 'eraser') {
    eraseAtNorm(norm);
    return;
  }

  currentStroke = {
    id: createId(),
    color: currentColor,
    width: brushWidthNorm(),
    points: [norm],
  };
  remoteStrokes.set(currentStroke.id, currentStroke);
  blitCompose(currentStroke);
  send({
    type: 'stroke_start',
    payload: {
      id: currentStroke.id,
      color: currentColor,
      width: brushWidthNorm(),
      points: [norm],
    },
  });
}

function onPointerMove(e) {
  if (!wsConnected) return;

  if (panMode && activePointerId === e.pointerId) {
    e.preventDefault();
    view.x += e.clientX - lastPan.x;
    view.y += e.clientY - lastPan.y;
    lastPan = { x: e.clientX, y: e.clientY };
    applyView();
    return;
  }

  const boardPt = getBoardPoint(e);
  const norm = toNorm(boardPt);
  if (editable && currentTool !== 'hand') emitCursor(norm, true);

  if (!isDrawing || activePointerId !== e.pointerId) return;
  e.preventDefault();

  if (currentTool === 'eraser') {
    eraseAtNorm(norm);
    return;
  }
  if (!currentStroke) return;

  const last = currentStroke.points[currentStroke.points.length - 1];
  if (Math.hypot(norm.x - last.x, norm.y - last.y) < MIN_POINT_DIST_NORM) return;
  currentStroke.points.push(norm);
  blitCompose(currentStroke);
  send({ type: 'stroke_point', payload: { strokeId: currentStroke.id, x: norm.x, y: norm.y } });
}

function onPointerUp(e) {
  if (activePointerId !== null && e && e.pointerId !== activePointerId) {
    pinchStartDist = null;
    return;
  }

  if (panMode) {
    panMode = false;
    lastPan = null;
    pinchStartDist = null;
    canvas.style.cursor = currentTool === 'hand' ? 'grab' : canvas.style.cursor;
  }

  if (isDrawing && currentTool !== 'eraser' && currentStroke) {
    drawStrokeOn(composeCtx, currentStroke);
    send({ type: 'stroke_end', payload: { ...currentStroke } });
    blitCompose();
  }

  isDrawing = false;
  currentStroke = null;
  activePointerId = null;
  emitCursor({ x: 0, y: 0 }, false);
}

function trackPointerDown(e) {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (currentTool === 'hand' && pointers.size === 2) {
    const pts = [...pointers.values()];
    pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    pinchStartScale = view.scale;
  }
}

function trackPointerMove(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (currentTool === 'hand' && pointers.size >= 2 && pinchStartDist) {
    const pts = [...pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    view.scale = Math.min(3, Math.max(0.25, pinchStartScale * (dist / pinchStartDist)));
    applyView();
  }
}

function trackPointerUp(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchStartDist = null;
}

wrapper.addEventListener('wheel', (e) => {
  e.preventDefault();
  view.scale = Math.min(3, Math.max(0.25, view.scale * (e.deltaY > 0 ? 0.9 : 1.1)));
  applyView();
}, { passive: false });

canvas.addEventListener('pointerdown', (e) => { trackPointerDown(e); onPointerDown(e); }, { passive: false });
canvas.addEventListener('pointermove', (e) => { trackPointerMove(e); onPointerMove(e); }, { passive: false });
canvas.addEventListener('pointerup', (e) => { trackPointerUp(e); onPointerUp(e); }, { passive: false });
canvas.addEventListener('pointercancel', (e) => { trackPointerUp(e); onPointerUp(e); }, { passive: false });
canvas.addEventListener('pointerleave', (e) => { trackPointerUp(e); onPointerUp(e); }, { passive: false });

toolDraw.addEventListener('click', () => setTool('draw'));
toolFill.addEventListener('click', () => setTool('fill'));
toolEraser.addEventListener('click', () => setTool('eraser'));
toolText.addEventListener('click', () => setTool('text'));
toolHand.addEventListener('click', () => setTool('hand'));
btnUndo.addEventListener('click', () => { if (editable && canUndo) send({ type: 'undo' }); });
btnRedo.addEventListener('click', () => { if (editable && canRedo) send({ type: 'redo' }); });
btnNewSheet.addEventListener('click', () => send({ type: 'sheet_propose' }));
voteYes.addEventListener('click', () => send({ type: 'sheet_vote', payload: { approve: true } }));
voteNo.addEventListener('click', () => {
  if (voteState?.proposerId === myId) send({ type: 'sheet_vote_cancel' });
  else send({ type: 'sheet_vote', payload: { approve: false } });
});

btnSave.addEventListener('click', async () => {
  const sheet = sheets.find((s) => s.id === viewingSheetId);
  const title = sheet?.title || 'Лист';
  blitCompose();
  layoutBubbles();

  // Compose board + bubbles onto export canvas
  const exportCanvas = document.createElement('canvas');
  exportCanvas.width = BOARD_W;
  exportCanvas.height = BOARD_H;
  const ex = exportCanvas.getContext('2d');
  ex.fillStyle = '#fff';
  ex.fillRect(0, 0, BOARD_W, BOARD_H);
  ex.drawImage(composeCanvas, 0, 0);

  for (const b of bubbles.values()) {
    const local = fromNorm({ x: b.x, y: b.y });
    const scale = b.scale ?? 1;
    const fontSize = 18 * scale;
    ex.font = `${fontSize}px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif`;
    const padding = 10 * scale;
    const text = b.text || '';
    const metrics = ex.measureText(text);
    const tw = Math.min(220 * scale, metrics.width + padding * 2);
    const th = fontSize * 1.4 + padding * 2;
    ex.fillStyle = '#fff';
    ex.strokeStyle = '#111';
    ex.lineWidth = 2;
    roundRect(ex, local.x, local.y, tw, th, 12 * scale);
    ex.fill();
    ex.stroke();
    ex.fillStyle = '#111';
    ex.fillText(text, local.x + padding, local.y + padding + fontSize);
  }

  const pngBase64 = exportCanvas.toDataURL('image/png');

  // Download for the user
  const a = document.createElement('a');
  a.href = pngBase64;
  a.download = `${title.replace(/\s+/g, '_')}_${Date.now()}.png`;
  a.click();

  // Also save on host
  try {
    const res = await fetch('/api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pngBase64,
        sheetTitle: title,
        authorName: myName,
        sheetId: viewingSheetId,
      }),
    });
    const data = await res.json();
    if (res.ok) showToast(`Сохранено у вас и на хосте: ${data.filename}`);
    else showToast('Скачано у вас, но на хост сохранить не удалось');
  } catch {
    showToast('Скачано у вас, но хост недоступен для сохранения');
  }
});

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

bubbleTextInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && bubbleTextInput.value.trim()) {
    if (!editable) return;
    const bubble = {
      id: createId(),
      text: bubbleTextInput.value.trim(),
      x: pendingBubblePos?.x ?? 0.2,
      y: pendingBubblePos?.y ?? 0.2,
      scale: 1,
    };
    addBubble(bubble);
    selectBubble(bubble.id);
    send({ type: 'bubble_add', payload: bubble });
    textInputBar.classList.add('hidden');
    bubbleTextInput.value = '';
    pendingBubblePos = null;
    setTool('draw');
  }
  if (e.key === 'Escape') {
    textInputBar.classList.add('hidden');
    pendingBubblePos = null;
  }
});

bubbleCancel.addEventListener('click', () => {
  textInputBar.classList.add('hidden');
  pendingBubblePos = null;
});

function layoutBubbles() {
  for (const b of bubbles.values()) {
    const local = fromNorm({ x: b.x, y: b.y });
    b.el.style.left = `${local.x}px`;
    b.el.style.top = `${local.y}px`;
    b.el.style.transform = `scale(${b.scale ?? 1})`;
    b.el.style.transformOrigin = 'top left';
    b.el.classList.toggle('selected', b.id === selectedBubbleId);
  }
}

function scaleBubbleLocal(id, scale) {
  const b = bubbles.get(id);
  if (!b) return;
  b.scale = scale;
  layoutBubbles();
  if (id === selectedBubbleId) bubbleScale.value = String(Math.round(scale * 100));
}

function selectBubble(id) {
  selectedBubbleId = id;
  const b = bubbles.get(id);
  if (b) bubbleScale.value = String(Math.round((b.scale ?? 1) * 100));
  layoutBubbles();
}

function addBubble(data) {
  if (bubbles.has(data.id)) return;
  const el = document.createElement('div');
  el.className = 'bubble';
  el.textContent = data.text;
  el.dataset.id = data.id;
  bubblesLayer.appendChild(el);
  bubbles.set(data.id, { ...data, scale: data.scale ?? 1, el });
  layoutBubbles();
  makeBubbleDraggable(el, data.id);
}

function moveBubble(id, x, y) {
  const b = bubbles.get(id);
  if (!b) return;
  b.x = x;
  b.y = y;
  layoutBubbles();
}

function makeBubbleDraggable(el, id) {
  let dragging = false;
  el.addEventListener('pointerdown', (e) => {
    if (currentTool === 'hand') return;
    selectBubble(id);
    if (!editable) return;
    dragging = true;
    el.classList.add('dragging');
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.stopPropagation();
    e.preventDefault();
  }, { passive: false });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    e.preventDefault();
    const norm = toNorm(getBoardPoint(e));
    moveBubble(id, norm.x, norm.y);
  }, { passive: false });

  el.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    const b = bubbles.get(id);
    if (b) send({ type: 'bubble_move', payload: { id, x: b.x, y: b.y } });
  });
}

init();
