import { COUNTS, DEFAULT_COUNT, MAX_NUANCE, checkClaudeKey, cleanClaudeKey, generateItems } from './ai.js';
import { connectCloud } from './cloud.js';
import { FIREBASE } from './config.js';
import { play, setMuted, unlockAudio } from './audio.js';
import { runGame } from './game.js';
import {
  PROVIDERS, QUERY_MODES, buildQuery, checkImages, checkTavilyKey, cleanTavilyKey, fileToDataUrl, findImage, isBroken, loadImage, mapLimit, searchImages,
} from './images.js';
import { TYPES, itemKey, makeEntry, parseEntries, parseItems, questionText, toLine, typeOf } from './quiz.js';
import { startRecords } from './records.js';
import { MODES, compareScores, modeOf } from './round.js';
import { startSharing } from './share.js';
import * as store from './store.js';
import {
  LEVELS, addPlayer, deleteGenre, editItem, exportAll, exportGenres, genreNameTaken, importData, isLocalOnly, levelOf, openStore,
  playableItems, removeItem, removePlayer, renameGenre, saveGenre, state, touchGenre, updateSettings, userNameKey,
} from './store.js';
import { button, download, eyeIcon, field, formatDate, formatDay, h, picture, toast } from './ui.js';

const app = document.getElementById('app');
const session = { player: '', genreId: null }; // 今の挑戦者と選択中のジャンル
const jobs = new Map(); // 画像取得中のジャンル: id → { done, total }
let current = { view: null, arg: null };
let stopGame = null;
let stopAi = null; // 候補を作っている途中のAIを止める
const sharing = !!FIREBASE.databaseURL;
let cloud = null; // Firebaseとの接続。つながるまで null
let cloudFailed = false;
let sharer = null;
let records = null;
let shareStatus = { state: 'connecting' };

const NAV = { home: 'プレイ', ranking: 'ランキング', genres: 'ジャンル', history: '履歴', settings: '設定', help: '使い方' };
const views = { home, game, result, ranking, genres, genreForm, genreImages, history, settings, help };

function go(view, arg) {
  stopGame?.();
  stopGame = null;
  stopAi?.();
  stopAi = null;
  live.forEach((entry) => entry.stop?.());
  live.clear();
  current = { view, arg };
  document.body.classList.toggle('playing', view === 'game');
  const tab = { genreForm: 'genres', genreImages: 'genres', result: 'home' }[view] ?? view;
  document.getElementById('nav').replaceChildren(...Object.entries(NAV).map(([id, label]) =>
    h('button', { type: 'button', 'aria-current': id === tab && 'page', onclick: () => go(id) }, label)));
  views[view](arg);
  window.scrollTo(0, 0);
}

const render = (...nodes) => app.replaceChildren(...nodes.flat().filter(Boolean));
let brokenOnly = null; // 表示できないお題だけに絞っているジャンルのID
let updateChecks = () => {}; // 開いているお題画面に、画像の確認結果を反映する

// 開いている画面が使う共有データ。画面を離れると購読をやめる
const live = new Map();
function watch(path, limit) {
  if (!cloud) return undefined;
  if (!live.has(path)) {
    const entry = { value: undefined };
    live.set(path, entry);
    entry.stop = cloud.watch(path, limit, (value) => { entry.value = value ?? {}; refreshSoon(); });
  }
  return live.get(path).value; // 届くまで undefined
}

const genreList = () => [...state.genres.values()].sort((a, b) => a.name.localeCompare(b.name, 'ja'));

// ---- 共有 ----

const shareText = () => (!sharing ? 'ジャンルはこの端末の中だけに保存されます。'
  : { connecting: '共有データベースに接続しています…', online: '自動共有: オン。追加や変更は全員に反映されます。', error: shareStatus.message }[shareStatus.state]);

const shareLine = () => h('p', { class: `dim share ${shareStatus.state === 'error' ? 'error' : ''}`, role: 'status' }, shareText());

function onShareStatus(status) {
  if (status.state === 'error' && status.message !== shareStatus.message) toast(status.message);
  shareStatus = status;
  document.querySelectorAll('.share').forEach((el) => el.replaceWith(shareLine()));
}

// 他の人の変更で一覧を描き直す。入力中やボタンを押している最中は、終わるまで待つ。
let refreshTimer;
let pressing = false;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (!['home', 'genres', 'genreImages', 'history', 'ranking', 'result'].includes(current.view) && !document.querySelector('.gate')) return;
    if (pressing || document.querySelector('dialog[open]') || document.activeElement?.matches('input, select, textarea')) return refreshSoon();
    const { scrollX, scrollY } = window;
    views[current.view](current.arg);
    window.scrollTo(scrollX, scrollY);
  }, 300);
}
document.addEventListener('pointerdown', () => { pressing = true; });
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => { pressing = false; });

// ---- ログイン ----

const account = () => cloud?.account ?? { status: cloudFailed || !sharing ? 'unavailable' : 'loading' };
const me = () => (account().status === 'in' ? account() : null);
const isSelf = (name) => !!me() && userNameKey(name) === me().key;
const userName = (uid) => cloud?.users[uid]?.name ?? '不明な人';
const canEdit = () => !sharing || !!me();
const canDelete = (g) => !sharing || isLocalOnly(g) || (!!me() && (me().admin || cloud.creators[g.id] === me().uid));
const LOGIN_TEXT = { loading: '接続しています…', unavailable: '今はログインできません。練習はできます。', out: 'Googleアカウントでログインしてください。', unnamed: 'アプリで使う名前を決めてください。' };

/** LINEなどのアプリ内ブラウザでは、Googleがログインを拒否する。 */
const inAppBrowser = /\bLine\/|FBAN|FBAV|Instagram|MicroMessenger|; wv\)/.test(navigator.userAgent);

async function signIn() {
  if (inAppBrowser) {
    if (/\bLine\//.test(navigator.userAgent)) location.href = `${location.origin}${location.pathname}?openExternalBrowser=1`;
    else toast('このアプリ内の画面ではログインできません。SafariやChromeで開いてください');
    return;
  }
  try {
    await cloud.signIn();
  } catch (e) {
    if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) return;
    console.error(e);
    toast({
      'auth/popup-blocked': 'ログイン画面が開けませんでした。ポップアップを許可してください',
      'auth/unauthorized-domain': 'このURLではログインが許可されていません。Firebaseの承認済みドメインを確認してください',
      'auth/network-request-failed': '通信できませんでした。接続を確認してください',
    }[e.code] ?? 'ログインできませんでした');
  }
}

async function signOut() {
  const { uid } = account();
  await Promise.race([Promise.all([sharer?.flush(), records?.flush()]), new Promise((r) => { setTimeout(r, 3000); })]);
  const unsent = Object.values(state.pending).includes(uid) || Object.values(state.outbox).some((e) => e.row.uid === uid);
  if (unsent && !confirm('まだ送信できていない変更があります。この端末で次に同じアカウントでログインするまで共有されません。ログアウトしますか？')) return;
  await cloud.signOut();
}

/** 名前の登録と変更。 */
function openNameDialog() {
  if (document.querySelector('dialog[open]')) return;
  const first = account().status === 'unnamed';
  const name = h('input', { value: me()?.name ?? '', maxlength: 20, required: true, autocomplete: 'off' });
  const message = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, first ? 'この名前で始める' : '名前を変更');
  const dialog = h('dialog', { onclose: () => dialog.remove() });
  async function save(e) {
    e.preventDefault();
    submit.disabled = true;
    message.textContent = '';
    try {
      await cloud.saveName(name.value);
      dialog.close();
      toast('名前を登録しました');
    } catch (err) {
      message.textContent = /[ぁ-ん]/.test(err.message) ? err.message : '通信できませんでした。もう一度お試しください。';
    }
    submit.disabled = false;
  }
  dialog.append(h('form', { class: 'stack', style: 'gap:16px', onsubmit: save },
    h('h2', {}, first ? '名前を決める' : '名前を変更'),
    field('名前（20文字まで）', name, 'ランキングや編集の記録に表示され、全員に見えます。Googleアカウントの名前やメールアドレスは表示しません。'),
    message,
    h('div', { class: 'row' }, submit, button(first ? 'あとで' : 'キャンセル', () => dialog.close()))));
  document.body.append(dialog);
  dialog.showModal();
}

const loginButton = () => ({
  out: button('Googleでログイン', signIn, 'primary'), unnamed: button('名前を決める', openNameDialog, 'primary'),
})[account().status];

/** ログインが必要な場所に出す案内。 */
const gate = (text) => h('div', { class: 'empty gate' }, h('p', {}, text), h('p', { class: 'dim' }, LOGIN_TEXT[account().status]), loginButton());

const accountPanel = () => h('div', { class: 'stack account-panel' }, me()
  ? [h('p', {}, h('strong', {}, me().name), ` としてログイン中${me().admin ? '（管理者）' : ''}`),
    h('div', { class: 'row' }, button('名前を変更', openNameDialog, 'small'), button('ログアウト', signOut, 'small'))]
  : [h('p', { class: 'dim' }, LOGIN_TEXT[account().status]), h('div', { class: 'row' }, loginButton(), account().status === 'unnamed' && button('ログアウト', signOut))]);

const accountButton = document.getElementById('account');
accountButton.addEventListener('click', () => (({ out: signIn, unnamed: openNameDialog })[account().status] ?? (() => go('settings')))());
function syncAccount() {
  accountButton.hidden = !sharing || account().status === 'unavailable';
  accountButton.textContent = { loading: '接続中…', out: 'ログイン', unnamed: '名前を決める' }[account().status] ?? me()?.name ?? '';
  document.querySelectorAll('.account-panel').forEach((el) => el.replaceWith(accountPanel()));
}

function onAccount(now, before) {
  state.user = now.status === 'in' ? { uid: now.uid, name: now.name } : null;
  // 名乗っている人を、ログインや改名に合わせる
  if (now.status === 'in' && (!session.player || session.player === before.name)) session.player = now.name;
  else if (now.status === 'out' && session.player === before.name) session.player = '';
  syncAccount();
  refreshSoon();
  if (now.status === 'unnamed' && current.view !== 'game') openNameDialog();
  sharer?.flush();
  records?.flush();
}

// ---- プレイ ----

const KINDS = {
  practice: { label: '練習', text: '自由に遊べます。ランキングには載りません。' },
  ranked: { label: 'ランキング', text: 'ジャンルごとの最高成績が、全員に表示されます。' },
};

function home() {
  const ranked = sharing && state.settings.kind === 'ranked';
  const names = [...(me() ? [me().name] : []), ...state.players.filter((p) => !isSelf(p))];
  const challenger = () => (ranked ? me()?.name ?? '' : session.player);
  const nameInput = h('input', {
    value: names.includes(session.player) ? '' : session.player, placeholder: '名前を入力', maxlength: 30,
    oninput: () => { session.player = nameInput.value.trim(); sync(); },
  });
  const chips = names.map((p) => h('button', {
    type: 'button', class: 'chip',
    onclick: () => { session.player = p; nameInput.value = ''; sync(); },
  }, p));
  const list = genreList();
  const canPlay = (g) => playableItems(g).length > 0 && !(ranked && isLocalOnly(g));
  const tiles = list.map((g) => {
    const n = playableItems(g).length;
    return h('button', {
      type: 'button', class: 'tile', disabled: !canPlay(g),
      onclick: () => { session.genreId = g.id; sync(); },
    }, h('strong', {}, g.name), h('span', {}, !n ? '出題できるお題がありません' : canPlay(g) ? `${TYPES[typeOf(g)].label} ${n}問` : '共有していないため、記録できません'));
  });
  const modes = Object.entries(MODES).map(([id, m]) => h('button', {
    type: 'button', class: 'mode', onclick: () => { updateSettings({ mode: id }); sync(); },
  }, h('strong', {}, m.label), h('span', {}, m.text)));
  const kinds = Object.entries(KINDS).map(([id, k]) => h('button', {
    type: 'button', class: 'mode', 'aria-pressed': String((id === 'ranked') === ranked), onclick: () => { updateSettings({ kind: id }); home(); },
  }, h('strong', {}, k.label), h('span', {}, k.text)));
  const startButton = button('スタート', start, 'buzzer');
  const note = h('p', { role: 'status' });

  function sync() {
    chips.forEach((c, i) => c.setAttribute('aria-pressed', String(names[i] === session.player)));
    tiles.forEach((t, i) => t.setAttribute('aria-pressed', String(list[i].id === session.genreId)));
    const mode = modeOf(state.settings.mode);
    modes.forEach((m, i) => m.setAttribute('aria-pressed', String(Object.keys(MODES)[i] === mode)));
    const genre = state.genres.get(session.genreId);
    const ready = genre && canPlay(genre);
    const player = challenger();
    startButton.disabled = !player || !ready;
    note.textContent = !player ? (ranked ? 'ランキングに挑戦するにはログインしてください' : '挑戦する人を決めてください')
      : !ready ? 'ジャンルを選んでください' : `${player} さんが「${genre.name}」に${MODES[mode].label}挑戦${ranked ? '（ランキング）' : ''}`;
  }

  function start() {
    unlockAudio();
    session.ranked = ranked;
    if (ranked) session.player = challenger();
    else if (!isSelf(session.player)) addPlayer(session.player);
    go('game');
  }

  sync();
  render(
    sharing && h('section', { class: 'stack pick-kind' }, h('h2', {}, 'モード'), h('div', { class: 'modes' }, kinds)),
    ranked ? h('section', { class: 'stack pick-player' }, h('h2', {}, '挑戦する人'),
      me() ? h('p', {}, h('strong', {}, me().name), ' さんの記録になります') : gate('ランキングには、ログインした本人の記録だけが残ります。'))
      : h('section', { class: 'stack pick-player' }, h('h2', {}, '挑戦する人'),
      chips.length > 0 && h('div', { class: 'row' }, chips),
      h('div', { class: 'newcomer' }, field(chips.length ? 'ほかの人' : '名前', nameInput))),
    h('section', { class: 'stack' }, h('h2', {}, 'ジャンル'),
      tiles.length ? h('div', { class: 'floor' }, tiles) : h('div', { class: 'empty' },
        h('p', {}, 'ジャンルがまだありません。画像・穴埋め・読み方のクイズを作れます。'),
        button('ジャンルを作る', () => go('genreForm'), 'primary'))),
    tiles.length > 0 && h('section', { class: 'stack pick-mode' }, h('h2', {}, '進み方'), h('div', { class: 'modes' }, modes)),
    tiles.length > 0 && h('div', { class: 'startbar' }, note, startButton),
  );
}

function game() {
  if (!state.genres.has(session.genreId)) { // 他の人が削除した
    go('home');
    return toast('このジャンルは削除されました');
  }
  if (session.ranked && !me()) {
    go('home');
    return toast('ランキングに挑戦するにはログインしてください');
  }
  stopGame = runGame(app, {
    genre: state.genres.get(session.genreId),
    player: session.player,
    uid: session.ranked || isSelf(session.player) ? me()?.uid ?? '' : '',
    ranked: !!session.ranked,
    mode: modeOf(state.settings.mode),
    onFinish: (record) => go('result', record),
    onAbort: (message) => { go('home'); if (message) toast(message); },
  });
}

/** 順位表。同じ成績は同じ順位にする。 */
function rankRows(scores) {
  const rows = Object.entries(scores ?? {}).map(([uid, s]) => ({ uid, ...s })).sort((a, b) => compareScores(a, b) || a.at - b.at);
  rows.forEach((row, i) => { row.rank = i && !compareScores(rows[i - 1], row) ? rows[i - 1].rank : i + 1; });
  return rows;
}

function rankNote(r) {
  if (!r.ranked) return null;
  const scores = watch(`scores/${r.genreId}/${modeOf(r.mode)}`);
  const sending = Object.values(state.outbox).some((e) => e.row.ranked && e.row.uid === r.uid);
  const mine = rankRows(scores).find((s) => s.uid === r.uid);
  return h('p', { role: 'status' }, sending ? 'ランキングに記録しています…（通信できないときは、つながり次第送ります）'
    : mine ? `自己ベスト ${mine.correct}問正解 / 現在 ${mine.rank}位` : 'ランキングを読み込んでいます…');
}

function result(r) {
  render(h('section', { class: `result ${r.cleared ? 'cleared' : ''}` },
    h('div', { class: 'headline' }, r.cleared ? 'クリア！' : '時間切れ'),
    h('h2', {}, `${r.player} さん「${r.genreName}」`),
    h('div', { class: 'num' }, r.correct, h('small', {}, ` 問正解 / ${r.asked}問出題`)),
    h('p', { class: 'dim' }, `${MODES[modeOf(r.mode)].label}　残り ${r.remaining.toFixed(1)}秒　× ${r.wrong}問（うちパス ${r.passed}問）　全${r.total}問`),
    rankNote(r),
    h('div', { class: 'row' },
      r.ranked ? button('ランキングを見る', () => go('ranking', { genreId: r.genreId, mode: r.mode }), 'primary')
        : button('次の挑戦者へ', () => { session.player = ''; go('home'); }, 'primary'),
      button(r.ranked ? 'もう一度挑戦' : '同じ人でもう一度', () => { unlockAudio(); go('game'); }),
      button('ジャンルを変える', () => go('home')),
      button('履歴を見る', () => go('history')))));
}

// ---- ランキング ----

function ranking(arg = {}) {
  const list = genreList().filter((g) => !isLocalOnly(g));
  const genre = list.find((g) => g.id === (arg.genreId ?? session.genreId)) ?? list[0];
  const mode = modeOf(arg.mode ?? state.settings.mode);
  if (!sharing || !genre) return render(h('h1', {}, 'ランキング'), h('div', { class: 'empty' }, 'ランキングを表示できるジャンルがありません。'));
  current.arg = { genreId: genre.id, mode }; // 一覧が更新されても、見ている表を変えない
  const scores = watch(`scores/${genre.id}/${mode}`);
  const rows = rankRows(scores);
  const pick = (change) => go('ranking', { genreId: genre.id, mode, ...change });
  function removeScore(row) {
    if (!confirm(`${userName(row.uid)} さんの記録を消しますか？元に戻せません。`)) return;
    cloud.update({ [`scores/${genre.id}/${mode}/${row.uid}`]: null }).catch(() => toast('記録を消せませんでした'));
  }
  render(
    h('div', { class: 'head' }, h('h1', {}, 'ランキング'),
      button('このジャンルに挑戦', () => { session.genreId = genre.id; updateSettings({ kind: 'ranked', mode }); go('home'); }, 'primary')),
    h('div', { class: 'row' },
      h('select', { 'aria-label': 'ジャンル', onchange: (e) => pick({ genreId: e.target.value }) },
        list.map((g) => h('option', { value: g.id, selected: g === genre }, g.name))),
      h('select', { 'aria-label': '進み方', onchange: (e) => pick({ mode: e.target.value }) },
        Object.entries(MODES).map(([id, m]) => h('option', { value: id, selected: id === mode }, m.label)))),
    scores === undefined ? h('div', { class: 'empty' }, cloudFailed ? '共有データベースに接続できません。' : '読み込んでいます…')
      : h('div', { class: 'rank' }, table(['順位', '名前', '正解', '不正解', '残り時間', '出題', '達成日時', me()?.admin && '管理'].filter(Boolean), rows.map((r) => [
        r.rank, r.uid === me()?.uid ? h('strong', {}, `${userName(r.uid)}（自分）`) : userName(r.uid), `${r.correct}問`, `${r.wrong}問`,
        `${r.remaining.toFixed(1)}秒`, `${r.asked} / ${r.total}`, formatDate(r.at),
        me()?.admin && button('消す', () => removeScore(r), 'small danger', { 'aria-label': `${userName(r.uid)}の記録を消す` })].filter((c) => c !== undefined && c !== false)))),
    h('p', { class: 'dim' }, '1人につき最高成績の1件だけが載ります。順位は、正解の多さ、不正解（パスを含む）の少なさ、残り時間の長さの順で決まります。'),
  );
}

// ---- ジャンル管理 ----

/** 作成者と最終更新者。 */
function creditText(g) {
  if (!sharing || isLocalOnly(g) || !cloud) return '';
  const creator = cloud.creators[g.id];
  const by = cloud.index[g.id]?.by;
  return `作成: ${creator ? userName(creator) : '記録なし'}${by ? ` / 最終更新: ${userName(by)}（${formatDay(g.updatedAt)}）` : ''}`;
}

function genres() {
  render(
    h('div', { class: 'head' }, h('h1', {}, 'ジャンル'), button('ジャンルを作る', () => go('genreForm'), 'primary')),
    shareLine(),
    !canEdit() && h('p', { class: 'dim' }, 'ジャンルの作成と編集にはログインが必要です。'),
    state.genres.size
      ? h('div', { class: 'list' }, genreList().map((g) => {
        const usable = playableItems(g).length;
        const bad = playableItems(g).filter((i) => i.image && isBroken(i.image.url)).length; // 確認済みの分だけ
        return h('div', {},
          h('div', {}, h('h2', {}, g.name), h('p', { class: 'dim' }, `${TYPES[typeOf(g)].label} / お題 ${g.items.length}件 / 出題できる ${usable - bad}件${bad ? ` / 表示できない ${bad}件` : ''}${sharing && isLocalOnly(g) ? ' / この端末だけ' : ''}`),
            creditText(g) && h('p', { class: 'dim' }, creditText(g))),
          h('div', { class: 'row' },
            sharing && me() && isLocalOnly(g) && button('みんなに共有', () => { touchGenre(g); genres(); }, 'small primary'),
            button(typeOf(g) === 'image' ? 'お題と画像' : 'お題', () => go('genreImages', g.id), 'small', { 'aria-label': `${g.name}のお題` }),
            button('遊ぶ', () => { session.genreId = g.id; go('home'); }, 'small primary', { disabled: !usable, 'aria-label': `${g.name}で遊ぶ` })));
      }))
      : h('div', { class: 'empty' }, 'まだ登録がありません。'),
  );
}

function genreForm(id) {
  const g = state.genres.get(id);
  if (!canEdit()) return render(h('h1', {}, g ? 'ジャンルを編集' : 'ジャンルを作る'), gate('ジャンルの作成と編集にはログインが必要です。'));
  let type = typeOf(g);
  const initial = new Set(g?.items.map((i) => itemKey(type, i)));
  const name = h('input', { value: g?.name ?? '', maxlength: 60, required: true, placeholder: '例: ちいかわ' });
  const hint = h('input', { value: g?.hint ?? '', maxlength: 100, placeholder: '例: 漫画 キャラクター' });
  const items = h('textarea', {}, g ? g.items.map((i) => toLine(type, i)).join('\n') : '');
  const count = h('p', { class: 'dim', role: 'status' });
  const problems = h('ul', { class: 'problems' });
  const preview = h('div', { class: 'preview' });
  const itemsLabel = h('span');
  const itemsHelp = h('p', { class: 'dim' });
  const hintField = field('検索の補足ワード（任意）', hint, '画像検索の確認で、検索ワードを「ジャンル名＋補足ワード＋お題」にしたときに添えます。Wikipediaでは、ジャンルに合う記事かの判定にも使います。「世界の建物」なら「建築」のように、お題の説明文に出てきそうな語が効果的です。');
  const blankButton = h('div', {}, button('選んだ部分を【】で囲む', wrapBlank, 'small'));
  const submitButton = h('button', { class: 'btn primary', type: 'submit' });
  const kinds = Object.entries(TYPES).map(([value, t]) => h('button', {
    type: 'button', class: 'mode', onclick: () => { type = value; syncType(); },
  }, h('strong', {}, t.label), h('span', {}, t.text)));
  const aiLevels = new Map(); // AIが付けた難易度: お題の見分け値 → 難易度。新しいお題を保存するときに使う
  const ai = aiPanel({
    type: () => type,
    onItems(result) {
      const have = new Set(parseEntries(type, items.value).entries.map((e) => itemKey(type, e)));
      const fresh = result.entries.filter((e) => !have.has(itemKey(type, e)));
      fresh.forEach((e) => aiLevels.set(itemKey(type, e), e.level));
      items.value = [items.value.trimEnd(), ...fresh.map((e) => toLine(type, e))].filter(Boolean).join('\n');
      if (!name.value.trim()) name.value = result.name;
      if (type === 'image' && !hint.value.trim()) hint.value = result.hint;
      syncItems();
      return fresh.length;
    },
  });

  function syncType() {
    kinds.forEach((k, i) => k.setAttribute('aria-pressed', String(Object.keys(TYPES)[i] === type)));
    const image = type === 'image';
    itemsLabel.textContent = TYPES[type].items;
    items.placeholder = TYPES[type].placeholder;
    itemsHelp.textContent = [TYPES[type].help, g && (image
      ? '名前を直すときは「お題と画像」の画面で、お題ごとの「編集」を使うと、画像と難易度が残ります。'
      : '問題の文字を直すときは「お題」の画面で、お題ごとの「編集」を使うと、難易度が残ります。')].filter(Boolean).join(' ');
    itemsHelp.hidden = !itemsHelp.textContent;
    hintField.hidden = !image;
    blankButton.hidden = type !== 'cloze';
    submitButton.textContent = image ? '保存して画像を取得' : '保存';
    syncItems();
  }

  /** 件数、書式の違う行、問題と答えの分かれ方を出す。 */
  function syncItems() {
    const { entries, errors } = parseEntries(type, items.value);
    count.textContent = `${entries.length}件（重複と空行は除きます）`;
    problems.hidden = !errors.length;
    problems.replaceChildren(...errors.slice(0, 5).map((e) => h('li', {}, `${e.line}行目「${e.text.slice(0, 30)}」: ${e.message}`)),
      ...(errors.length > 5 ? [h('li', {}, `ほか${errors.length - 5}行`)] : []));
    preview.hidden = type === 'image' || !entries.length;
    preview.replaceChildren(...(preview.hidden ? [] : [table(['番号', '問題', '答え'], entries.map((e, i) => [i + 1, questionText(type, e), e.name]))]));
  }

  function wrapBlank() {
    const { selectionStart: from, selectionEnd: to, value } = items;
    items.setRangeText(`【${value.slice(from, to)}】`, from, to, 'end');
    if (from === to) items.setSelectionRange(from + 1, from + 1);
    items.focus();
    syncItems();
  }

  items.addEventListener('input', syncItems);
  syncType();

  async function submit(e) {
    e.preventDefault();
    if (!canEdit()) return toast('ログインしてから保存してください');
    const { entries: parsed, errors } = parseEntries(type, items.value);
    // AIが作ったお題には、AIが付けた難易度を付ける（すでにあるお題の難易度は変えない）
    const entries = parsed.map((e) => {
      const key = itemKey(type, e);
      return !initial.has(key) && aiLevels.has(key) ? { ...e, level: aiLevels.get(key) } : e;
    });
    const data = { id, type, name: name.value.trim(), hint: hint.value.trim(), entries };
    if (!data.name) return toast('ジャンル名を入力してください');
    if (errors.length) {
      problems.scrollIntoView({ block: 'center' });
      return toast(`${errors[0].line}行目を直してください: ${errors[0].message}`);
    }
    if (!entries.length) return toast('お題を1件以上入力してください');
    if (genreNameTaken(data.name, id)) return toast('同じ名前のジャンルがすでにあります');
    // 編集中に他の人が追加したお題を消さない
    const known = new Set([...initial, ...entries.map((e) => itemKey(type, e))]);
    for (const i of g?.items ?? []) if (!known.has(itemKey(type, i))) entries.push({ name: i.name, ...(i.text && { text: i.text }) });
    const contextChanged = g && (g.name !== data.name || g.hint !== data.hint);
    const needsImage = (i) => !i?.image || (i.review && contextChanged);
    // 検索する前に、検索ワードとお題を確かめてもらう。キャンセルなら保存もせず、この画面に戻る
    let queryMode = null;
    if (type === 'image') {
      const old = new Map(g?.items.map((i) => [itemKey(type, i), i]));
      const names = entries.filter((e) => needsImage(old.get(itemKey(type, e)))).map((e) => e.name);
      if (names.length) {
        const answer = await confirmImageSearch(data, names, { skip: '保存だけする（画像は検索しない）', cancel: 'キャンセルして直す' });
        if (!answer) return;
        if (answer !== 'skip') queryMode = answer;
      }
      if (!canEdit()) return toast('ログインしてから保存してください');
      if (genreNameTaken(data.name, id)) return toast('同じ名前のジャンルがすでにあります');
    }
    const genre = saveGenre(data);
    go('genreImages', genre.id);
    if (queryMode) fetchImages(genre, genre.items.filter(needsImage), queryMode);
  }

  function remove() {
    if (!confirm(`「${g.name}」を${sharing && !isLocalOnly(g) ? '全員の画面から' : ''}削除しますか？プレイ履歴は残ります${sharing ? 'が、ランキングは消えます' : ''}。`)) return;
    if (state.genres.has(id)) deleteGenre(g); // 確認中に他の人が削除していることもある
    go('genres');
  }

  render(
    h('h1', {}, g ? 'ジャンルを編集' : 'ジャンルを作る'),
    h('form', { class: 'stack', style: 'gap:18px', onsubmit: submit },
      g ? h('p', { class: 'dim' }, `種類: ${TYPES[type].label}（あとから変えられません）`)
        : h('div', { class: 'stack' }, h('h2', {}, 'クイズの種類'), h('div', { class: 'modes types' }, kinds), h('p', { class: 'dim' }, '種類は、保存したあとは変えられません。')),
      ai,
      field('ジャンル名', name),
      g && h('div', {}, button('ジャンル名だけを保存', () => {
        const error = saveName(g, name.value);
        if (error) return toast(error);
        toast('ジャンル名を変更しました（お題は保存していません）');
        go('genreImages', id);
      }, 'small')),
      hintField,
      h('div', { class: 'stack' }, field(itemsLabel, items), itemsHelp, blankButton, count, problems, preview),
      sharing && h('p', { class: 'dim' }, `保存すると、ジャンル名とお題が、このアプリを開いた全員に表示されます。編集した人として「${me().name}」の名前が残ります。`),
      h('div', { class: 'row' },
        submitButton,
        button('キャンセル', () => (g ? go('genreImages', id) : go('genres'))))),
    g && me()?.admin && !isLocalOnly(g) && creatorPicker(g),
    g && !canDelete(g) && h('p', { class: 'dim' }, 'このジャンルを削除できるのは、作成者と管理者だけです。'),
    g && canDelete(g) && h('section', { class: 'stack dangerzone' },
      h('h2', {}, 'ジャンルを削除'),
      h('p', {}, sharing && !isLocalOnly(g) ? '全員の画面から消え、ランキングも消えます。プレイ履歴は残ります。' : 'この端末から消えます。プレイ履歴は残ります。'),
      button('このジャンルを削除', remove, 'danger')),
  );
}

/**
 * テーマの単語と自由な要望（ニュアンス）から、選んだ件数だけAIにお題の候補を作ってもらう欄。
 * 広すぎるテーマなら、ジャンルを3つ提案してもらい選ぶ。
 * onItems(result) は候補を入力欄に入れ、入れた件数を返す。
 */
function aiPanel({ type, onItems }) {
  const panel = h('section', { class: 'stack ai-panel' });
  const theme = h('input', { maxlength: 60, placeholder: '例: Jリーグのチーム、戦国武将、サッカー', 'aria-label': 'テーマ', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); run(theme.value.trim(), false); } } });
  const nuance = h('textarea', { class: 'short', maxlength: MAX_NUANCE, 'aria-label': '要望（ニュアンス）',
    placeholder: '例: 2000年代に日本代表で活躍した選手。子どもでも分かる有名どころ中心で、引退した人も入れてOK' });
  const count = h('select', { 'aria-label': '件数' },
    COUNTS.map((n) => h('option', { value: n, selected: n === DEFAULT_COUNT }, `${n}件`)));
  const startButton = button('候補を作る', () => run(theme.value.trim(), false), 'primary');
  const status = h('p', { role: 'status' });
  const choices = h('div', { class: 'stack' });
  let controller = null;

  function busy(on) {
    startButton.disabled = on;
    theme.disabled = on;
    nuance.disabled = on;
    count.disabled = on;
    choices.querySelectorAll('button').forEach((b) => { b.disabled = on; });
  }

  async function run(text, chosen) {
    const wish = nuance.value.trim();
    if (!text && !wish) { theme.focus(); return toast('テーマか要望を入力してください'); }
    const want = Number(count.value);
    const label = text ? `「${text}」` : '要望';
    if (!state.settings.claudeKey) return toast('設定画面でClaudeのAPIキーを登録してください');
    controller = new AbortController();
    stopAi = () => controller?.abort();
    const cancel = button('中止', () => controller?.abort(), 'small');
    busy(true);
    status.className = '';
    status.replaceChildren(`${label}の候補を${want}件作っています…`, ' ', cancel);
    const kind = TYPES[type()].label;
    try {
      const result = await generateItems({
        apiKey: state.settings.claudeKey, theme: text, nuance: wish, count: want, type: type(), chosen, signal: controller.signal,
        onProgress: (note) => { status.firstChild.textContent = `${label}: ${note}（1〜3分かかります）`; },
      });
      if (result.kind === 'broad') {
        status.textContent = `${label}は広いテーマです。どれで${kind}のジャンルを作りますか？（要望と件数はそのまま使います）`;
        choices.replaceChildren(
          h('div', { class: 'modes' }, result.suggestions.map((sug) => h('button', {
            type: 'button', class: 'mode', onclick: () => { theme.value = sug.name; run(sug.name, true); },
          }, h('strong', {}, sug.name), h('span', {}, sug.reason)))),
          h('div', {}, button(`提案を使わず${label}のまま作る`, () => run(text, true), 'small')));
      } else {
        choices.replaceChildren();
        const added = onItems(result);
        const few = result.entries.length < want ? `（指定の${want}件に届かず${result.entries.length}件でした）` : '';
        status.textContent = added
          ? `${added}件の候補を下の欄に入れました${few}。内容を確かめ、不要な行を消してから保存してください。難易度はAIが付けたものを使い、保存後に変えられます。`
          : 'AIが作った候補は、すべて入力済みのお題と同じでした。';
      }
    } catch (e) {
      status.className = e.aborted ? '' : 'error';
      status.textContent = e.aborted ? '中止しました。' : e.message;
    } finally {
      controller = null;
      stopAi = null;
      busy(false);
    }
  }

  panel.append(
    h('h2', {}, 'AIで候補を作る（任意）'),
    h('p', { class: 'dim' }, 'テーマと、どんな候補がほしいかの要望を入れると、AIがウェブで調べ、選んだ件数の候補を作って下の欄に入れます。テーマが広すぎる（例: サッカー）なら、具体的なジャンルを3つ提案します。下の欄に手で入力してもかまいません。'),
    state.settings.claudeKey
      ? h('div', { class: 'stack' },
        field('テーマ', theme),
        field('要望・ニュアンス（任意）', nuance, '範囲・時代・年齢層・難しさ・入れてほしくないものなど、自由に書いてください。AIはテーマより要望を優先します。'),
        h('div', { class: 'row ai-go' }, field('件数', count), startButton))
      : h('div', { class: 'row' }, h('p', { class: 'dim' }, '使うには、設定画面でClaude（Anthropic）のAPIキーを登録してください。'), button('設定を開く', () => go('settings'), 'small')),
    status, choices,
    h('p', { class: 'dim' }, 'AIの候補には誤りが含まれることがあります。遊ぶ前に確認してください。'));
  return panel;
}

/** ジャンル名だけを保存する。問題があれば、その説明を返す。 */
function saveName(g, value) {
  const text = value.trim();
  if (!text) return 'ジャンル名を入力してください';
  if (!canEdit()) return 'ログインしてから保存してください';
  if (!state.genres.has(g.id)) return 'このジャンルは削除されました';
  if (genreNameTaken(text, g.id)) return '同じ名前のジャンルがすでにあります';
  renameGenre(g, text);
  return '';
}

function openRenameDialog(g) {
  if (!canEdit()) return;
  const name = h('input', { value: g.name, maxlength: 60, required: true, autocomplete: 'off' });
  const message = h('p', { class: 'error', role: 'alert' });
  const dialog = h('dialog', { onclose: () => dialog.remove() });
  function save(e) {
    e.preventDefault();
    message.textContent = saveName(g, name.value);
    if (message.textContent) return;
    dialog.close();
    toast('ジャンル名を変更しました');
    go('genreImages', g.id);
  }
  dialog.append(h('form', { class: 'stack', style: 'gap:16px', onsubmit: save },
    h('h2', {}, 'ジャンル名を変更'),
    field('ジャンル名', name, 'お題・画像・難易度はそのままです。'),
    message,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, '保存'), button('キャンセル', () => dialog.close()))));
  document.body.append(dialog);
  dialog.showModal();
  name.select();
}

/** 管理者だけに表示する、作成者の設定。 */
function creatorPicker(g) {
  const creator = cloud.creators[g.id];
  const people = Object.entries(cloud.users).sort((a, b) => a[1].name.localeCompare(b[1].name, 'ja'));
  return h('section', { class: 'stack' }, field('作成者（管理者のみ変更できます）', h('select', {
    onchange: async (e) => {
      try {
        await cloud.update({ [`creators/${g.id}`]: e.target.value });
        toast('作成者を変更しました');
      } catch { toast('作成者を変更できませんでした'); }
    },
  }, !creator && h('option', { value: '', disabled: true, selected: true }, '記録なし'),
  people.map(([uid, u]) => h('option', { value: uid, selected: uid === creator }, u.name)))));
}

/**
 * 画像検索の前に、クレジットの注意・検索ワード・検索するお題を見せて確かめてもらう。
 * 検索するなら検索ワードの作り方（QUERY_MODES のキー）、skip を押したら 'skip'、やめたら null を返す。
 */
function confirmImageSearch(genre, names, { skip, cancel = 'キャンセル' } = {}) {
  return new Promise((resolve) => {
    let answer = null;
    let mode = Object.hasOwn(QUERY_MODES, state.settings.queryMode) ? state.settings.queryMode : 'item';
    const list = h('ol', { class: 'queries', 'aria-label': '検索ワードの一覧' });
    const show = () => list.replaceChildren(...names.map((n) => h('li', {}, buildQuery(genre, n, mode))));
    const dialog = h('dialog', { onclose: () => { dialog.remove(); resolve(answer); } });
    const close = (value) => { answer = value; dialog.close(); };
    function search(e) {
      e.preventDefault();
      updateSettings({ queryMode: mode }); // 次回も同じ作り方を選んでおく
      close(mode);
    }
    dialog.append(h('form', { class: 'stack', style: 'gap:16px', onsubmit: search },
      h('h2', {}, '画像検索の確認'),
      h('div', { class: 'notice' },
        h('p', {}, h('strong', {}, '画像検索はクレジットを消費します。検索は無駄なく行ってください。')),
        h('p', {}, '検索ワード、検索リストは問題ないですか？')),
      h('fieldset', { class: 'choices' }, h('legend', {}, '検索ワード'),
        Object.entries(QUERY_MODES).map(([id, label]) => h('label', { class: 'choice' },
          h('input', { type: 'radio', name: 'query-mode', value: id, checked: id === mode, onchange: () => { mode = id; show(); } }),
          `${label}（例: ${buildQuery(genre, names[0], id)}）`))),
      h('p', {}, `検索するお題: ${names.length}件（1件につき1回検索します）`),
      list,
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', type: 'submit', autofocus: true }, `${names.length}件を検索する`),
        skip && button(skip, () => close('skip')),
        button(cancel, () => close(null)))));
    show();
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** 確認してから画像を検索する。 */
async function searchAfterConfirm(genre, targets) {
  if (!targets.length || jobs.has(genre.id)) return;
  const queryMode = await confirmImageSearch(genre, targets.map((i) => i.name));
  if (queryMode && canEdit() && state.genres.has(genre.id)) fetchImages(genre, targets.filter((i) => genre.items.includes(i)), queryMode);
}

async function fetchImages(genre, targets, queryMode) {
  if (!targets.length || jobs.has(genre.id)) return;
  const job = { done: 0, total: targets.length };
  jobs.set(genre.id, job);
  const refresh = () => { if (current.view === 'genreImages' && current.arg === genre.id) genreImages(genre.id); };
  const errors = new Set();
  refresh();
  try {
    await mapLimit(targets, 2, async (item) => {
      const found = await findImage(genre, item.name, { ...state.settings, queryMode });
      found.errors.forEach((e) => errors.add(e));
      if (found.image) {
        editItem(genre, item, { image: found.image, review: !found.image.confident, candidates: found.candidates });
      }
      job.done++;
      refresh();
    });
  } finally {
    jobs.delete(genre.id);
    refresh();
  }
  if (errors.size) toast([...errors].join(' / '));
}

function genreImages(id) {
  const g = state.genres.get(id);
  if (!g) return go('genres');
  if (typeOf(g) !== 'image') return genreTexts(g);
  const job = jobs.get(id);
  const editable = canEdit();
  const edits = sharing && !isLocalOnly(g) ? watch(`edits/${id}`) : undefined;
  const review = g.items.filter((i) => i.image && i.review);
  const missing = g.items.filter((i) => !i.image);
  const isBad = (item) => !!item.image && isBroken(item.image.url);
  const summary = h('p', { role: 'status' });
  const brokenNote = h('div', { class: 'stack notice' });
  const brokenText = h('p');
  const filter = button('', () => { brokenOnly = brokenOnly === id ? null : id; showChecks(); }, 'small');
  brokenNote.append(brokenText, h('div', {}, filter));

  const cards = g.items.map((item) => {
    const thumb = h('button', { type: 'button', class: 'thumb', 'aria-label': `${item.name}を編集`, disabled: !editable, onclick: () => openPicker(g, item) });
    const tag = h('span', { class: 'tag' });
    const el = h('div', { class: 'card' }, thumb, h('strong', {}, item.name), tag,
      levelSelect(item, `${item.name}の難易度`, (level) => editItem(g, item, { level }), !editable),
      edits && editNote(edits[item.id], IMAGE_FIELDS),
      editable && item.image && item.review && button('この画像でOK', () => { item.review = false; touchGenre(g, item); genreImages(id); }, 'small primary'),
      editable && button('編集', () => openPicker(g, item), 'small', { 'aria-label': `${item.name}の名前・難易度・画像を編集` }));
    return { item, el, thumb, tag, shown: null };
  });
  const container = h('div', { class: 'cards' }, cards.map((c) => c.el));

  // 画像の確認が進むたびに呼ばれる。選択中の難易度などを邪魔しないよう、変わった所だけ書き換える
  function showChecks() {
    for (const c of cards) {
      const status = !c.item.image ? 'none' : isBad(c.item) ? 'broken' : c.item.review ? 'review' : 'ok';
      if (c.shown === status) continue;
      c.shown = status;
      c.el.className = `card ${status}`;
      c.thumb.replaceChildren({ none: '画像なし', broken: '表示できません' }[status] ?? picture(c.item.image.url, c.item.name));
      c.tag.textContent = { none: '出題されません', broken: 'この端末では出題されません', review: '要確認', ok: '' }[status];
      c.tag.hidden = status === 'ok';
    }
    const bad = g.items.filter(isBad).length;
    if (!bad && brokenOnly === id) brokenOnly = null;
    container.classList.toggle('only-broken', brokenOnly === id);
    summary.textContent = job
      ? `画像を取得しています… ${job.done} / ${job.total}`
      : [`出題できる ${playableItems(g).filter((i) => !isBad(i)).length}件`, bad && `表示できない ${bad}件`,
        `要確認 ${review.length}件`, `画像なし ${missing.length}件`].filter(Boolean).join(' / ');
    brokenNote.hidden = !bad;
    brokenText.textContent = `${bad}件の画像を、この端末で表示できません。ほかの端末でも表示できなければ、別の画像に差し替えてください。`;
    filter.textContent = brokenOnly === id ? 'すべてのお題を見る' : '表示できないお題だけを見る';
  }
  updateChecks = showChecks;
  showChecks();
  if (!job) checkImages(g.items.filter((i) => i.image).map((i) => i.image.url), () => updateChecks());
  render(
    h('div', { class: 'head' }, h('h1', {}, g.name),
      h('div', { class: 'row' },
        editable && button('ジャンル名を変更', () => openRenameDialog(g)),
        editable && button('ジャンルを編集', () => go('genreForm', id)),
        button('遊ぶ', () => { session.genreId = id; go('home'); }, 'primary', { disabled: !playableItems(g).length }))),
    h('div', { class: 'stack' },
      creditText(g) && h('p', { class: 'dim' }, creditText(g)),
      summary, brokenNote,
      !editable && gate('お題や画像の編集にはログインが必要です。'),
      h('p', { class: 'dim' }, '難易度を上げるほど、45秒の間に出題されにくくなります。'),
      review.length > 0 && h('p', { class: 'dim' }, '要確認の画像は、ジャンルとの関連を自動で確認できなかったものです。「この画像でOK」を押すまで出題されません。'),
      h('div', { class: 'row' },
        editable && review.length > 0 && button(`要確認をすべてOKにする（${review.length}件）`, () => {
          review.forEach((i) => { i.review = false; });
          touchGenre(g, ...review);
          genreImages(id);
        }, 'small'),
        editable && missing.length > 0 && button('画像なしを再検索', () => searchAfterConfirm(g, missing), 'small', { disabled: !!job }),
        editable && button('全件を検索し直す', () => {
          if (confirm('手動で選んだ画像も含めて、すべて検索し直します。よろしいですか？')) searchAfterConfirm(g, g.items);
        }, 'small', { disabled: !!job }))),
    container,
  );
}

/** 文字で出題するジャンルのお題一覧。 */
function genreTexts(g) {
  const type = typeOf(g);
  const editable = canEdit();
  const edits = sharing && !isLocalOnly(g) ? watch(`edits/${g.id}`) : undefined;
  render(
    h('div', { class: 'head' }, h('h1', {}, g.name),
      h('div', { class: 'row' },
        editable && button('ジャンル名を変更', () => openRenameDialog(g)),
        editable && button('ジャンルを編集', () => go('genreForm', g.id)),
        button('遊ぶ', () => { session.genreId = g.id; go('home'); }, 'primary', { disabled: !playableItems(g).length }))),
    h('div', { class: 'stack' },
      creditText(g) && h('p', { class: 'dim' }, creditText(g)),
      h('p', {}, `${TYPES[type].label} / 出題できる ${playableItems(g).length}件`),
      !editable && gate('お題の編集にはログインが必要です。'),
      h('p', { class: 'dim' }, '難易度を上げるほど、45秒の間に出題されにくくなります。')),
    h('div', { class: 'cards texts' }, g.items.map((item) => h('div', { class: 'card' },
      h('p', { class: `question ${type}` }, questionText(type, item) || '問題文がありません（出題されません）'),
      h('strong', {}, item.name),
      levelSelect(item, `${item.name}の難易度`, (level) => editItem(g, item, { level }), !editable),
      edits && editNote(edits[item.id], TEXT_FIELDS),
      editable && button('編集', () => openTextEditor(g, item), 'small', { 'aria-label': `${item.name}の問題・答え・難易度を編集` })))),
  );
}

function openTextEditor(genre, item) {
  if (!canEdit()) return;
  const type = typeOf(genre);
  const text = type === 'cloze' ? h('textarea', { class: 'short', maxlength: 500 }, item.text ?? '') : h('input', { value: item.text ?? '', maxlength: 500, required: true });
  const name = h('input', { value: item.name, maxlength: 200, required: true });
  const level = levelSelect(item, '難易度');
  const message = h('p', { class: 'error', role: 'alert' });
  const dialog = h('dialog', { onclose: () => dialog.remove() });
  function save(e) {
    e.preventDefault();
    const { entry, error } = makeEntry(type, { text: text.value.replace(/\s*\n\s*/g, ' '), name: name.value });
    const taken = entry && genre.items.some((i) => i !== item && itemKey(type, i) === itemKey(type, entry));
    message.textContent = error ?? (taken ? '同じ問題がすでにあります' : '');
    if (message.textContent) return;
    if (!canEdit()) return toast('ログインしてから保存してください');
    editItem(genre, item, { ...entry, level: level.value });
    dialog.close();
    if (current.view === 'genreImages') genreImages(genre.id);
  }
  dialog.append(h('form', { class: 'stack', style: 'gap:16px', onsubmit: save },
    h('h2', {}, 'お題を編集'),
    field(TYPES[type].noun, text, type === 'cloze' && TYPES.cloze.help),
    type === 'reading' && field('読み方（答え）', name),
    field('難易度', level),
    message,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, '保存'), button('キャンセル', () => dialog.close()))),
    removeSection(genre, item, dialog));
  document.body.append(dialog);
  dialog.showModal();
}

/** お題の編集画面の下に出す、お題をリストから消す欄。 */
function removeSection(genre, item, dialog) {
  function remove() {
    if (!canEdit()) return toast('ログインしてから削除してください');
    if (!genre.items.includes(item)) { dialog.close(); return toast('このお題はすでに削除されています'); }
    if (genre.items.length <= 1) return toast('お題が1件だけのときは削除できません');
    if (!confirm(`「${item.name}」をお題のリストから削除しますか？${sharing && !isLocalOnly(genre) ? '全員の画面から消えます。' : ''}`)) return;
    removeItem(genre, item);
    dialog.close();
    toast(`「${item.name}」を削除しました`);
    if (current.view === 'genreImages') genreImages(genre.id);
  }
  return h('div', { class: 'stack dangerzone' },
    h('h3', {}, 'このお題を削除'),
    h('p', { class: 'dim' }, '出題しないお題を、リストから消します。難易度や画像も消えます。'),
    button('お題をリストから削除', remove, 'small danger'));
}

const IMAGE_FIELDS = [['image', '画像'], ['name', '名前'], ['level', '難易度']];
const TEXT_FIELDS = [['text', '問題'], ['name', '答え'], ['level', '難易度']];

/** お題の項目ごとに、最後に変えた人と日時を出す。 */
function editNote(fields, labels) {
  const rows = labels.filter(([f]) => fields?.[f]);
  return h('ul', { class: 'edits' }, rows.length
    ? rows.map(([f, label]) => h('li', {}, `${label}: ${userName(fields[f].uid)}（${formatDay(fields[f].at)}）`))
    : h('li', {}, '編集した人の記録なし'));
}

const levelSelect = (item, label, onchange, disabled) => h('select', { class: 'level', 'aria-label': label, disabled, onchange: (e) => onchange?.(e.target.value) },
  Object.entries(LEVELS).map(([id, { label: text }]) => h('option', { value: id, selected: id === levelOf(item) }, text)));

function openPicker(genre, item) {
  if (!canEdit()) return;
  const name = h('input', { value: item.name, maxlength: 200, required: true, oninput: syncQuery });
  const level = levelSelect(item, '難易度');
  const typedName = () => parseItems(name.value)[0] ?? '';
  const queryMode = state.settings.queryMode;
  let autoQuery = buildQuery(genre, item.name, queryMode);
  const query = h('input', { value: autoQuery, 'aria-label': '検索語' });
  const provider = h('select', { 'aria-label': '検索先' },
    Object.entries(PROVIDERS).map(([id, label]) => h('option', { value: id, selected: id === state.settings.provider }, label)));
  const url = h('input', { type: 'url', placeholder: 'https://…', 'aria-label': '画像のURL' });
  const message = h('p', { class: 'dim', role: 'status' });
  const grid = h('div', { class: 'cards' });
  const dialog = h('dialog', { onclose: () => dialog.remove() });

  // 検索語を自分で書き換えていなければ、名前の変更に合わせる
  function syncQuery() {
    const next = buildQuery(genre, typedName(), queryMode);
    if (query.value === autoQuery) query.value = next;
    autoQuery = next;
  }

  /** 入力された名前と難易度。問題があれば null。 */
  function details() {
    const value = typedName();
    const taken = genre.items.some((i) => i !== item && parseItems(`${i.name}\n${value}`).length === 1);
    if (!value || taken) {
      toast(value ? '同じ名前のお題がすでにあります' : '名前を入力してください');
      message.textContent = value ? '同じ名前のお題がすでにあります。' : '名前を入力してください。';
      name.focus();
      return null;
    }
    return { name: value, level: level.value };
  }

  function finish(patch) {
    if (!canEdit()) return toast('ログインしてから保存してください');
    editItem(genre, item, patch);
    dialog.close();
    if (current.view === 'genreImages') genreImages(genre.id);
  }

  function saveDetails(e) {
    e.preventDefault();
    const patch = details();
    if (patch) finish(patch);
  }

  function apply(image) {
    const patch = details();
    if (patch) finish({ ...patch, image: image && { url: image.url, label: image.label, source: image.source }, review: false });
  }

  function showCandidates(list) {
    item.candidates = list;
    grid.replaceChildren(...list.map((c) => {
      const card = h('div', { class: 'card' },
        h('button', { type: 'button', class: 'thumb', 'aria-label': `${c.label}を使う`, onclick: () => apply(c) }, picture(c.url, c.label)),
        h('span', { class: 'tag' }, c.label.slice(0, 60)));
      card.querySelector('img').addEventListener('error', () => card.remove());
      return card;
    }));
  }

  async function search(e) {
    e.preventDefault();
    message.textContent = '検索しています…';
    const { candidates, errors } = await searchImages(genre, typedName() || item.name, {
      ...state.settings, provider: provider.value, customQuery: query.value.trim(),
    });
    showCandidates(candidates);
    message.textContent = [candidates.length ? '使う画像を選んでください。' : '画像が見つかりませんでした。', ...errors].join(' ');
  }

  async function useUrl(e) {
    e.preventDefault();
    const value = url.value.trim();
    if (!/^https?:\/\//.test(value) || !(await loadImage(value))) {
      message.textContent = 'このURLの画像は表示できませんでした。';
      return;
    }
    apply({ url: value, label: 'URL指定', source: 'url' });
  }

  async function useFile(e) {
    if (!e.target.files[0]) return;
    try {
      apply({ url: await fileToDataUrl(e.target.files[0]), label: 'アップロード', source: 'upload' });
    } catch (err) {
      message.textContent = err.message;
    }
  }

  dialog.append(h('div', { class: 'stack', style: 'gap:16px' },
    h('div', { class: 'head' }, h('h2', {}, `「${item.name}」を編集`), button('保存せず閉じる', () => dialog.close(), 'small')),
    h('form', { class: 'stack', onsubmit: saveDetails },
      field('名前（答え）', name),
      field('難易度', level, '難しいものほど、45秒の間に出題されにくくなります。'),
      h('div', {}, h('button', { class: 'btn primary', type: 'submit' }, '名前と難易度を保存'))),
    h('h3', {}, '画像を差し替える'),
    h('p', { class: 'dim' }, '検索はクレジットを消費します。検索ワードを確かめてから押してください。'),
    h('form', { class: 'row', onsubmit: search }, query, provider, h('button', { class: 'btn primary', type: 'submit' }, '検索')),
    item.image && isBroken(item.image.url) && h('p', { class: 'error' }, '今の画像は、この端末で表示できません。'),
    message, grid,
    h('form', { class: 'row', onsubmit: useUrl }, url, h('button', { class: 'btn', type: 'submit' }, 'URLの画像を使う')),
    field('手元の画像を使う', h('input', { type: 'file', accept: 'image/*', onchange: useFile })),
    item.image && h('div', {}, button('画像を外す（お題は残す）', () => apply(null), 'small danger')),
    removeSection(genre, item, dialog)));
  if (item.candidates?.length) {
    message.textContent = '前回の検索候補です。';
    showCandidates(item.candidates);
  }
  document.body.append(dialog);
  dialog.showModal();
}

// ---- 履歴 ----

const table = (heads, rows) => (rows.length
  ? h('div', { class: 'table' }, h('table', {},
    h('thead', {}, h('tr', {}, heads.map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c, i) => h('td', { class: i === 1 || i === 2 ? 'wrap' : '' }, c instanceof Node ? c : String(c))))))))
  : h('div', { class: 'empty' }, 'まだ記録がありません。'));

const newestFirst = (list) => [...list].sort((a, b) => b.at.localeCompare(a.at));

/** 全員に共有された記録と、この端末だけの記録を合わせる。名前は、改名後の今の名前で表示する。 */
function mergedRows(path, local, nameKey) {
  const shared = watch(path, 300) ?? {};
  const rows = Object.entries(shared).map(([id, r]) => ({ ...r, id, at: new Date(r.at).toISOString(), [nameKey]: userName(r.uid) }));
  return [...rows, ...local.filter((r) => !Object.hasOwn(shared, r.id)).map((r) => ({
    ...r, localOnly: true, [nameKey]: cloud?.users[r.uid]?.name ?? r[nameKey],
  }))];
}

function history(filter = { player: '', genre: '' }) {
  current.arg = filter;
  const allPlays = mergedRows('plays', state.plays, 'player');
  const local = (r) => (sharing && r.localOnly ? '（この端末だけ）' : '');
  const unique = (key) => [...new Set(allPlays.map((p) => p[key]))].sort((a, b) => a.localeCompare(b, 'ja'));
  const select = (key, all, options) => h('select', { 'aria-label': all, onchange: (e) => history({ ...filter, [key]: e.target.value }) },
    h('option', { value: '' }, all), options.map((o) => h('option', { value: o, selected: o === filter[key] }, o)));
  const plays = newestFirst(allPlays).filter((p) =>
    (!filter.player || p.player === filter.player) && (!filter.genre || p.genreName === filter.genre));
  render(
    h('h1', {}, '履歴'),
    h('section', { class: 'stack' }, h('h2', {}, 'プレイ履歴'),
      sharing && h('p', { class: 'dim' }, 'ログインして自分の名前で遊んだ記録は、全員に表示されます。共有分は新しいものから300件までです。'),
      allPlays.length > 0 && h('div', { class: 'row' },
        select('player', 'すべてのプレイヤー', unique('player')), select('genre', 'すべてのジャンル', unique('genreName'))),
      table(['日時', 'プレイヤー', 'ジャンル', 'モード', '進み方', '正解', '出題', '結果', '残り時間'], plays.map((p) => [
        formatDate(p.at), `${p.player}${local(p)}`, p.genreName, p.ranked ? 'ランキング' : '練習', MODES[p.mode]?.label ?? '', p.correct, `${p.asked} / ${p.total}`, p.cleared ? 'クリア' : '時間切れ', `${p.remaining.toFixed(1)}秒`]))),
    h('section', { class: 'stack' }, h('h2', {}, 'ジャンルの追加・更新履歴'),
      table(['日時', 'ユーザー', 'ジャンル', '操作', 'お題数'], newestFirst(mergedRows('log', state.genreLog, 'user')).map((r) => [
        formatDate(r.at), `${r.user}${local(r)}`, r.genreName, r.action, r.itemCount]))),
  );
}

// ---- 設定 ----

const keyHiders = new Set();
// 別のタブやアプリに切り替えたときも、表示中のAPIキーを伏せ字に戻す
document.addEventListener('visibilitychange', () => { if (document.hidden) keyHiders.forEach((hide) => hide()); });

/** APIキーの入力欄。確かめてから保存する。 */
function keyForm({ service, setting, placeholder, prefix, clean, check, help }) {
  // type=password だとブラウザが別サイトのパスワードを自動入力することがあるため、CSSで伏せ字にする
  const key = h('input', {
    class: 'secret', 'aria-label': `${service} APIキー`, value: state.settings[setting], placeholder, name: `${setting}-input`,
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'data-1p-ignore': true, 'data-lpignore': 'true',
  });
  // 目のボタン。画面を開くたびに作り直すため、ほかの画面から戻ると必ず伏せ字になる
  const eye = h('button', { type: 'button', class: 'eye', onclick: () => showKey(key.classList.contains('secret')) });
  function showKey(visible) {
    key.classList.toggle('secret', !visible);
    const label = visible ? 'APIキーを隠す' : 'APIキーを表示する';
    eye.setAttribute('aria-label', label);
    eye.title = label;
    eye.replaceChildren(eyeIcon(visible));
  }
  showKey(false);
  keyHiders.add(() => showKey(false));
  const keyStatus = h('p', { class: 'dim', role: 'status' });
  const keyButton = h('button', { class: 'btn', type: 'submit' }, '確認して保存');
  const tail = () => `末尾 ${state.settings[setting].slice(-4)}`;
  keyStatus.textContent = state.settings[setting] ? `保存済み（${tail()}）` : '未設定';

  async function saveKey(e) {
    e.preventDefault();
    if (!key.value.trim()) {
      updateSettings({ [setting]: '' });
      keyStatus.textContent = 'キーを削除しました。';
      return;
    }
    const value = clean(key.value);
    if (!value) {
      keyStatus.textContent = `${service}のキーは「${prefix}」で始まります。入力内容を確認してください。`;
      return;
    }
    keyButton.disabled = true;
    keyStatus.textContent = `${service}に確認しています…`;
    let note = `${service}で使えることを確認し、保存しました`;
    try {
      await check(value);
    } catch (err) {
      if (err.rejected) {
        keyStatus.textContent = `${service}がこのキーを受け付けなかったため、保存していません。管理画面で「${prefix}」から末尾までコピーし直してください。`;
        return;
      }
      note = `保存しましたが、使えるかは確認できていません（${err.message}）`;
    } finally {
      keyButton.disabled = false;
    }
    key.value = value;
    updateSettings({ [setting]: value });
    keyStatus.textContent = `${note}（${tail()}）`;
  }

  return h('form', { class: 'stack', onsubmit: saveKey },
    field(`${service} APIキー`, h('div', { class: 'with-eye' }, key, eye), help),
    keyStatus, h('div', {}, keyButton));
}

function settings() {
  keyHiders.clear();
  const provider = h('select', { onchange: () => { updateSettings({ provider: provider.value }); toast('保存しました'); } },
    Object.entries(PROVIDERS).map(([id, label]) => h('option', { value: id, selected: id === state.settings.provider }, label)));

  async function load(e) {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const n = importData(JSON.parse(await file.text()));
      settings();
      toast(`ジャンル${n.genres}件、プレイ履歴${n.plays}件を取り込みました`);
    } catch (err) {
      toast(err instanceof SyntaxError ? 'JSONとして読み込めないファイルです' : err.message);
    }
  }

  render(
    h('h1', {}, '設定'),
    sharing && h('section', { class: 'stack' }, h('h2', {}, 'アカウント'), accountPanel()),
    h('section', { class: 'stack' }, h('h2', {}, '画像検索'),
      field('検索先', provider, '自動では、APIキーがあればTavilyを使い、見つからないときにWikipediaなどで補います。'),
      keyForm({
        service: 'Tavily', setting: 'tavilyKey', placeholder: 'tvly-…', prefix: 'tvly-', clean: cleanTavilyKey, check: checkTavilyKey,
        help: 'このブラウザに暗号化せず保存し、Tavilyにだけ送信します。書き出しファイルには含めません。共用の端末では使用後に空にして保存してください。',
      })),
    h('section', { class: 'stack' }, h('h2', {}, 'AIでお題を作る'),
      h('p', { class: 'dim' }, 'ジャンルを作る画面で、テーマの単語からお題の候補を自動で作ります。Claude（Anthropic）のAPIキーが必要で、1回ごとに料金がかかります（目安は数円ほど）。キーは Claude Console（platform.claude.com）の「API Keys」で作れます。'),
      keyForm({
        service: 'Claude', setting: 'claudeKey', placeholder: 'sk-ant-…', prefix: 'sk-ant-', clean: cleanClaudeKey, check: checkClaudeKey,
        help: 'このブラウザに暗号化せず保存し、Claudeにだけ送信します。書き出しファイルには含めません。共用の端末では使用後に空にして保存してください。',
      })),
    h('section', { class: 'stack' }, h('h2', {}, '練習の挑戦者'),
      state.players.length ? h('div', { class: 'row' }, state.players.map((p) =>
        button(`${p}　×`, () => { removePlayer(p); settings(); }, 'small', { 'aria-label': `${p}を選択肢から外す` })))
        : h('p', { class: 'dim' }, 'まだ登録がありません。'),
      h('p', { class: 'dim' }, '選択肢から外しても履歴は残ります。')),
    h('section', { class: 'stack' }, h('h2', {}, 'データ'),
      shareLine(),
      h('p', { class: 'dim' }, sharing
        ? 'ジャンル・ランキング・ログイン中の記録は全員で共有されます。ほかの名前で遊んだ練習の記録とAPIキーは、この端末だけに保存されます。'
        : 'データはこのブラウザの中だけに保存されます。別の端末へ移すときは書き出して読み込んでください。'),
      h('div', { class: 'row' },
        button('すべて書き出す', () => download('floor-quiz-backup.json', exportAll())),
        button('リポジトリ用 genres.json を書き出す', () => download('genres.json', exportGenres()))),
      field('ファイルから取り込む', h('input', { type: 'file', accept: '.json,application/json', onchange: load }), '今あるデータは消さずに追加します。')),
  );
}

// ---- 使い方 ----

function help() {
  const steps = (...texts) => h('ol', {}, texts.map((t) => h('li', {}, t)));
  const notes = (...texts) => h('ul', {}, texts.filter(Boolean).map((t) => h('li', {}, t)));
  const terms = (kind, ...rows) => h('dl', { class: kind }, rows.map(([cls, term, text]) => [h('dt', { class: cls }, term), h('dd', {}, text)]));
  render(
    h('h1', {}, '使い方'),
    h('section', { class: 'stack guide' }, h('h2', {}, 'ゲームで遊ぶとき'),
      h('p', {}, '画像や文字の問題に答える45秒のクイズです。挑戦する人が声に出して答え、進行役がボタンを押します。'),
      steps(
        sharing ? '「プレイ」で、モード、挑戦する人、ジャンル、進み方を選びます。' : '「プレイ」で、挑戦する人、ジャンル、進み方を選びます。',
        '「スタート」を押すと、3秒のカウントダウンのあとに始まります。',
        '進行役は、答えに合わせて次のボタンを押します。'),
      terms('buttons',
        ['ok', '◯ 正解', '次の画像へ進みます。答えの出方は「進み方」によって違います。（キーボードはO）'],
        ['ng', '× 不正解', '同じ画像のまま、もう一度答えられます。（キーボードはX）'],
        ['ps', 'パス', '画像の下に答えを3秒間出してから、次の画像へ進みます。（キーボードはP）']),
      sharing && h('h3', {}, 'モード'),
      sharing && terms('states', ...Object.values(KINDS).map((k) => ['', k.label, k.text])),
      h('h3', {}, '進み方'),
      terms('states', ...Object.values(MODES).map((m) => ['', m.label, m.text])),
      h('h3', {}, 'ルール'),
      notes(
        '45秒のタイマーは、不正解のときも、パスの答えが出ている間も止まりません。残り10秒で時間の表示が赤くなります。',
        '時間内にすべてのお題を出し切るとクリアです。パスしたお題も出し切った数に入ります。',
        '不正解は問題ごとに数えます。パスも不正解に数えます。同じ問題で×を何度押しても、×のあとにパスしても1問です。×のあと正解すると、正解にも数えます。',
        '「中断」を押したゲームは、履歴にもランキングにも残りません。'),
      h('div', {}, button('プレイ画面へ', () => go('home'), 'primary'))),
    sharing && h('section', { class: 'stack guide' }, h('h2', {}, 'ログインと名前'),
      notes(
        'ログインなしでも、閲覧と練習ができます。ランキングへの挑戦と、ジャンルの作成・編集にはGoogleアカウントでのログインが必要です。',
        '名前は1つのアカウントに1つで、ほかの人と同じ名前は使えません。「設定」で変更すると、過去の記録の表示も変わります。',
        'LINEなどのアプリの中で開いた画面ではログインできません。SafariやChromeで開いてください。')),
    h('section', { class: 'stack guide' }, h('h2', {}, 'ジャンルを作るとき'),
      steps(
        '「ジャンル」の「ジャンルを作る」を押します。',
        'クイズの種類を選び、ジャンル名と問題を1行に1つずつ入力します。「AIで候補を作る」にテーマを入れると、候補を自動で入れられます（設定でClaudeのAPIキーが必要）。',
        '保存すると「お題」の画面が開きます。「編集」で、問題や答え、難易度を変えられます。ジャンル名だけを変えるときは「ジャンル名を変更」を押します。'),
      h('h3', {}, 'クイズの種類と書き方'),
      terms('states',
        ['', '画像', 'お題の名前だけを書きます（例: 富士山）。保存すると画像を自動で探すので、合っているか確かめてください。お題が多いと数分かかることがあります。'],
        ['', '穴埋め', '答えを【】で囲みます（例: 日本で一番高い山は【富士山】です）。2つ以上囲むと、全部言えたら正解です。'],
        ['', '読み方', '問題と読み方を空白で区切ります（例: 海豚　いるか）。Excelの2列をそのまま貼り付けられます。']),
      h('h3', {}, '画像のお題に出る表示'),
      terms('states',
        ['', '要確認', 'ジャンルに合う画像か、自動では確かめられなかったものです。合っていれば「この画像でOK」を押すと出題されます。'],
        ['', '画像なし', '画像が見つからなかったものです。出題されません。「画像なしを再検索」か「編集」で画像を選びます。'],
        ['', '表示できません', '今使っている端末では表示できない画像です。その端末では出題されません。']),
      h('h3', {}, '知っておくこと'),
      notes(
        '難易度を「むずかしい」にするほど、45秒の間に出題されにくくなります。',
        '「設定」でTavilyのAPIキーを登録すると、キャラクターや商品の画像も見つかりやすくなります。なくてもWikipediaなどから探せます。',
        sharing && '作ったジャンルや変更した内容は、このアプリを開いた全員に反映されます。',
        sharing && 'ジャンルを削除できるのは、作成者と管理者だけです。削除すると全員の画面から消えます。「設定」の「すべて書き出す」で、控えを保存できます。'),
      h('div', {}, button('ジャンルを作る', () => go('genreForm'), 'primary'))),
  );
}

// ---- 起動 ----

const mute = document.getElementById('mute');
function syncMute() {
  const { muted } = state.settings;
  mute.textContent = muted ? '音 オフ' : '音 オン';
  mute.setAttribute('aria-label', muted ? '効果音をオンにする' : '効果音を消す');
  setMuted(muted);
}
mute.addEventListener('click', () => {
  updateSettings({ muted: !state.settings.muted });
  syncMute();
  unlockAudio();
  play('count');
  mute.blur();
});
document.getElementById('brand').addEventListener('click', () => go('home'));

if (sharing) store.onPending(() => {}); // 共有の開始前に生じた変更も未送信として記録する
await openStore((e) => {
  console.error(e);
  toast(e?.name === 'QuotaExceededError' ? '保存容量が足りません。画像を減らしてください' : 'データを保存できません。閉じると今回の変更は失われます');
});
syncMute();
syncAccount();
go('home');

if (sharing) {
  connectCloud(FIREBASE, { onAccount, onPeople: refreshSoon }).then((connection) => {
    cloud = connection;
    sharer = startSharing({ remote: cloud, store, onChange: refreshSoon, onStatus: onShareStatus });
    records = startRecords({ store, remote: cloud, onError: toast });
    onAccount(cloud.account, { status: 'loading' });
  }).catch((e) => { // 読み込みを妨げる環境でも、端末内のジャンルで練習できる
    console.error(e);
    cloudFailed = true;
    onShareStatus({ state: 'error', message: '共有の機能を読み込めませんでした。端末内のジャンルで練習できます' });
    syncAccount();
    refreshSoon();
  });
}
