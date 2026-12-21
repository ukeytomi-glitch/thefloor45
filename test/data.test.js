import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, cleanTavilyKey, contextTerms, normalizeName, rankPages } from '../js/images.js';
import { parseItems } from '../js/quiz.js';
import { sanitizeGenres } from '../js/store.js';

const page = (title, index, src = `https://x/${title}.jpg`) => ({ title, index, thumbnail: src && { source: src } });

test('検索語にジャンル名と補足ワードを含める', () => {
  assert.equal(buildQuery({ name: 'ちいかわ', hint: 'キャラクター' }, 'うさぎ'), 'ちいかわ キャラクター うさぎ');
  assert.equal(buildQuery({ name: 'ちいかわ', hint: 'キャラクター' }, 'うさぎ', 'genre'), 'ちいかわ キャラクター うさぎ');
  assert.equal(buildQuery({ name: 'ちいかわ', hint: 'キャラクター' }, 'うさぎ', 'item'), 'うさぎ');
  assert.deepEqual(contextTerms({ name: '世界の建物', hint: '建築　塔' }), ['建築', '塔']);
});

test('文脈を確認できない同名記事は信頼しない', () => {
  const shark = { ...page('ハチワレ', 1), description: 'ネズミザメ目の動物', extract: 'ハチワレは、サメの一種。', categories: [{ title: 'Category:サメ' }] };
  assert.equal(rankPages([shark], 'ハチワレ', { name: 'ちいかわ', hint: '' })[0].confident, false);
  assert.equal(rankPages([shark], 'ハチワレ', { name: '海の生き物', hint: 'サメ' })[0].confident, true);
});

test('文脈を確認でき、記事名が一致する候補を先頭にする', () => {
  const r = rankPages([page('東京建物', 1), { ...page('東京タワー', 2), extract: '観光名所' }, page('画像なし', 3, null)], '東京タワー', { name: '世界の建物', hint: '観光' });
  assert.deepEqual(r.map((c) => [c.label, c.confident]), [['東京タワー', true], ['東京建物', false]]);
});

test('表記ゆれを同一視する', () => {
  assert.equal(normalizeName('ウサギ (ちいかわ)'), normalizeName('うさぎ'));
});

test('お題の空行と重複を除く', () => {
  assert.deepEqual(parseItems(' 犬 \r\n\n猫\n犬\nＡ\nA'), ['犬', '猫', 'Ａ']);
});

test('取り込み時に危険なURLや壊れた項目を除く', () => {
  const [g, ...rest] = sanitizeGenres([null, { id: 'a' }, { id: 'a', name: 'G', items: [{ name: 'x', image: { url: 'javascript:alert(1)' } }, {}] }]);
  assert.equal(rest.length, 0);
  assert.deepEqual([g.items.length, g.items[0].image], [1, null]);
});

test('貼り付けで混ざった文字を除いてTavilyのキーを取り出す', () => {
  const key = 'tvly-dev-Ab_1-xyz9';
  for (const text of [key, ` ${key}\n`, `"${key}"`, `Bearer ${key}`, `TAVILY_API_KEY=${key}`, `\u200b${key}\ufeff`, 'ｔｖｌｙ-dev-Ab_1-xyz9']) {
    assert.equal(cleanTavilyKey(text), key);
  }
  assert.equal(cleanTavilyKey('my-github-password'), '');
});
