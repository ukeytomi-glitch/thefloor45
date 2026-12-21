import test from 'node:test';
import assert from 'node:assert/strict';
import { startSharing } from '../js/share.js';
import { mergeGenres } from '../js/store.js';
import { fakeDatabase } from './support/firebase.js';

let serial = 0;
async function client(server, uid, prepare) {
  const store = await import(`../js/store.js?client=${++serial}`); // 端末ごとに独立した状態
  prepare?.(store);
  const status = [];
  const remote = server.remote(uid);
  store.state.user = uid ? { uid, name: uid } : null;
  const { flush } = startSharing({ remote, store, pushDelay: 1e6, onStatus: (s) => status.push(s) });
  await flush();
  return { store, remote, flush, status, genre: (id) => store.state.genres.get(id) };
}

const create = (c, itemNames = ['犬', '猫']) => c.store.saveGenre({ name: '動物', hint: '', entries: itemNames.map((name) => ({ name })) }).id;

async function pair(itemNames) {
  const server = fakeDatabase();
  const a = await client(server, 'A');
  const b = await client(server, 'B');
  const before = server.patches;
  const id = create(a, itemNames);
  await a.flush(); await b.flush();
  const settle = async () => { for (const c of [a, b, a, b]) await c.flush(); };
  return { server, a, b, id, settle, before };
}

test('新しいジャンルが他の端末と、後から開いた端末に届く', async () => {
  const { server, b, id, before } = await pair();
  assert.deepEqual(b.genre(id).items.map((i) => i.name), ['犬', '猫']);
  assert.equal((await client(server)).genre(id).name, '動物');
  assert.equal(server.patches - before, 1); // 受信した内容を送り返さない
});

test('同時に別のお題を変更しても、両方の変更が残る', async () => {
  const { a, b, id, settle } = await pair();
  const [dog, cat] = [a.genre(id).items[0], b.genre(id).items[1]];
  dog.name = 'いぬ'; a.store.touchGenre(a.genre(id), dog);
  cat.level = 'hard'; b.store.touchGenre(b.genre(id), cat);
  await settle();
  for (const c of [a, b]) {
    assert.deepEqual(c.genre(id).items.map((i) => [i.name, i.level]), [['いぬ', 'normal'], ['猫', 'hard']]);
    assert.deepEqual(c.store.state.pending, {});
  }
  assert.equal(b.genre(id).items[1], cat); // 画面が持つ参照は切れない
});

test('削除は全員に届き、後から開いた端末でも復活しない', async () => {
  const { server, a, b, id, settle } = await pair();
  a.store.deleteGenre(a.genre(id));
  await settle();
  assert.equal(b.genre(id), undefined);
  assert.equal(server.data.genres?.[id], undefined);
  assert.equal((await client(server)).genre(id), undefined);
});

test('オフライン中の変更は、つながったときに送られる', async () => {
  const { server, a, b, id, settle } = await pair();
  server.online = false;
  a.genre(id).items[0].name = 'いぬ'; a.store.touchGenre(a.genre(id), a.genre(id).items[0]);
  await a.flush();
  assert.equal(a.status.at(-1).state, 'error');
  assert.equal(a.store.state.pending[id], 'A');
  server.online = true;
  await settle();
  assert.equal(b.genre(id).items[0].name, 'いぬ');
  assert.equal(a.status.at(-1).state, 'online');
});

test('共有開始前に作ったジャンルは、勝手に公開しない', async () => {
  const server = fakeDatabase();
  let id;
  const a = await client(server, 'A', (store) => { id = create({ store }); });
  assert.equal(a.store.isLocalOnly(a.genre(id)), true);
  assert.equal(server.data.index, undefined);
  a.store.touchGenre(a.genre(id));
  await a.flush();
  assert.ok(server.data.index[id]);
  assert.equal(a.store.isLocalOnly(a.genre(id)), false);
});

test('統合では、片方の追加を残し、片方の削除を反映する', () => {
  const g = (updatedAt, ids) => ({ id: 'g', name: 'G', updatedAt, items: ids.map((id) => ({ id, name: id })) });
  const merged = mergeGenres(g('2026-01-02T00:00:00Z', ['a', 'c', 'x']), g('2026-01-01T00:00:00Z', ['a', 'b', 'y']), ['a', 'b', 'c']);
  assert.deepEqual(merged.items.map((i) => i.id), ['a', 'x', 'y']);
});

test('作成者と、お題の項目ごとに最後に変えた人を記録する', async () => {
  const { server, a, b, id, settle } = await pair();
  const [dog] = b.genre(id).items;
  b.store.editItem(b.genre(id), dog, { level: 'hard', name: dog.name });
  await settle();
  assert.equal(server.data.creators[id], 'A');
  assert.equal(server.data.index[id].by, 'B');
  const edits = server.data.edits[id][dog.id];
  assert.deepEqual([edits.name.uid, edits.level.uid, edits.image], ['A', 'B', undefined]);
  for (const c of [a, b]) assert.deepEqual(c.store.state.pendingEdits, {});
});

test('同じお題を同時に変えたら、採用された方の人だけを記録する', async () => {
  const { server, a, b, id, settle } = await pair();
  const [x, y] = [a.genre(id).items[0], b.genre(id).items[0]];
  a.store.editItem(a.genre(id), x, { name: '旧' });
  await new Promise((r) => { setTimeout(r, 5); });
  b.store.editItem(b.genre(id), y, { name: '新' });
  await b.flush(); // 後から変えた方が先に届く
  await settle();
  assert.equal(a.genre(id).items[0].name, '新');
  assert.equal(server.data.edits[id][x.id].name.uid, 'B');
  assert.deepEqual(a.store.state.pendingEdits, {});
});

test('作成者でない人の削除は取り消され、ジャンルが元に戻る', async () => {
  const { server, b, id, settle } = await pair();
  b.store.deleteGenre(b.genre(id));
  await settle();
  assert.ok(server.data.genres[id]);
  assert.equal(b.genre(id).name, '動物');
  assert.deepEqual(b.store.state.pending, {});
});

test('ログインしていない端末や、別の人の端末からは変更を送らない', async () => {
  const { server, a, b, id } = await pair();
  const before = server.patches;
  a.store.editItem(a.genre(id), a.genre(id).items[0], { name: 'いぬ' });
  a.remote.uid = null; a.store.state.user = null;
  await a.flush();
  a.remote.uid = 'B'; a.store.state.user = { uid: 'B', name: 'B' };
  await a.flush();
  assert.equal(server.patches, before);
  a.remote.uid = 'A'; a.store.state.user = { uid: 'A', name: 'A' };
  await a.flush(); await b.flush();
  assert.equal(b.genre(id).items[0].name, 'いぬ');
});

test('ジャンル名だけの変更が全員に届き、お題と難易度はそのまま残る', async () => {
  const { a, b, id, settle } = await pair();
  const dog = a.genre(id).items[0];
  dog.level = 'hard'; a.store.touchGenre(a.genre(id), dog);
  await settle();
  const items = structuredClone(b.genre(id).items);
  b.store.renameGenre(b.genre(id), 'どうぶつ');
  await settle();
  for (const c of [a, b]) {
    assert.equal(c.genre(id).name, 'どうぶつ');
    assert.deepEqual(c.genre(id).items, items);
  }
  assert.equal(b.store.state.genreLog.at(-1).action, '編集');
});
