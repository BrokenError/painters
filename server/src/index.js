import dotenv from 'dotenv';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer } from 'http';
import express from 'express';
import { WebSocketServer } from 'ws';
import { verifyPassword, createToken, verifyToken, hashPassword } from './auth.js';
import {
  RoomState,
  generateName,
  releaseName,
  createUserHistory,
  saveSheetPng,
} from './canvas-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

for (const candidate of [
  path.join(__dirname, '../../.env'),
  path.join(__dirname, '../.env'),
  path.join(process.cwd(), '.env'),
]) {
  if (existsSync(candidate)) {
    dotenv.config({ path: candidate });
    break;
  }
}

const PORT = parseInt(process.env.PORT || '3000', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || '';
const HOST_IP = process.env.HOST_IP || 'localhost';

const rootCandidates = [
  path.join(__dirname, '../..'),
  path.join(__dirname, '..'),
  process.cwd(),
];
const projectRoot = rootCandidates.find((dir) => existsSync(path.join(dir, 'client/public'))) || process.cwd();
const SAVES_DIR = process.env.SAVES_DIR || path.join(projectRoot, 'saves');
mkdirSync(SAVES_DIR, { recursive: true });

if (!ROOM_PASSWORD) {
  console.error('ERROR: ROOM_PASSWORD is not set. Run: npm run setup');
  process.exit(1);
}

const PASSWORD_HASH = await hashPassword(ROOM_PASSWORD);

function resolvePublicDir() {
  const candidates = [
    path.join(__dirname, '../client/public'),
    path.join(__dirname, '../../client/public'),
    path.join(process.cwd(), 'client/public'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) return dir;
  }
  throw new Error(`client/public not found. Tried:\n${candidates.join('\n')}`);
}

const publicDir = resolvePublicDir();
const app = express();
app.use(express.json({ limit: '15mb' }));
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.static(publicDir));

const httpServer = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const room = new RoomState();
const clients = new Map();
let vote = null;

function presenceList() {
  return [...clients.values()].map(({ id, name, color }) => ({ id, name, color }));
}

function participantIds() {
  return [...clients.values()].map((c) => c.id);
}

function broadcast(message, excludeWs = null) {
  const data = JSON.stringify(message);
  for (const [clientWs] of clients) {
    if (clientWs !== excludeWs && clientWs.readyState === 1) clientWs.send(data);
  }
}

function sendTo(ws, message) {
  if (ws.readyState === 1) ws.send(JSON.stringify(message));
}

function clientColor(index) {
  const colors = ['#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#00897b', '#6d4c41', '#3949ab'];
  return colors[index % colors.length];
}

function votePayload(extra = {}) {
  if (!vote) return null;
  return {
    id: vote.id,
    proposerId: vote.proposerId,
    proposerName: vote.proposerName,
    votes: { ...vote.votes },
    needed: [...vote.needed],
    message:
      extra.message ||
      `${vote.proposerName} предлагает создать новый лист. После согласия текущий лист сохранится и его больше нельзя будет изменить.`,
  };
}

function sendHistory(ws, client, sheetId) {
  sendTo(ws, {
    type: 'history',
    payload: room.historyFlags(client.history, sheetId),
  });
}

function broadcastSheet(sheetId, excludeWs = null) {
  broadcast({ type: 'canvas', payload: room.getSnapshot(sheetId) }, excludeWs);
}

app.get('/api/info', (_req, res) => {
  res.json({
    hostIp: HOST_IP,
    joinUrl: `http://${HOST_IP}:${PORT}`,
    participants: clients.size,
  });
});

app.post('/api/auth', async (req, res) => {
  const { password } = req.body;
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Password is required' });
  }
  const valid = await verifyPassword(password, PASSWORD_HASH);
  if (!valid) return res.status(401).json({ error: 'Invalid password' });
  return res.json({ token: createToken({ role: 'painter' }, JWT_SECRET) });
});

app.post('/api/save', (req, res) => {
  try {
    const { pngBase64, sheetTitle, authorName, sheetId } = req.body || {};
    if (!pngBase64 || typeof pngBase64 !== 'string') {
      return res.status(400).json({ error: 'pngBase64 required' });
    }
    const saved = saveSheetPng(SAVES_DIR, { sheetTitle, authorName, pngBase64 });
    broadcast({
      type: 'toast',
      payload: { message: `${authorName || 'Участник'} сохранил «${sheetTitle || sheetId || 'лист'}» на хосте.` },
    });
    return res.json({ ok: true, filename: saved.filename });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Save failed' });
  }
});

httpServer.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token');
    if (!verifyToken(token, JWT_SECRET)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } catch {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  const clientId = crypto.randomUUID();
  const name = generateName();
  const color = clientColor(clients.size);
  const client = {
    id: clientId,
    name,
    color,
    history: createUserHistory(),
    viewingSheetId: room.lastSheet.id,
  };
  clients.set(ws, client);

  sendTo(ws, {
    type: 'welcome',
    payload: {
      id: clientId,
      name,
      color,
      participants: presenceList(),
      room: room.getRoomMeta(votePayload()),
      canvas: room.getSnapshot(client.viewingSheetId),
      history: room.historyFlags(client.history, client.viewingSheetId),
    },
  });
  broadcast({ type: 'presence', payload: { participants: presenceList() } }, ws);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const me = clients.get(ws);
    if (!me) return;

    const sheetId = msg.payload?.sheetId || me.viewingSheetId;

    switch (msg.type) {
      case 'sheet_view': {
        const id = msg.payload?.sheetId;
        if (!room.getSheet(id)) break;
        me.viewingSheetId = id;
        sendTo(ws, {
          type: 'canvas',
          payload: room.getSnapshot(id),
        });
        sendHistory(ws, me, id);
        break;
      }

      case 'cursor_move': {
        broadcast(
          {
            type: 'cursor_move',
            payload: {
              id: me.id,
              name: me.name,
              color: me.color,
              sheetId: me.viewingSheetId,
              x: msg.payload?.x,
              y: msg.payload?.y,
              visible: msg.payload?.visible !== false,
            },
          },
          ws,
        );
        break;
      }

      case 'stroke_start':
      case 'stroke_point': {
        if (!room.isEditable(sheetId)) break;
        broadcast(
          {
            ...msg,
            payload: { ...msg.payload, sheetId, authorId: me.id, authorName: me.name },
          },
          ws,
        );
        break;
      }

      case 'stroke_end': {
        if (!msg.payload || !room.isEditable(sheetId)) break;
        const stroke = room.addStroke(
          sheetId,
          { ...msg.payload, authorId: me.id, authorName: me.name },
          me.history,
        );
        if (!stroke) break;
        broadcast({ type: 'stroke_end', payload: { ...stroke, sheetId } }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'fill': {
        if (!msg.payload || !room.isEditable(sheetId)) break;
        const fill = room.addFill(
          sheetId,
          {
            id: msg.payload.id,
            x: msg.payload.x,
            y: msg.payload.y,
            color: msg.payload.color,
            authorId: me.id,
            authorName: me.name,
          },
          me.history,
        );
        if (!fill) break;
        broadcast({ type: 'fill', payload: { ...fill, sheetId } }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'bubble_add': {
        if (!msg.payload || !room.isEditable(sheetId)) break;
        const bubble = room.addBubble(
          sheetId,
          { ...msg.payload, authorId: me.id, authorName: me.name },
          me.history,
        );
        if (!bubble) break;
        broadcast({ type: 'bubble_add', payload: { ...bubble, sheetId } }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'bubble_move': {
        if (!msg.payload || !room.isEditable(sheetId)) break;
        const bubble = room.moveBubble(sheetId, msg.payload.id, msg.payload.x, msg.payload.y, me.history);
        if (!bubble) break;
        broadcast({
          type: 'bubble_move',
          payload: { id: bubble.id, x: bubble.x, y: bubble.y, sheetId },
        }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'bubble_scale': {
        if (!msg.payload || !room.isEditable(sheetId)) break;
        const bubble = room.scaleBubble(sheetId, msg.payload.id, msg.payload.scale, me.history);
        if (!bubble) break;
        broadcast({
          type: 'bubble_scale',
          payload: { id: bubble.id, scale: bubble.scale, sheetId },
        }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'strokes_erase': {
        const ids = msg.payload?.ids;
        if (!Array.isArray(ids) || !room.isEditable(sheetId)) break;
        const removed = room.removeStrokes(sheetId, ids, me.history);
        if (!removed) break;
        broadcast({
          type: 'strokes_erase',
          payload: { ids: removed.map((s) => s.id), sheetId },
        }, ws);
        sendHistory(ws, me, sheetId);
        break;
      }

      case 'undo': {
        const result = room.undo(me.history);
        if (!result) break;
        broadcast({ type: 'canvas', payload: result.snapshot });
        sendHistory(ws, me, result.sheetId);
        break;
      }

      case 'redo': {
        const result = room.redo(me.history);
        if (!result) break;
        broadcast({ type: 'canvas', payload: result.snapshot });
        sendHistory(ws, me, result.sheetId);
        break;
      }

      case 'sheet_propose': {
        if (vote) {
          sendTo(ws, { type: 'toast', payload: { message: 'Голосование уже идёт' } });
          break;
        }
        const needed = participantIds();
        vote = {
          id: crypto.randomUUID(),
          proposerId: me.id,
          proposerName: me.name,
          votes: { [me.id]: true },
          needed,
        };
        if (needed.every((id) => vote.votes[id] === true)) {
          finishSheetCreate();
        } else {
          broadcast({ type: 'sheet_vote', payload: votePayload() });
        }
        break;
      }

      case 'sheet_vote': {
        if (!vote) break;
        if (!vote.needed.includes(me.id)) break;

        // Proposer or anyone can reject / cancel
        if (!msg.payload?.approve) {
          const by = me.id === vote.proposerId ? 'cancelled' : 'rejected';
          const who = me.name;
          vote = null;
          broadcast({ type: 'sheet_vote_end', payload: { rejected: true } });
          broadcast({
            type: 'toast',
            payload: {
              message: by === 'cancelled'
                ? `${who} отменил создание нового листа.`
                : `${who} отклонил создание нового листа.`,
            },
          });
          break;
        }

        vote.votes[me.id] = true;
        if (vote.needed.every((id) => vote.votes[id] === true)) {
          finishSheetCreate();
        } else {
          broadcast({ type: 'sheet_vote', payload: votePayload() });
        }
        break;
      }

      case 'sheet_vote_cancel': {
        if (!vote) break;
        if (me.id !== vote.proposerId) {
          sendTo(ws, { type: 'toast', payload: { message: 'Отменить может только инициатор' } });
          break;
        }
        vote = null;
        broadcast({ type: 'sheet_vote_end', payload: { rejected: true } });
        broadcast({ type: 'toast', payload: { message: `${me.name} отменил голосование.` } });
        break;
      }

      default:
        break;
    }
  });

  function finishSheetCreate() {
    vote = null;
    const sheet = room.createSheet();
    broadcast({ type: 'sheet_vote_end', payload: { rejected: false } });
    broadcast({
      type: 'sheets',
      payload: {
        sheets: room.getSheetsMeta(),
        lastSheetId: room.lastSheet.id,
        createdSheetId: sheet.id,
      },
    });
    broadcast({
      type: 'toast',
      payload: { message: 'Создан новый лист. Предыдущий — только просмотр.' },
    });
  }

  ws.on('close', () => {
    const me = clients.get(ws);
    if (!me) return;
    releaseName(me.name);
    clients.delete(ws);
    broadcast({ type: 'presence', payload: { participants: presenceList() } });
    broadcast({ type: 'cursor_move', payload: { id: me.id, visible: false } });

    if (!vote) return;
    vote.needed = vote.needed.filter((id) => id !== me.id);
    delete vote.votes[me.id];
    if (vote.needed.length === 0 || me.id === vote.proposerId) {
      vote = null;
      broadcast({ type: 'sheet_vote_end', payload: { rejected: true } });
      return;
    }
    if (vote.needed.every((id) => vote.votes[id] === true)) {
      finishSheetCreate();
    } else {
      broadcast({ type: 'sheet_vote', payload: votePayload() });
    }
  });
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  Painters — collaborative canvas');
  console.log('  ─────────────────────────────────');
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  Network: http://${HOST_IP}:${PORT}`);
  console.log(`  Saves:   ${SAVES_DIR}`);
  console.log('');
});
