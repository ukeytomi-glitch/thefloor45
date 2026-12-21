// テーマの単語から、お題の候補をClaude（AI）に作ってもらう。
// Claudeはウェブ検索で今の情報を確かめ、次のどちらかで答える。
//   広すぎるテーマ（例: サッカー）→ 具体的で一般的なジャンルを3つ提案する
//   ちょうどよいテーマ → 知名度と難易度を考えた候補を、指定の件数（10件刻み）だけ返す
// 単語のテーマに加えて、自由に書いた要望（ニュアンス）も伝えられる。
// SDKは Firebase と同じく、使うときにだけ読み込む（ビルド不要のまま）。
import { TYPES, itemKey, makeEntry } from './quiz.js';

const SDK = 'https://esm.sh/@anthropic-ai/sdk@1.23.0';
const MODEL = 'claude-haiku-5-5'; // お題の候補作りには十分で、費用が安い（1回 数円ほど）
export const COUNTS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]; // 選べる件数
export const DEFAULT_COUNT = 50;
export const MAX_NUANCE = 400; // 要望の最大文字数
const LEVEL_IDS = ['easy', 'normal', 'hard'];

/** 貼り付け時に混ざる空白・引用符・不可視文字を除き、キー本体だけを返す。 */
export function cleanClaudeKey(text) {
  return text.normalize('NFKC').replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '').match(/sk-ant-[\w-]+/)?.[0] ?? '';
}

const HOW_TO_WRITE = {
  image: 'question は空文字にし、answer に画像で見分けられるお題の名前（人物・キャラクター・建物・ロゴなど、その名前で画像検索して1つに決まる正式名称）を書く。',
  cloze: 'question に、答えにあたる語を【】で囲んだ短い一文（60字以内）を書く。【】の外だけで答えが1つに絞れるようにする。answer には【】の中の語を書く（2つ以上囲んだら「A / B」）。',
  reading: 'question に読み方を問う漢字の語（地名・人名・難読語など）を書き、answer にその読み方をひらがなで書く。',
};

/** 件数を選べる値にそろえる。 */
export function normalizeCount(n) {
  const v = Number(n);
  return COUNTS.includes(v) ? v : DEFAULT_COUNT;
}

const SYSTEM = `あなたは、テレビの早押しクイズ番組のような「45秒で次々に答える」ゲームの問題作家です。
回答者は口頭で答え、進行役が正誤を判定します。日本の一般の人が遊びます。

手順:
依頼には「テーマ」と、作り手が自由に書いた「要望」の両方、またはどちらか一方があります。
要望（対象の範囲・時代・年齢層・切り口・難しさ・避けたいものなど）は、テーマより具体的な指示として最優先で守る。

1. まず、テーマと要望を合わせても、1つのジャンルとして遊ぶには広すぎるかを判断する。
   広すぎる例: 「サッカー」「歴史」「動物」「アニメ」（選手・チーム・大会・用語などが混ざり、お題の種類が定まらない）。
   ちょうどよい例: 「Jリーグのチーム」「森保ジャパンの選手」「戦国武将」「ちいかわのキャラクター」。
   「サッカー」でも、要望に「2000年代に日本代表で活躍した選手」とあれば、ちょうどよい。
2. 広すぎる場合は、suggest_genres ツールで、要望に沿い、具体的で、かつなるべく多くの人が知っていて、指定の件数以上の候補を作れるジャンルを3つ提案する。
3. ちょうどよい場合は、web_search で最新の情報（現在の所属・メンバー・名称など）を確かめてから、submit_items ツールで、依頼で指定された件数ちょうどの候補を提出する。
   - 要望に反するものは入れない。
   - 要望に特別な指定がなければ、知名度・一般の理解度が高いものを優先して選ぶ。マニアしか知らないものは入れない。
   - level は、一般の人にとっての難しさで付ける。easy（ほとんどの人が答えられる）・normal（ある程度知っていれば答えられる）・hard（よく知っている人なら答えられる）。要望に難しさの指定がなければ、おおよそ4:4:2になるようにする。
   - 重複や、同じものの別表記を入れない。事実に自信がないものは入れない。
必ずどちらか1つのツールを1回だけ呼んで終える。ツールの外に説明文は書かない。`;

const suggestTool = {
  name: 'suggest_genres',
  description: 'テーマが広すぎるときに、具体的で一般的なジャンルを3つ提案する。',
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['suggestions'],
    properties: {
      suggestions: {
        type: 'array',
        description: 'ちょうど3件。',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'reason'],
          properties: {
            name: { type: 'string', description: 'ジャンル名（20字以内）。例: Jリーグのチーム' },
            reason: { type: 'string', description: '一般の人に向いている理由と、作れるお題の例（40字以内）' },
          },
        },
      },
    },
  },
};

const SUBMIT = 'submit_items';
const submitTool = (count) => ({
  name: SUBMIT,
  description: `クイズのお題をちょうど${count}件提出する。`,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['genre_name', 'search_hint', 'items'],
    properties: {
      genre_name: { type: 'string', description: 'ジャンル名（20字以内）' },
      search_hint: { type: 'string', description: '画像検索で、同名の別物を避けるための補足ワード（例: サッカー クラブ）。画像以外は空文字' },
      items: {
        type: 'array',
        description: `ちょうど${count}件。知名度の高いものから順に並べる。`,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['question', 'answer', 'level'],
          properties: {
            question: { type: 'string' },
            answer: { type: 'string' },
            level: { type: 'string', enum: LEVEL_IDS },
          },
        },
      },
    },
  },
});

/**
 * 依頼文。chosen=true は、提案から選んだジャンルなので、もう広すぎるかを判断しない。
 * nuance は作り手が自由に書いた要望、count はほしい件数。
 */
export function buildRequest({ theme = '', nuance = '', type, count = DEFAULT_COUNT, chosen = false }) {
  const n = normalizeCount(count);
  const wish = nuance.trim().slice(0, MAX_NUANCE);
  return [
    theme.trim() ? `テーマ: ${theme.trim()}` : 'テーマ: （指定なし。要望から決めてください）',
    wish ? `要望（最優先で守ってください）:\n<要望>\n${wish}\n</要望>` : '',
    `ほしい件数: ちょうど${n}件`,
    `クイズの種類: ${TYPES[type].label}（${TYPES[type].text}）`,
    `書き方: ${HOW_TO_WRITE[type]}`,
    chosen ? 'このテーマは提案から選ばれたものです。広すぎるかは判断せず、submit_items で候補を提出してください。' : '',
  ].filter(Boolean).join('\n');
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 提案の形を確かめる。使えるものがなければ null。 */
export function readSuggestions(input) {
  const list = (Array.isArray(input?.suggestions) ? input.suggestions : [])
    .map((s) => ({ name: str(s?.name, 60), reason: str(s?.reason, 120) }))
    .filter((s) => s.name);
  return list.length ? list.slice(0, 3) : null;
}

/** 候補の形を確かめ、アプリのお題に直す。書式の合わないものと重複は除き、limit 件までにする。 */
export function readItems(input, type, limit = Infinity) {
  const seen = new Set();
  const entries = [];
  for (const raw of Array.isArray(input?.items) ? input.items : []) {
    const text = type === 'image' ? '' : str(raw?.question, 500).replace(/\s*\n\s*/g, ' ');
    const { entry } = makeEntry(type, { text, name: str(raw?.answer, 200) });
    if (!entry) continue;
    const key = itemKey(type, entry);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ ...entry, level: LEVEL_IDS.includes(raw?.level) ? raw.level : 'normal' });
    if (entries.length >= limit) break;
  }
  return { name: str(input?.genre_name, 60), hint: type === 'image' ? str(input?.search_hint, 100) : '', entries };
}

/** SDKのエラーを、画面に出す日本語にする。 */
function explain(Anthropic, e) {
  if (e instanceof Anthropic.APIUserAbortError) return Object.assign(new Error('中止しました'), { aborted: true });
  if (e instanceof Anthropic.AuthenticationError) return Object.assign(new Error('ClaudeがAPIキーを受け付けませんでした。設定画面で入れ直してください'), { rejected: true });
  if (e instanceof Anthropic.PermissionDeniedError) return new Error('このAPIキーでは使えません（権限がありません）');
  if (e instanceof Anthropic.RateLimitError) return new Error('Claudeの利用が集中しています。少し待ってからお試しください');
  if (e instanceof Anthropic.BadRequestError && /credit/i.test(e.message)) return new Error('Claudeのクレジットが足りません。Claude Consoleの「Billing」で確認してください');
  if (e instanceof Anthropic.APIConnectionError) return new Error('Claudeに接続できませんでした');
  if (e instanceof Anthropic.APIError) return new Error(`Claudeでエラーが発生しました（${e.status ?? '通信'}）`);
  return e instanceof Error ? e : new Error(String(e));
}

async function client(apiKey) {
  const key = cleanClaudeKey(apiKey);
  if (!key) throw Object.assign(new Error('ClaudeのAPIキーが未設定です。設定画面で登録してください'), { missing: true });
  let mod;
  try {
    mod = await import(SDK);
  } catch {
    throw new Error('AIの機能を読み込めませんでした。接続を確認してください');
  }
  const Anthropic = mod.default ?? mod.Anthropic;
  // キーはこのブラウザに保存され、Claudeにだけ直接送る（このアプリにサーバーはない）
  return { Anthropic, api: new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 2 }) };
}

/** 生成せずにキーが使えるか確かめる（モデル一覧の取得は無料）。 */
export async function checkClaudeKey(apiKey) {
  const { Anthropic, api } = await client(apiKey);
  try {
    await api.models.retrieve(MODEL);
  } catch (e) {
    throw explain(Anthropic, e);
  }
}

/**
 * 候補を作る。theme（単語）か nuance（自由な要望）の少なくとも一方が要る。count は 10〜100 の10件刻み。戻り値は { kind: 'broad', suggestions } か { kind: 'items', name, hint, entries }。
 * onProgress(文) で途中の様子を知らせる。signal で中止できる。
 */
export async function generateItems({ apiKey, theme = '', nuance = '', count = DEFAULT_COUNT, type, chosen = false, onProgress = () => {}, signal }) {
  const { Anthropic, api } = await client(apiKey);
  const n = normalizeCount(count);
  const messages = [{ role: 'user', content: buildRequest({ theme, nuance, type, count: n, chosen }) }];
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }, ...(chosen ? [] : [suggestTool]), submitTool(n)];
  try {
    for (let turn = 0; turn < 6; turn++) {
      onProgress('AIが考えています…');
      const stream = api.messages.stream({
        model: MODEL,
        max_tokens: 64000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        system: SYSTEM,
        tools,
        messages,
      }, { signal });
      stream.on('streamEvent', (event) => {
        if (event.type !== 'content_block_start') return;
        if (event.content_block.type === 'server_tool_use') onProgress('ウェブで調べています…');
        if (event.content_block.type === 'tool_use') onProgress('候補をまとめています…');
      });
      stream.on('inputJson', (_, snapshot) => {
        const n = snapshot?.items?.length;
        if (n) onProgress(`候補をまとめています… ${n}件`);
      });
      const message = await stream.finalMessage();
      if (message.stop_reason === 'refusal') throw new Error('AIがこのテーマの候補作りを断りました。別の言葉でお試しください');
      if (message.stop_reason === 'max_tokens') throw new Error('候補が長くなりすぎました。もう一度お試しください');
      const call = message.content.find((b) => b.type === 'tool_use' && (b.name === suggestTool.name || b.name === SUBMIT));
      if (call?.name === suggestTool.name) {
        const suggestions = readSuggestions(call.input);
        if (suggestions) return { kind: 'broad', suggestions };
      } else if (call) {
        const result = readItems(call.input, type, n);
        if (result.entries.length) return { kind: 'items', ...result };
      }
      // 検索の途中で一区切りした（pause_turn）か、ツールを使わずに終えた。続きを頼む
      messages.push({ role: 'assistant', content: message.content });
      if (call) {
        messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, is_error: true, content: '形式が正しくありません。もう一度ツールを呼んでください。' }] });
      } else if (message.stop_reason !== 'pause_turn') {
        messages.push({ role: 'user', content: 'suggest_genres か submit_items のどちらかのツールで結果を出してください。' });
      }
    }
    throw new Error('候補を作れませんでした。もう一度お試しください');
  } catch (e) {
    throw explain(Anthropic, e);
  }
}
