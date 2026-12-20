// DOM生成の小道具。文字列は必ずテキストノードになるため、入力値がHTMLとして解釈されない。
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const button = (label, onclick, cls = '', props = {}) =>
  h('button', { type: 'button', class: `btn ${cls}`, onclick, ...props }, label);

export const field = (label, control, help) =>
  h('label', { class: 'field' }, label, control, help && h('span', { class: 'dim' }, help));

export const picture = (url, alt) => h('img', { src: url, alt, referrerpolicy: 'no-referrer', loading: 'lazy' });

/** 目のアイコン。off は斜線つき。 */
export function eyeIcon(off) {
  const make = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    return el;
  };
  const svg = make('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  svg.append(make('path', { d: 'M2 12c2.5-4.5 6-6.5 10-6.5s7.5 2 10 6.5c-2.5 4.5-6 6.5-10 6.5S4.5 16.5 2 12z' }), make('circle', { cx: 12, cy: 12, r: 3 }));
  if (off) svg.append(make('path', { d: 'M4 20 20 4' }));
  return svg;
}

let toastTimer;
export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 4000);
}

export const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

/** 日付だけ（時刻なし）。 */
export const formatDay = (iso) => new Date(iso).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' });

export function download(name, data) {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' }));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
