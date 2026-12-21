// 画像の検索と読み込み確認。候補は { url, label, source, confident } で統一する。
// confident=false は「ジャンルとの関連を確認できていない」候補で、ユーザーが承認するまで出題しない。

export const PROVIDERS = {
  auto: '自動（Tavily → Wikipedia → Commons）',
  tavily: 'Tavily Search API',
  wikipedia: 'Wikipedia（日本語版）',
  commons: 'Wikimedia Commons',
};

/** 表記ゆれ（全半角・ひらがな/カタカナ・空白・末尾の括弧書き）を吸収して比較する。 */
export function normalizeName(text) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/\s*\([^()]*\)\s*$/, '')
    .replace(/[\s・_-]/g, '')
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** 検索語の作り方。item はお題の単語だけ、genre はジャンル名と補足ワードを添える。 */
export const QUERY_MODES = {
  item: 'お題の単語だけ',
  genre: 'ジャンル名＋補足ワード＋お題',
};

/** 検索語を作る。mode が item ならお題だけ、genre ならジャンル名と補足ワードを添える。 */
export function buildQuery(genre, itemName, mode = 'genre') {
  return mode === 'item' ? itemName : [genre.name, genre.hint, itemName].filter(Boolean).join(' ');
}

/** Wikipediaの記事に含まれるべき語。補足ワードがあればそれを優先する。 */
export function contextTerms(genre) {
  return (genre.hint || genre.name).split(/[\s\u3000]+/).filter(Boolean);
}

/**
 * 記事の主題がジャンルに沿うか。本文のどこかに語があるだけでは不十分
 * （サメの「ハチワレ」の記事にも「ちいかわ」への案内がある）なので、
 * 記事名・短い説明・冒頭文・カテゴリだけを見る。
 */
export function matchesContext(page, genre) {
  const text = [page.title, page.description, page.extract, ...(page.categories ?? []).map((c) => c.title)]
    .filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
  const has = (term) => text.includes(term.normalize('NFKC').toLowerCase());
  return has(genre.name) || contextTerms(genre).every(has);
}

/** 同名の別物を避ける判定: 記事名がお題と一致し、かつ主題がジャンルに沿う記事だけを信頼する。 */
export function rankPages(pages, itemName, genre) {
  const wanted = normalizeName(itemName);
  return pages
    .filter((p) => p.thumbnail?.source)
    .map((p) => ({
      url: p.thumbnail.source,
      label: p.description ? `${p.title} — ${p.description}` : p.title,
      source: 'wikipedia',
      confident: normalizeName(p.title) === wanted && matchesContext(p, genre),
      index: p.index ?? 99,
    }))
    .sort((a, b) => b.confident - a.confident || a.index - b.index)
    .map(({ index, ...c }) => c);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(url, options = {}, serviceName) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new Error(`${serviceName}に接続できませんでした`);
    }
    const body = await res.json().catch(() => ({}));
    const busy = res.status === 429 || res.status >= 500 || /too-busy|maxlag|ratelimited/.test(body.error?.code ?? '');
    if (busy && attempt < 3) {
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      await sleep(Math.min(30, Math.max(retryAfter, 2 * 2 ** attempt)) * 1000);
      continue;
    }
    if (res.status === 401) throw Object.assign(new Error(`${serviceName}がAPIキーを受け付けませんでした。設定画面で入れ直してください`), { rejected: true });
    if (res.status === 403) throw new Error(`${serviceName}がアクセスを拒否しました`);
    if (res.status === 432 || res.status === 433) throw new Error(`${serviceName}の利用上限に達しました`);
    if (busy) throw new Error(`${serviceName}が混み合っています`);
    if (!res.ok || body.error) throw new Error(`${serviceName}でエラーが発生しました（${body.error?.code ?? res.status}）`);
    return body;
  }
}

/** 貼り付け時に混ざる引用符・空白・不可視文字・「Bearer」などを除き、キー本体だけを返す。 */
export function cleanTavilyKey(text) {
  return text.normalize('NFKC').replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '').match(/tvly-[\w-]+/)?.[0] ?? '';
}

/** 検索せずにキーが使えるか確かめる。拒否された場合は rejected 付きのエラーになる。 */
export const checkTavilyKey = (apiKey) =>
  request('https://api.tavily.com/usage', { headers: { Authorization: `Bearer ${apiKey}` } }, 'Tavily');

async function searchTavily(query, savedKey) {
  const apiKey = cleanTavilyKey(savedKey);
  if (!apiKey) throw new Error('TavilyのAPIキーが未設定です');
  const body = await request('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, include_images: true, include_image_descriptions: true, max_results: 5 }),
  }, 'Tavily');
  return (body.images ?? [])
    .map((img) => (typeof img === 'string' ? { url: img } : img))
    .filter((img) => /^https?:/.test(img.url ?? ''))
    .map((img) => ({
      url: img.url.replace(/^http:/, 'https:'), label: img.description || query, source: 'tavily', confident: true,
    }));
}

// Wikimediaは短時間の連続アクセスを制限するため、1件ずつ間隔を空けて送る。
let wikiQueue = Promise.resolve();
function mediaWiki(host, params, name) {
  const qs = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', origin: '*', ...params });
  const result = wikiQueue.then(() => request(`https://${host}/w/api.php?${qs}`, {}, name));
  wikiQueue = result.catch(() => {}).then(() => sleep(300));
  return result;
}

async function wikipediaPages(gsrsearch) {
  const body = await mediaWiki('ja.wikipedia.org', {
    generator: 'search', gsrsearch, gsrlimit: '8', prop: 'pageimages|description|extracts|categories',
    exintro: '1', explaintext: '1', exlimit: 'max', clshow: '!hidden', cllimit: 'max',
    piprop: 'thumbnail', pithumbsize: '640', pilicense: 'any',
  }, 'Wikipedia');
  return body.query?.pages ?? [];
}

const quote = (s) => `"${s.replace(/"/g, ' ')}"`;

async function searchWikipedia(genre, itemName) {
  const context = contextTerms(genre).map(quote).join(' ');
  // お題が記事名に入り、文脈語にも触れている記事を優先する
  const inTitle = rankPages(await wikipediaPages(`intitle:${quote(itemName)} ${context}`), itemName, genre);
  if (inTitle.some((c) => c.confident)) return inTitle;
  // 一致する記事がなければ、ゆるい検索の結果も候補として見せる
  const loose = rankPages(await wikipediaPages(itemName), itemName, genre);
  return dedupe([...inTitle, ...loose].sort((a, b) => b.confident - a.confident));
}

async function searchCommons(query) {
  const body = await mediaWiki('commons.wikimedia.org', {
    generator: 'search', gsrsearch: `${query} filetype:bitmap`, gsrnamespace: '6', gsrlimit: '10',
    prop: 'imageinfo', iiprop: 'url', iiurlwidth: '640',
  }, 'Wikimedia Commons');
  return (body.query?.pages ?? [])
    .sort((a, b) => a.index - b.index)
    .filter((p) => p.imageinfo?.[0]?.thumburl)
    .map((p) => ({
      url: p.imageinfo[0].thumburl, label: p.title.replace(/^[^:]+:/, ''), source: 'commons', confident: false,
    }));
}

function dedupe(candidates) {
  const seen = new Set();
  return candidates.filter((c) => !seen.has(c.url) && seen.add(c.url));
}

/**
 * お題の画像候補を集める。customQuery は手動検索用（文脈を自動付与しない）。queryMode は buildQuery の mode。
 * 戻り値: { candidates, errors }。一部の検索先が失敗しても残りの結果は返す。
 */
export async function searchImages(genre, itemName, { provider, tavilyKey, customQuery, queryMode }) {
  const query = customQuery || buildQuery(genre, itemName, queryMode);
  const run = {
    tavily: () => searchTavily(query, tavilyKey),
    wikipedia: async () => (customQuery
      ? rankPages(await wikipediaPages(customQuery), itemName, genre)
      : searchWikipedia(genre, itemName)),
    commons: () => searchCommons(query),
  };
  const order = provider === 'auto' ? [...(tavilyKey ? ['tavily'] : []), 'wikipedia', 'commons'] : [provider];
  const errors = [];
  let candidates = [];
  for (const name of order) {
    try {
      candidates = dedupe([...candidates, ...(await run[name]())]);
    } catch (e) {
      errors.push(e.message);
    }
    if (candidates.some((c) => c.confident) || (name === 'wikipedia' && candidates.length >= 3)) break;
  }
  return { candidates: candidates.slice(0, 12), errors };
}

// この端末で表示できなかった画像のURL。掲載元の制限は端末や回線によって違うため、保存も共有もしない。
const broken = new Set();
const checked = new Set();
export const isBroken = (url) => broken.has(url);

/** まだ調べていない画像が表示できるか確認する。1件終わるたびに onResult() を呼ぶ。 */
export async function checkImages(urls, onResult = () => {}) {
  const targets = [...new Set(urls)].filter((u) => !u.startsWith('data:') && !checked.has(u));
  targets.forEach((u) => checked.add(u)); // 画面を描き直しても二重に調べない
  await mapLimit(targets, 4, async (url) => {
    // 一時的な失敗で印を付けないよう、もう一度だけ試す
    if (!(await loadImage(url))) await loadImage(url);
    onResult();
  });
}

/** 画像が実際に表示できるか確認する。成功したら Image、失敗なら null。 */
export function loadImage(url, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const img = new Image();
    const done = (ok, timedOut = false) => {
      clearTimeout(timer);
      img.onload = img.onerror = null;
      // 通信が遅い・切れているだけのときは、画像の問題とはみなさない
      if (ok) broken.delete(url);
      else if (!timedOut && navigator.onLine !== false) broken.add(url);
      resolve(ok ? img : null);
    };
    const timer = setTimeout(() => done(false, true), timeoutMs);
    img.referrerPolicy = 'no-referrer';
    img.onload = () => done(img.naturalWidth >= 40 && img.naturalHeight >= 40);
    img.onerror = () => done(false);
    img.src = url;
  });
}

/** 検索し、表示できる最初の候補を選ぶ。 */
export async function findImage(genre, itemName, settings) {
  const { candidates, errors } = await searchImages(genre, itemName, settings);
  for (const c of candidates) {
    if (await loadImage(c.url)) return { image: c, candidates, errors };
  }
  return { image: null, candidates: [], errors };
}

/** 同時実行数を絞って順に処理する（検索APIや画像サーバーへの負荷対策）。 */
export async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      results[i] = await fn(list[i], i);
    }
  }));
  return results;
}

/** アップロード画像を縮小して data URL にする。 */
export async function fileToDataUrl(file, max = 800) {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    if (!img) throw new Error('画像として読み込めないファイルです');
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.82);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
