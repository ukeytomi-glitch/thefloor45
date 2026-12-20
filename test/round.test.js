import test from 'node:test';
import assert from 'node:assert/strict';
import { MODES, Round, modeOf, weightedShuffle } from '../js/round.js';
import { LEVELS } from '../js/store.js';

function setup(count, options = {}) {
  let t = 1000;
  const events = [];
  const items = Array.from({ length: count }, (_, i) => `q${i}`);
  const round = new Round(items, { ...options, now: () => t, onEvent: (type, data) => events.push([type, data]) });
  round.start();
  return { round, events, items, advance: (ms) => { t += ms; round.tick(); }, of: (type) => events.filter((e) => e[0] === type) };
}

test('全問正解で重複なく出題し、残り時間を止めてCLEARになる', () => {
  const s = setup(20);
  for (let i = 0; i < 20; i++) { s.advance(1000); s.round.correct(); }
  assert.deepEqual(s.of('question').map((e) => e[1]).sort(), [...s.items].sort());
  s.advance(60_000);
  assert.deepEqual(s.round.summary(), { correct: 20, wrong: 0, passed: 0, asked: 20, total: 20, cleared: true, remaining: 25 });
  assert.equal(s.of('timeup').length, 0);
});

test('不正解では問題が変わらず、時間は進む', () => {
  const s = setup(3);
  const before = s.round.current;
  s.advance(5000); s.round.wrong(); s.advance(1000);
  assert.equal(s.round.current, before);
  assert.equal(s.round.remainingMs, 39_000);
  assert.deepEqual(s.of('wrong')[0], ['wrong', undefined]);
});

test('パスは3秒間操作を受け付けず、タイマーを止めずに次へ進む', () => {
  const s = setup(3);
  s.round.pass();
  s.advance(2999); s.round.correct();
  assert.equal(s.round.index, 0);
  assert.equal(s.round.correctCount, 0);
  s.advance(1);
  assert.equal(s.round.index, 1);
  assert.equal(s.round.remainingMs, 42_000);
});

test('最後の問題をパスすると3秒後にCLEAR', () => {
  const s = setup(1);
  s.round.pass(); s.advance(5000);
  assert.equal(s.round.outcome, 'clear');
  assert.equal(s.round.summary().remaining, 42);
  assert.equal(s.round.summary().correct, 0);
});

test('パスの表示中に45秒を迎えたら時間切れ', () => {
  const s = setup(1);
  s.advance(43_000); s.round.pass(); s.advance(2000);
  assert.equal(s.round.outcome, 'timeup');
});

test('時間切れ後の○は数えず、残り10秒の警告は1回だけ', () => {
  const s = setup(5);
  s.advance(34_999); assert.equal(s.of('warning').length, 0);
  s.advance(1); s.advance(50); assert.equal(s.of('warning').length, 1);
  s.advance(9950); s.round.correct();
  assert.deepEqual([s.round.outcome, s.round.correctCount, s.round.summary().remaining], ['timeup', 0, 0]);
});

test('難しいお題ほど先頭側に来にくく、45秒で出題される割合が下がる', () => {
  const items = ['easy', 'normal', 'hard'].flatMap((level) =>
    Array.from({ length: 10 }, (_, i) => ({ id: `${level}${i}`, level, weight: LEVELS[level].weight })));
  const shown = { easy: 0, normal: 0, hard: 0 };
  let seed = 1;
  const rng = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  for (let n = 0; n < 2000; n++) {
    const order = weightedShuffle(items, rng);
    assert.equal(new Set(order).size, 30);
    order.slice(0, 15).forEach((i) => { shown[i.level]++; });
  }
  const rate = (level) => shown[level] / 20_000;
  assert.ok(rate('easy') > rate('normal') + 0.1 && rate('normal') > rate('hard') + 0.1);
});

test('不正解は×を押した回数ではなく、問題ごとに数える', () => {
  const s = setup(4);
  s.round.wrong(); s.round.wrong(); s.round.wrong();
  assert.equal(s.round.wrongCount, 1);
  assert.equal(s.of('wrong').length, 3); // 音などの合図は押すたびに出す
  s.round.correct(); s.round.wrong(); s.round.wrong();
  assert.equal(s.round.wrongCount, 2);
  s.round.pass(); s.advance(3000); s.round.correct(); // ×のあとのパスは同じ問題なので数えない
  assert.deepEqual([s.round.summary().wrong, s.round.summary().correct, s.round.summary().passed], [2, 2, 1]);
});

test('パスも不正解に数える', () => {
  const s = setup(4);
  s.round.pass(); s.advance(3000);
  assert.deepEqual([s.round.wrongCount, s.round.passCount], [1, 1]);
  s.round.correct(); s.round.pass(); s.advance(3000);
  assert.deepEqual([s.round.wrongCount, s.round.passCount, s.round.correctCount], [2, 2, 1]);
});

test('じっくりでは、正解の答えを見せる間だけタイマーと操作を止める', () => {
  const s = setup(3, { holdMs: MODES.jikkuri.holdMs });
  const first = s.round.current;
  s.advance(5000); s.round.correct();
  s.advance(1499); s.round.correct(); s.round.wrong(); s.round.pass();
  assert.deepEqual([s.round.current, s.round.remainingMs, s.round.correctCount, s.round.wrongCount, s.round.passCount], [first, 40_000, 1, 0, 0]);
  s.advance(1);
  assert.notEqual(s.round.current, first);
  assert.equal(s.round.remainingMs, 40_000);
  s.advance(1000); assert.equal(s.round.remainingMs, 39_000);
  s.round.pass(); s.advance(3000); assert.equal(s.round.remainingMs, 36_000); // パスの間は止めない
});

test('じっくりでも、最後の正解はクリアになり、合計45秒で時間切れになる', () => {
  const clear = setup(1, { holdMs: 1500 });
  clear.advance(44_900); clear.round.correct(); clear.advance(1600);
  assert.deepEqual([clear.round.outcome, clear.round.remainingMs], ['clear', 100]);
  const late = setup(2, { holdMs: 1500 });
  late.round.correct(); late.advance(1500); late.advance(44_999); assert.equal(late.round.outcome, null);
  late.advance(1); assert.equal(late.round.outcome, 'timeup');
});

test('不明なモードは、じっくりとして扱う', () => {
  assert.deepEqual(['gangan', undefined, 'toString'].map(modeOf), ['gangan', 'jikkuri', 'jikkuri']);
});
