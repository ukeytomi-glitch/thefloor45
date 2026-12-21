// 永続化（IndexedDB）。起動時に全件をメモリへ読み、変更は1件ずつ書き込む。
import { normalizeName } from './images.js';
import { itemKey, typeOf } from './quiz.js';
import { MODES } from './round.js';

const TABLES = ['genres', 'plays', 'genreLog', 'kv'];
let db = null;
let onError = () => {};
let pendingListener = null; // 共有が有効なときだけ設定される
let outboxListener = () => {};

export const state = {
  genres: new Map(),
  plays: [],
  genreLog: [],
  players: [],
  settings: { provider: 'auto', queryMode: 'item', tavilyKey: '', claudeKey: '', muted: false, mode: 'jikkuri', kind: 'practice' },
  deletedGenres: {}, // 同梱データの復活を防ぐための削除記録 { id: 削除日時 }
  user: null, // ログイン中の人 { uid, name }。保存しない
  pending: {}, // 共有データベースへ未送信の変更 { id: 変更した人のuid（不明なら true） }
  pendingEdits: {}, // 未送信の編集者の記録 { ジャンル: { お題: { 項目: 印 } } }
  outbox: {}, // 未送信のプレイ記録と更新履歴 { id: { table, row } }
  synced: {}, // 最後に同期した版 { id: { v: 更新日時, ids: お題のID } }
};

export const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** 難易度。weight が小さいほど後ろに並びやすく、45秒の間に出題されにくい。 */
export const LEVELS = {
  easy: { label: 'かんたん', weight: 1 },
  normal: { label: 'ふつう', weight: 0.5 },
  hard: { label: 'むずかしい', weight: 0.2 },
};
export const levelOf = (item) => (Object.hasOwn(LEVELS, item.level ?? '') ? item.level : 'normal');

/** 表示名。全角と半角などの表記をそろえる。使えない名前なら空文字を返す。 */
export function cleanUserName(text) {
  const name = text.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  return name.length <= 20 && !/[.#$[\]/]/.test(name) ? name : '';
}
export const userNameKey = (name) => cleanUserName(name).toLowerCase();

export const bundledIds = new Set();

/** 既知の版より必ず後になる更新日時。端末の時計がずれていても順序が逆転しない。 */
export function stampAfter(...known) {
  const latest = Math.max(...known.map((k) => Date.parse(k ?? '') || 0));
  return new Date(Math.max(Date.now(), latest + 1)).toISOString();
}

const asPromise = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function write(table, action, value) {
  if (!db) return;
  try {
    const tx = db.transaction(table, 'readwrite');
    tx.onabort = () => onError(tx.error);
    tx.objectStore(table)[action](value);
  } catch (e) {
    onError(e);
  }
}

const saveKv = (id) => write('kv', 'put', { id, value: state[id] });

export async function openStore(errorHandler) {
  onError = errorHandler;
  try {
    const req = indexedDB.open('floor-quiz-45', 1);
    req.onupgradeneeded = () => TABLES.forEach((t) => req.result.createObjectStore(t, { keyPath: 'id' }));
    db = await asPromise(req);
    const [genres, plays, genreLog, kv] = await Promise.all(
      TABLES.map((t) => asPromise(db.transaction(t).objectStore(t).getAll())));
    genres.forEach((g) => state.genres.set(g.id, g));
    state.plays = plays;
    state.genreLog = genreLog;
    kv.forEach(({ id, value }) => {
      state[id] = id === 'settings' ? { ...state.settings, ...value } : value;
    });
  } catch (e) {
    onError(e);
  }
  await mergeBundledGenres();
}

/** リポジトリ同梱の data/genres.json を取り込む。端末側の方が新しければ端末側を残す。 */
async function mergeBundledGenres() {
  try {
    const res = await fetch('data/genres.json', { cache: 'no-cache' });
    if (!res.ok) return;
    for (const g of sanitizeGenres((await res.json()).genres)) {
      bundledIds.add(g.id);
      if ((state.deletedGenres[g.id] ?? '') >= g.updatedAt) continue;
      if (state.synced[g.id]) continue; // 共有が始まったあとは、共有データベースの内容が正しい
      if ((state.genres.get(g.id)?.updatedAt ?? '') < g.updatedAt) putGenre(g);
    }
  } catch { /* 同梱データは任意 */ }
}

function putGenre(genre) {
  state.genres.set(genre.id, genre);
  write('genres', 'put', genre);
}

/** 画像の変更など、履歴に残さない保存。変更したお題を渡すと、共有時にお題ごとに新しい方が残る。 */
export function touchGenre(genre, ...items) {
  if (state.genres.get(genre.id) !== genre) return; // 処理中に削除された
  items.forEach((i) => { i.updatedAt = stampAfter(i.updatedAt); });
  genre.updatedAt = stampAfter(genre.updatedAt);
  putGenre(genre);
  markPending(genre.id);
}

/** お題を変更し、実際に変わった項目（画像・名前・問題文・難易度）だけ、誰が変えたかを記録する。 */
export function editItem(genre, item, patch) {
  const snapshot = () => ({ name: item.name, text: item.text, level: levelOf(item), image: item.image?.url });
  const before = snapshot();
  Object.assign(item, patch);
  const after = snapshot();
  markEdits(genre.id, item.id, Object.keys(after).filter((k) => before[k] !== after[k]));
  touchGenre(genre, item);
}

function markEdits(genreId, itemId, fields) {
  if (!pendingListener || !state.user || !fields.length) return;
  const marks = ((state.pendingEdits[genreId] ??= {})[itemId] ??= {});
  for (const f of fields) marks[f] = { uid: state.user.uid, mark: newId() };
  saveKv('pendingEdits');
}

/** 送信済みの印を消す。送信中に同じ項目が再び変更されていれば、新しい印は残る。 */
export function clearEdits(genreId, sent = state.pendingEdits[genreId]) {
  const marks = state.pendingEdits[genreId];
  if (!marks) return;
  for (const [itemId, fields] of Object.entries(structuredClone(sent))) {
    for (const [f, { mark }] of Object.entries(fields)) if (marks[itemId]?.[f]?.mark === mark) delete marks[itemId][f];
    if (marks[itemId] && !Object.keys(marks[itemId]).length) delete marks[itemId];
  }
  if (!Object.keys(marks).length) delete state.pendingEdits[genreId];
  saveKv('pendingEdits');
}

// ---- 共有（通信は share.js と records.js） ----

export function onOutbox(listener) { outboxListener = listener; }

function addOutbox(table, row) {
  state.outbox[row.id] = { table, row };
  saveKv('outbox');
  outboxListener();
}

export function clearOutbox(id) {
  delete state.outbox[id];
  saveKv('outbox');
}

export function onPending(listener) { pendingListener = listener; }

export function markPending(id) {
  if (!pendingListener) return;
  const owner = state.user?.uid ?? true;
  if (state.pending[id] !== owner) {
    state.pending[id] = owner;
    saveKv('pending');
  }
  pendingListener(id);
}

export function clearPending(id) {
  if (!state.pending[id]) return;
  delete state.pending[id];
  saveKv('pending');
}

export function setSynced(id, v, ids) {
  state.synced[id] = { v, ids };
  saveKv('synced');
}

/** 共有が始まる前に作られ、まだこの端末にしかないジャンルか。 */
export const isLocalOnly = (genre) => !state.synced[genre.id] && !state.pending[genre.id] && !bundledIds.has(genre.id);

/**
 * 同時に編集された2つの版を統合する。ジャンル名などは新しい版、お題は1件ずつ新しい方を採る。
 * 片方にしかないお題は、baseIds（最後に同期した時点のお題）にあれば削除、なければ追加とみなす。
 */
export function mergeGenres(a, b, baseIds) {
  const [newer, older] = a.updatedAt >= b.updatedAt ? [a, b] : [b, a];
  const base = new Set(baseIds);
  const others = new Map(older.items.map((i) => [i.id, i]));
  const items = [];
  for (const item of newer.items) {
    const other = others.get(item.id);
    others.delete(item.id);
    if (other) items.push((other.updatedAt ?? '') > (item.updatedAt ?? '') ? other : item);
    else if (!base.has(item.id)) items.push(item);
  }
  items.push(...[...others.values()].filter((i) => !base.has(i.id)));
  return sanitizeGenres([{ ...newer, items }])[0];
}

/** 受信した版を反映する。編集中の画面や検索処理が持つ参照を切らないよう、既存のオブジェクトを書き換える。 */
export function applyRemote(remote) {
  const genre = state.genres.get(remote.id) ?? { items: [] };
  const old = new Map(genre.items.map((i) => [i.id, i]));
  const items = remote.items.map((i) => {
    const item = old.get(i.id);
    return item ? Object.assign(item, i, { candidates: item.candidates ?? [] }) : i;
  });
  Object.assign(genre, remote, { items });
  if (state.deletedGenres[remote.id]) {
    delete state.deletedGenres[remote.id];
    saveKv('deletedGenres');
  }
  putGenre(genre);
}

export function applyRemoteDelete(id, at) {
  state.deletedGenres[id] = at;
  saveKv('deletedGenres');
  if (!state.genres.delete(id)) return false;
  write('genres', 'delete', id);
  return true;
}

function logGenre(action, genre) {
  const row = {
    id: newId(), at: new Date().toISOString(), user: state.user?.name ?? 'この端末', uid: state.user?.uid ?? '', action,
    genreId: genre.id, genreName: genre.name, itemCount: genre.items.length,
  };
  state.genreLog.push(row);
  write('genreLog', 'put', row);
  if (row.uid) addOutbox('log', row);
}

/** 削除が認められなかったときに、ジャンルを元に戻せるようにする。 */
export function undoDelete(id) {
  delete state.deletedGenres[id];
  saveKv('deletedGenres');
  delete state.synced[id];
  saveKv('synced');
  clearPending(id);
}

/** entries: quiz.js の parseEntries が返すお題。種類（type）は作るときにだけ決められる。 */
export function saveGenre({ id, name, hint, type = 'image', entries }) {
  const existing = id && state.genres.get(id);
  const genre = existing || { id: newId(), createdAt: new Date().toISOString(), items: [], ...(type !== 'image' && { type }) };
  const kind = typeOf(genre);
  const old = new Map(genre.items.map((i) => [itemKey(kind, i), i]));
  genre.name = name;
  genre.hint = hint;
  genre.items = entries.map((entry) => {
    const item = old.get(itemKey(kind, entry));
    if (!item) {
      const fresh = { id: newId(), ...entry, image: null, review: false, candidates: [], level: levelOf(entry), updatedAt: stampAfter() };
      markEdits(genre.id, fresh.id, Object.keys(entry));
      return fresh;
    }
    const changed = kind === 'image' ? [] : Object.keys(entry).filter((k) => item[k] !== entry[k]);
    if (changed.length) { // 同じ問題の答えだけを直した
      Object.assign(item, entry, { updatedAt: stampAfter(item.updatedAt) });
      markEdits(genre.id, item.id, changed);
    }
    return item;
  });
  state.genres.set(genre.id, genre);
  touchGenre(genre);
  logGenre(existing ? '編集' : '追加', genre);
  return genre;
}

/** お題を1件消す。共有時は、最後に同期した時点にあったお題として、ほかの端末からも消える。 */
export function removeItem(genre, item) {
  genre.items = genre.items.filter((i) => i.id !== item.id);
  if (state.pendingEdits[genre.id]?.[item.id]) {
    delete state.pendingEdits[genre.id][item.id];
    saveKv('pendingEdits');
  }
  touchGenre(genre);
  logGenre('編集', genre);
}

/** ジャンル名だけを変える。お題・画像・難易度には触れない。 */
export function renameGenre(genre, name) {
  if (genre.name === name) return;
  genre.name = name;
  touchGenre(genre);
  logGenre('編集', genre);
}

export function deleteGenre(genre) {
  state.genres.delete(genre.id);
  write('genres', 'delete', genre.id);
  state.deletedGenres[genre.id] = stampAfter(genre.updatedAt);
  saveKv('deletedGenres');
  clearEdits(genre.id);
  markPending(genre.id);
  logGenre('削除', genre);
}

export function addPlay(row) {
  const play = { id: newId(), at: new Date().toISOString(), ...row };
  state.plays.push(play);
  write('plays', 'put', play);
  if (play.uid) addOutbox('plays', play);
}

export function addPlayer(name) {
  if (!name || state.players.includes(name)) return;
  state.players.push(name);
  saveKv('players');
}

export function removePlayer(name) {
  state.players = state.players.filter((p) => p !== name);
  saveKv('players');
}

export function updateSettings(patch) {
  Object.assign(state.settings, patch);
  saveKv('settings');
}

export const playableItems = (genre) => genre.items.filter(typeOf(genre) === 'image' ? (i) => i.image && !i.review : (i) => i.text);
export const genreNameTaken = (name, exceptId) =>
  [...state.genres.values()].some((g) => g.id !== exceptId && normalizeName(g.name) === normalizeName(name));

// ---- 書き出し / 読み込み ----

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? v : 0);
const date = (v) => (Number.isNaN(Date.parse(v)) ? new Date(0) : new Date(v)).toISOString();
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);

export function sanitizeGenres(input) {
  return list(input).filter((g) => str(g.name) && str(g.id)).map((g) => ({
    id: str(g.id), name: str(g.name), hint: str(g.hint),
    createdAt: date(g.createdAt), updatedAt: date(g.updatedAt),
    ...(typeOf(g) !== 'image' && { type: g.type }),
    items: list(g.items).filter((i) => str(i.name)).map((i) => ({
      id: str(i.id) || newId(), name: str(i.name), review: i.review === true, candidates: [],
      level: levelOf(i), updatedAt: i.updatedAt ? date(i.updatedAt) : '',
      ...(str(i.text) && { text: str(i.text, 500) }),
      image: /^(https?:|data:image\/)/.test(i.image?.url ?? '')
        ? { url: i.image.url, label: str(i.image.label, 500), source: str(i.image.source) } : null,
    })),
  }));
}

export function exportGenres() {
  return { genres: sanitizeGenres([...state.genres.values()]) };
}

/** APIキーは含めない。 */
export function exportAll() {
  return { ...exportGenres(), plays: state.plays, genreLog: state.genreLog, players: state.players };
}

/** 既存データに追加する。同じIDのジャンルは新しい方を残す。 */
export function importData(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.genres)) throw new Error('このアプリのデータ形式ではありません');
  let genres = 0;
  for (const g of sanitizeGenres(data.genres)) {
    if ((state.genres.get(g.id)?.updatedAt ?? '') >= g.updatedAt) continue;
    if (pendingListener && !state.user && (state.synced[g.id] || bundledIds.has(g.id))) continue; // 共有中のジャンルの変更にはログインが必要
    putGenre(g);
    if (state.synced[g.id]) markPending(g.id);
    genres++;
  }
  const merge = (table, rows) => {
    const known = new Set(state[table].map((r) => r.id));
    const fresh = rows.filter((r) => r.id && !known.has(r.id));
    fresh.forEach((r) => { state[table].push(r); write(table, 'put', r); });
    return fresh.length;
  };
  const plays = merge('plays', list(data.plays).map((p) => ({
    id: str(p.id), at: date(p.at), player: str(p.player), genreId: str(p.genreId), genreName: str(p.genreName), mode: Object.hasOwn(MODES, str(p.mode)) ? p.mode : '',
    correct: num(p.correct), wrong: num(p.wrong), passed: num(p.passed), asked: num(p.asked), total: num(p.total),
    cleared: p.cleared === true, remaining: num(p.remaining), ranked: p.ranked === true,
  })));
  merge('genreLog', list(data.genreLog).map((r) => ({
    id: str(r.id), at: date(r.at), user: str(r.user), action: str(r.action),
    genreId: str(r.genreId), genreName: str(r.genreName), itemCount: num(r.itemCount),
  })));
  (Array.isArray(data.players) ? data.players : []).forEach((p) => addPlayer(str(p, 30)));
  return { genres, plays };
}
