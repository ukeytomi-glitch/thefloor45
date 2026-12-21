import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest, cleanClaudeKey, normalizeCount, readItems, readSuggestions } from '../js/ai.js';

test('APIキーの前後に混ざった文字を除く', () => {
  assert.equal(cleanClaudeKey(' "sk-ant-api03-abc_DEF-1"\u200b '), 'sk-ant-api03-abc_DEF-1');
  assert.equal(cleanClaudeKey('tvly-abc'), '');
});

test('提案から選んだテーマは、広すぎるかを判断させない', () => {
  assert.doesNotMatch(buildRequest({ theme: 'サッカー', type: 'image' }), /提案から選ばれた/);
  assert.match(buildRequest({ theme: 'Jリーグのチーム', type: 'image', chosen: true }), /提案から選ばれた/);
});

test('要望と件数を依頼文に入れる', () => {
  const req = buildRequest({ theme: 'サッカー', nuance: ' 2000年代の日本代表 ', type: 'image', count: 30 });
  assert.match(req, /テーマ: サッカー/);
  assert.match(req, /<要望>\n2000年代の日本代表\n<\/要望>/);
  assert.match(req, /ちょうど30件/);
  assert.doesNotMatch(buildRequest({ theme: 'x', type: 'image' }), /要望/);
  assert.match(buildRequest({ nuance: '昭和のアイドル', type: 'image' }), /テーマ: （指定なし/);
});

test('件数は10件刻みの選択肢にそろえる', () => {
  assert.equal(normalizeCount('70'), 70);
  assert.equal(normalizeCount(35), 50);
  assert.equal(normalizeCount(undefined), 50);
});

test('候補は指定の件数までにする', () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ question: '', answer: `お題${i}`, level: 'easy' }));
  assert.equal(readItems({ items }, 'image', 10).entries.length, 10);
});

test('提案は名前のあるものを3件まで使う', () => {
  const s = readSuggestions({ suggestions: [{ name: 'A', reason: 'a' }, { name: ' ' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] });
  assert.deepEqual(s.map((x) => x.name), ['A', 'B', 'C']);
  assert.equal(readSuggestions({ suggestions: [] }), null);
  assert.equal(readSuggestions(null), null);
});

test('候補をお題に直し、書式の合わないものと重複を除く', () => {
  const image = readItems({ genre_name: 'Jリーグ', search_hint: 'サッカー クラブ', items: [
    { question: '', answer: '鹿島アントラーズ', level: 'easy' }, { answer: '鹿島アントラーズ', level: 'hard' },
    { answer: '', level: 'easy' }, { answer: '浦和レッズ', level: 'weird' }] }, 'image');
  assert.deepEqual(image, { name: 'Jリーグ', hint: 'サッカー クラブ', entries: [
    { name: '鹿島アントラーズ', level: 'easy' }, { name: '浦和レッズ', level: 'normal' }] });

  const cloze = readItems({ items: [{ question: '日本一高い山は【富士山】', answer: '富士山', level: 'easy' }, { question: '括弧なし', answer: 'x', level: 'easy' }] }, 'cloze');
  assert.deepEqual(cloze.entries, [{ text: '日本一高い山は【富士山】', name: '富士山', level: 'easy' }]);
  assert.equal(cloze.hint, '');

  const reading = readItems({ items: [{ question: '海豚', answer: 'いるか', level: 'hard' }, { question: '海豚', answer: 'かいとん', level: 'easy' }] }, 'reading');
  assert.deepEqual(reading.entries, [{ text: '海豚', name: 'いるか', level: 'hard' }]);
});
