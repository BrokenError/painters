import { v4 as uuidv4 } from 'uuid';
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import path from 'path';

const ADJECTIVES = [
  'Быстрый', 'Тихий', 'Яркий', 'Смелый', 'Лёгкий',
  'Хитрый', 'Тёплый', 'Острый', 'Мягкий', 'Дикий',
  'Синий', 'Рыжий', 'Серый', 'Золотой', 'Ночной',
];

const ANIMALS = [
  'Ёж', 'Кот', 'Лис', 'Волк', 'Медведь',
  'Сова', 'Барс', 'Крот', 'Олень', 'Краб',
  'Пингвин', 'Енот', 'Бобёр', 'Орёл', 'Тигр',
];

const usedNames = new Set();

export function generateName() {
  for (let attempt = 0; attempt < 80; attempt++) {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
    const name = `${adj} ${animal}`;
    if (!usedNames.has(name)) {
      usedNames.add(name);
      return name;
    }
  }
  const fallback = `Художник ${Math.floor(Math.random() * 900) + 100}`;
  usedNames.add(fallback);
  return fallback;
}

export function releaseName(name) {
  usedNames.delete(name);
}

export function createSheet(index = 1) {
  return {
    id: uuidv4(),
    title: `Лист ${index}`,
    strokes: [],
    fills: [],
    bubbles: [],
  };
}

/** Per-user undo stacks live on the client record, not on the shared sheet. */
export function createUserHistory() {
  return { undo: [], redo: [] };
}

export class RoomState {
  constructor() {
    this.sheets = [createSheet(1)];
    this.opSeq = 1;
  }

  nextOrder() {
    return this.opSeq++;
  }

  get lastSheet() {
    return this.sheets[this.sheets.length - 1];
  }

  isEditable(sheetId) {
    return this.lastSheet?.id === sheetId;
  }

  getSheet(sheetId) {
    return this.sheets.find((s) => s.id === sheetId) || null;
  }

  getSheetsMeta() {
    const lastId = this.lastSheet.id;
    return this.sheets.map((s, i) => ({
      id: s.id,
      title: s.title,
      index: i,
      editable: s.id === lastId,
    }));
  }

  getSnapshot(sheetId) {
    const sheet = this.getSheet(sheetId) || this.lastSheet;
    return {
      sheetId: sheet.id,
      strokes: sheet.strokes.map((s) => ({ ...s, points: [...(s.points || [])] })),
      fills: sheet.fills.map((f) => ({ ...f })),
      bubbles: sheet.bubbles.map((b) => ({ ...b })),
      editable: this.isEditable(sheet.id),
    };
  }

  getRoomMeta(vote = null) {
    return {
      sheets: this.getSheetsMeta(),
      lastSheetId: this.lastSheet.id,
      vote,
    };
  }

  historyFlags(userHistory, sheetId) {
    const editable = this.isEditable(sheetId);
    return {
      canUndo: editable && userHistory.undo.length > 0,
      canRedo: editable && userHistory.redo.length > 0,
    };
  }

  pushUserHistory(userHistory, entry) {
    userHistory.undo.push(entry);
    userHistory.redo = [];
  }

  addStroke(sheetId, stroke, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const id = stroke.id || uuidv4();
    const entry = { ...stroke, id, order: stroke.order ?? this.nextOrder() };
    sheet.strokes.push(entry);
    this.pushUserHistory(userHistory, { type: 'stroke_add', sheetId, stroke: entry });
    return entry;
  }

  addFill(sheetId, fill, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const id = fill.id || uuidv4();
    const entry = { ...fill, id, order: fill.order ?? this.nextOrder() };
    sheet.fills.push(entry);
    this.pushUserHistory(userHistory, { type: 'fill_add', sheetId, fill: entry });
    return entry;
  }

  removeStrokes(sheetId, ids, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const idSet = new Set(ids);
    const removed = sheet.strokes.filter((s) => idSet.has(s.id));
    if (removed.length === 0) return null;
    sheet.strokes = sheet.strokes.filter((s) => !idSet.has(s.id));
    this.pushUserHistory(userHistory, { type: 'strokes_erase', sheetId, strokes: removed });
    return removed;
  }

  addBubble(sheetId, bubble, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const id = bubble.id || uuidv4();
    const entry = {
      ...bubble,
      id,
      scale: typeof bubble.scale === 'number' ? bubble.scale : 1,
    };
    sheet.bubbles.push(entry);
    this.pushUserHistory(userHistory, { type: 'bubble_add', sheetId, bubble: entry });
    return entry;
  }

  moveBubble(sheetId, id, x, y, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const bubble = sheet.bubbles.find((b) => b.id === id);
    if (!bubble) return null;
    const prev = { x: bubble.x, y: bubble.y };
    bubble.x = x;
    bubble.y = y;
    this.pushUserHistory(userHistory, {
      type: 'bubble_move',
      sheetId,
      id,
      from: prev,
      to: { x, y },
    });
    return bubble;
  }

  scaleBubble(sheetId, id, scale, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const bubble = sheet.bubbles.find((b) => b.id === id);
    if (!bubble) return null;
    const prev = bubble.scale ?? 1;
    const next = Math.min(3, Math.max(0.5, Number(scale) || 1));
    bubble.scale = next;
    this.pushUserHistory(userHistory, {
      type: 'bubble_scale',
      sheetId,
      id,
      from: prev,
      to: next,
    });
    return bubble;
  }

  scaleBubble(sheetId, id, scale, userHistory) {
    const sheet = this.getSheet(sheetId);
    if (!sheet || !this.isEditable(sheetId)) return null;
    const bubble = sheet.bubbles.find((b) => b.id === id);
    if (!bubble) return null;
    const prev = bubble.scale ?? 1;
    const next = Math.min(3, Math.max(0.5, Number(scale) || 1));
    bubble.scale = next;
    this.pushUserHistory(userHistory, {
      type: 'bubble_scale',
      sheetId,
      id,
      from: prev,
      to: next,
    });
    return bubble;
  }

  undo(userHistory) {
    if (userHistory.undo.length === 0) return null;
    const action = userHistory.undo.pop();
    const sheet = this.getSheet(action.sheetId);
    if (!sheet || !this.isEditable(action.sheetId)) {
      userHistory.undo.push(action);
      return null;
    }

    userHistory.redo.push(action);

    switch (action.type) {
      case 'stroke_add':
        sheet.strokes = sheet.strokes.filter((s) => s.id !== action.stroke.id);
        break;
      case 'fill_add':
        sheet.fills = sheet.fills.filter((f) => f.id !== action.fill.id);
        break;
      case 'strokes_erase':
        sheet.strokes.push(...action.strokes);
        break;
      case 'bubble_add':
        sheet.bubbles = sheet.bubbles.filter((b) => b.id !== action.bubble.id);
        break;
      case 'bubble_move': {
        const bubble = sheet.bubbles.find((b) => b.id === action.id);
        if (bubble) {
          bubble.x = action.from.x;
          bubble.y = action.from.y;
        }
        break;
      }
      case 'bubble_scale': {
        const bubble = sheet.bubbles.find((b) => b.id === action.id);
        if (bubble) bubble.scale = action.from;
        break;
      }
      default:
        break;
    }

    return { sheetId: action.sheetId, snapshot: this.getSnapshot(action.sheetId) };
  }

  redo(userHistory) {
    if (userHistory.redo.length === 0) return null;
    const action = userHistory.redo.pop();
    const sheet = this.getSheet(action.sheetId);
    if (!sheet || !this.isEditable(action.sheetId)) {
      userHistory.redo.push(action);
      return null;
    }

    userHistory.undo.push(action);

    switch (action.type) {
      case 'stroke_add':
        sheet.strokes.push(action.stroke);
        break;
      case 'fill_add':
        sheet.fills.push(action.fill);
        break;
      case 'strokes_erase': {
        const ids = new Set(action.strokes.map((s) => s.id));
        sheet.strokes = sheet.strokes.filter((s) => !ids.has(s.id));
        break;
      }
      case 'bubble_add':
        sheet.bubbles.push(action.bubble);
        break;
      case 'bubble_move': {
        const bubble = sheet.bubbles.find((b) => b.id === action.id);
        if (bubble) {
          bubble.x = action.to.x;
          bubble.y = action.to.y;
        }
        break;
      }
      case 'bubble_scale': {
        const bubble = sheet.bubbles.find((b) => b.id === action.id);
        if (bubble) bubble.scale = action.to;
        break;
      }
      default:
        break;
    }

    return { sheetId: action.sheetId, snapshot: this.getSnapshot(action.sheetId) };
  }

  createSheet() {
    const sheet = createSheet(this.sheets.length + 1);
    this.sheets.push(sheet);
    return sheet;
  }
}

export function saveSheetPng(savesDir, { sheetTitle, authorName, pngBase64 }) {
  if (!existsSync(savesDir)) mkdirSync(savesDir, { recursive: true });
  const safeSheet = String(sheetTitle || 'sheet').replace(/[^\w\-а-яА-ЯёЁ ]+/g, '_').trim() || 'sheet';
  const safeAuthor = String(authorName || 'user').replace(/[^\w\-а-яА-ЯёЁ ]+/g, '_').trim() || 'user';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${stamp}_${safeSheet}_${safeAuthor}.png`;
  const filePath = path.join(savesDir, filename);
  const data = pngBase64.replace(/^data:image\/png;base64,/, '');
  writeFileSync(filePath, Buffer.from(data, 'base64'));
  return { filename, filePath };
}
