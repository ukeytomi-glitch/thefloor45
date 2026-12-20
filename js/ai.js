// テーマの単語から、お題の候補をClaude（AI）に作ってもらう。
// Claudeはウェブ検索で今の情報を確かめ、次のどちらかで答える。
//   広すぎるテーマ（例: サッカー）→ 具体的で一般的なジャンルを3つ提案する
//   ちょうどよいテーマ → 知名度と難易度を考えた候補を50〜100件返す
// SDKは Firebase と同じく、使うときにだけ読み込む（ビルド不要のまま）。
import { TYPES, itemKey, makeEntry } from './quiz.js';

const SDK = 'https://esm.sh/@anthropic-ai/sdk@1.23.0';
const MODEL = 'claude-opus-5-5';
export const MIN_ITEMS = 50;
export const MAX_ITEMS = 100;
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

const SYSTEM = `あなたは、テレビの早押しクイズ番組のような「45秒で次々に答える」ゲームの問題作家です。
回答者は口頭で答え、進行役が正誤を判定します。日本の一般の人が遊びます。

手順:
1. まず、テーマが1つのジャンルとして遊ぶには広すぎるかを判断する。
   広すぎる例: 「サッカー」「歴史」「動物」「アニメ」（選手・チーム・大会・用語などが混ざり、お題の種類が定まらない）。
   ちょうどよい例: 「Jリーグのチーム」「森保ジャパンの選手」「戦国武将」「ちいかわのキャラクター」。
2. 広すぎる場合は、suggest_genres ツールで、具体的で、かつなるべく多くの人が知っていて、候補を${MIN_ITEMS}件以上作れるジャンルを3つ提案する。
3. ちょうどよい場合は、web_search で最新の情報（現在の所属・メンバー・名称など）を確かめてから、submit_items ツールで候補を${MIN_ITEMS}〜${MAX_ITEMS}件提出する。
   - 知名度・一般の理解度が高いものを優先して選ぶ。マニアしか知らないものは入れない。
   - level は、一般の人にとっての難しさで付ける。easy（ほとんどの人が答えられる）・normal（ある程度知っていれば答えられる）・hard（よく知っている人なら答えられる）が、おおよそ4:4:2になるようにする。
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

const submitTool = {
  name: 'submit_items',
  description: `クイズのお題を${MIN_ITEMS}〜${MAX_ITEMS}件提出する。`,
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
        description: `${MIN_ITEMS}〜${MAX_ITEMS}件。知名度の高いものから順に並べる。`,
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
};

/** 依頼文。chosen=true は、提案から選んだジャンルなので、もう広すぎるかを判断しない。 */
export function buildRequest(theme, type, chosen) {
  return [
    `テーマ: ${theme}`,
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

/** 候補の形を確かめ、アプリのお題に直す。書式の合わないものと重複は除く。 */
export function readItems(input, type) {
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
 * 候補を作る。戻り値は { kind: 'broad', suggestions } か { kind: 'items', name, hint, entries }。
 * onProgress(文) で途中の様子を知らせる。signal で中止できる。
 */
export async function generateItems({ apiKey, theme, type, chosen = false, onProgress = () => {}, signal }) {
  const { Anthropic, api } = await client(apiKey);
  const messages = [{ role: 'user', content: buildRequest(theme, type, chosen) }];
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }, ...(chosen ? [] : [suggestTool]), submitTool];
  try {
    for (let turn = 0; turn < 6; turn++) {
      onProgress('AIが考えています…');
      const stream = api.beta.messages.stream({
        model: MODEL,
        max_tokens: 64000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default', // 安全確認で断られたときは、別のモデルで続ける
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
      const call = message.content.find((b) => b.type === 'tool_use' && (b.name === suggestTool.name || b.name === submitTool.name));
      if (call?.name === suggestTool.name) {
        const suggestions = readSuggestions(call.input);
        if (suggestions) return { kind: 'broad', suggestions };
      } else if (call) {
        const result = readItems(call.input, type);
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
