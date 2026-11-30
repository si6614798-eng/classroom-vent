// 공통 도우미: DOM 생성, 서식, 날짜, API, 알림
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** h('div.cls#id', {attrs}, ...children) — 글자는 항상 textContent 로 넣어 안전하게 */
export function h(tag, attrs, ...children) {
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(tag) || [];
  const el = document.createElement(m[1] || 'div');
  (m[2] || '').replace(/([.#])([\w-]+)/g, (_, t, v) => { t === '.' ? el.classList.add(v) : (el.id = v); return ''; });
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'html') el.innerHTML = v; // 고정 문자열(아이콘)만 사용
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
export function clear(el, ...children) { el.replaceChildren(); append(el, children); return el; }

export const SVGNS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ------------------------------------------------------------------ 서식
export const fmt = (v, d = 0) => (v == null || Number.isNaN(v)) ? '–' : Number(v).toFixed(d);
export const fmtSigned = (v, d = 1) => (v == null || Number.isNaN(v)) ? '–' : (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(d);
export const pad2 = n => String(n).padStart(2, '0');
export const hm = mins => `${pad2(Math.floor(mins / 60))}:${pad2(Math.round(mins % 60))}`;
export const toMin = s => { const [a, b] = String(s).split(':').map(Number); return a * 60 + (b || 0); };
export const WD = ['일', '월', '화', '수', '목', '금', '토'];
export const METRIC_LABEL = { pm1: 'PM1', pm25: 'PM2.5', pm10: 'PM10' };
export const METRIC_KO = { pm1: '극초미세먼지', pm25: '초미세먼지', pm10: '미세먼지' };
export const MI = { pm1: 0, pm25: 1, pm10: 2 };

// ------------------------------------------------------------------ 날짜 (한국 시각 기준)
let serverOffset = 0; // 서버(한국) 시각 - 이 기기 시각 (ms)
export function syncClock(serverNow) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(serverNow || '');
  if (!m) return;
  const kstEpoch = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5], +m[6]);
  serverOffset = kstEpoch - Date.now();
}
export function nowKST() {
  const d = new Date(Date.now() + serverOffset + 9 * 3600e3);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60, hour: d.getUTCHours() };
}
export function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
export function weekday(day) { return new Date(day + 'T00:00:00Z').getUTCDay(); } // 0=일
export function isSchoolDay(day) { const w = weekday(day); return w >= 1 && w <= 5; }
export function nextSchoolDay(day, dir = 1) { let d = addDays(day, dir); while (!isSchoolDay(d)) d = addDays(d, dir); return d; }
export function mondayOf(day) { const w = weekday(day); return addDays(day, w === 0 ? -6 : 1 - w); }
export function dayLabel(day, withYear = false) {
  const [y, m, d] = day.split('-').map(Number);
  return `${withYear ? y + '. ' : ''}${m}월 ${d}일 (${WD[weekday(day)]})`;
}
export function relDayLabel(day) {
  const t = nowKST().date;
  if (day === t) return '오늘';
  if (day === addDays(t, 1)) return '내일';
  if (day === addDays(t, -1)) return '어제';
  if (day === addDays(t, 2)) return '모레';
  return '';
}

// ------------------------------------------------------------------ 등급
export const GRADE_TXT = ['', '좋음', '보통', '나쁨', '매우나쁨'];
export function gradeOf(metric, v) {
  if (v == null) return 0;
  const cuts = metric === 'pm10' ? [30, 80, 150] : metric === 'pm1' ? [10, 25, 50] : [15, 35, 75];
  for (let i = 0; i < 3; i++) if (v <= cuts[i]) return i + 1;
  return 4;
}
export function gradeFromText(t) { const i = GRADE_TXT.indexOf((t || '').trim()); return i > 0 ? i : 0; }
export function gradeChip(metric, v, opts = {}) {
  const g = typeof v === 'string' ? gradeFromText(v) : gradeOf(metric, v);
  if (!g) return h('span.grade.g0', '자료 없음');
  return h(`span.grade.g${g}`, { title: opts.title || '' }, h('i.dot'), GRADE_TXT[g]);
}

// ------------------------------------------------------------------ API
const TOKEN_KEY = 'vent.token';
export function getToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
export function setToken(t) { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* 무시 */ } }

export async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  const opt = { method, headers: { 'X-Requested-With': 'vent', ...headers } };
  const t = getToken();
  if (t) opt.headers['X-Auth-Token'] = t;
  if (raw) { opt.body = raw; }
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  let res;
  try { res = await fetch(path, opt); }
  catch { throw new Error('서버에 연결할 수 없습니다. 선생님 PC에서 프로그램이 켜져 있는지 확인하세요.'); }
  let data = null;
  const ct = res.headers.get('Content-Type') || '';
  if (ct.includes('json')) data = await res.json(); else data = await res.text();
  if (!res.ok) {
    const msg = (data && data.error) || `오류 (${res.status})`;
    const err = new Error(msg); err.status = res.status; throw err;
  }
  return data;
}
export const post = (path, body) => api(path, { method: 'POST', body: body || {} });

// ------------------------------------------------------------------ 알림·대화상자
export function toast(msg, kind = 'info', ms = 3800) {
  const root = $('#toasts');
  const el = h(`div.toast.${kind}`, { role: 'status' }, msg);
  root.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, ms);
}

export function modal(title, body, actions = [], opts = {}) {
  const root = $('#modal-root');
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, class: opts.wide ? 'wide' : '' },
    h('div.modal-head', h('h3', title), h('button.icon-btn', { 'aria-label': '닫기', onclick: close, html: ICON.x })),
    h('div.modal-body', body),
    actions.length ? h('div.modal-foot', actions.map(a => h(`button.btn${a.primary ? '.primary' : ''}${a.danger ? '.danger' : ''}`,
      { onclick: async () => { if (a.onClick) { const r = await a.onClick(close); if (r === false) return; } close(); } }, a.label))) : null);
  const wrap = h('div.modal-wrap', { onclick: e => { if (e.target === wrap) close(); } }, box);
  root.appendChild(wrap);
  document.addEventListener('keydown', onKey);
  setTimeout(() => { const f = box.querySelector('input,select,textarea,button.primary'); f && f.focus(); }, 30);
  return { close, box };
}
export function confirmBox(title, msg, okLabel = '확인', danger = false) {
  return new Promise(res => {
    modal(title, h('p', msg), [
      { label: '취소', onClick: () => res(false) },
      { label: okLabel, primary: !danger, danger, onClick: () => res(true) }]);
  });
}

export function debounce(fn, ms = 250) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ------------------------------------------------------------------ 아이콘 (고정 SVG 문자열)
const I = p => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
export const ICON = {
  x: I('<path d="M6 6l12 12M18 6L6 18"/>'),
  wind: I('<path d="M3 8h11a3 3 0 1 0-3-3"/><path d="M3 12h16a3 3 0 1 1-3 3"/><path d="M3 16h7"/>'),
  window: I('<rect x="4" y="3" width="16" height="18" rx="1.5"/><path d="M12 3v18M4 12h16"/>'),
  globe: I('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  lock: I('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  unlock: I('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>'),
  left: I('<path d="M15 6l-6 6 6 6"/>'),
  right: I('<path d="M9 6l6 6-6 6"/>'),
  print: I('<path d="M7 9V3h10v6"/><rect x="4" y="9" width="16" height="8" rx="1.5"/><path d="M7 14h10v7H7z"/>'),
  refresh: I('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  upload: I('<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>'),
  download: I('<path d="M12 4v12M7 11l5 5 5-5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>'),
  swap: I('<path d="M7 7h12l-3-3M17 17H5l3 3"/>'),
  edit: I('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  flag: I('<path d="M5 21V4h11l-2 4 2 4H5"/>'),
  trash: I('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  copy: I('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  run: I('<circle cx="14" cy="4.5" r="1.8"/><path d="M8 21l3-6 3 2v5M6 12l3-4 4 1 3 4h3"/>'),
  door: I('<path d="M5 21V4a1 1 0 0 1 1-1h9l3 3v15"/><circle cx="12" cy="13" r="1"/>'),
  rain: I('<path d="M7 16a5 5 0 1 1 1-9.9A6 6 0 0 1 19 9a4 4 0 0 1-1 7.9"/><path d="M9 19l-1 2M13 19l-1 2M17 19l-1 2"/>'),
  thermo: I('<path d="M10 14V5a2 2 0 1 1 4 0v9a4 4 0 1 1-4 0z"/>'),
  info: I('<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>'),
  check: I('<path d="M5 12l5 5 9-10"/>'),
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  key: I('<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3"/>'),
  pin: I('<path d="M12 21s-7-6.3-7-12a7 7 0 0 1 14 0c0 5.7-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>'),
  qr: I('<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM20 14v.01M17 20h4M20 17v4"/>'),
};
export const icon = (name, cls = '') => h(`span.ico${cls ? '.' + cls : ''}`, { html: ICON[name] || '' });
