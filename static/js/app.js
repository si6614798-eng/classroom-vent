// 교실 환기 도우미 — 앱 진입점: 상태 관리, 머리말, 탭, 로그인, 외부 접속(터널)
import { $, h, clear, api, post, toast, modal, syncClock, nowKST, isSchoolDay, nextSchoolDay, setToken, icon, toMin } from './util.js';
import * as P from './plan.js';
import { qrSvg } from './qr.js';
import { renderToday } from './views/today.js';
import { renderPlan } from './views/planview.js';
import { renderAnalysis } from './views/analysis.js';
import { renderTimetable } from './views/timetable.js';
import { renderData } from './views/data.js';
import { renderSettings } from './views/settings.js';

export const S = {
  state: null, cfg: null, model: null, stats: null, modelKey: null, outdoor: null,
  history: {}, date: null, tab: 'today', metric: 'pm25', planCache: new Map(),
};

const TABS = [
  { id: 'today', label: '오늘', render: renderToday },
  { id: 'plan', label: '환기 계획', render: renderPlan },
  { id: 'analysis', label: '수업별 분석', render: renderAnalysis },
  { id: 'timetable', label: '시간표·교환수업', render: renderTimetable },
  { id: 'data', label: '데이터', render: renderData },
  { id: 'settings', label: '설정', render: renderSettings },
];

// ------------------------------------------------------------------ 데이터 불러오기
export async function loadState() {
  S.state = await api('/api/state');
  S.cfg = S.state.cfg;
  syncClock(S.state.now);
  renderHeader();
}
export async function loadModel() {
  const r = await api('/api/model');
  S.model = r.model; S.stats = r.stats; S.modelKey = r.key.join('-'); S.planCache.clear();
}
export async function loadOutdoor(force = false) {
  try { S.outdoor = await api('/api/outdoor' + (force ? '?force=1' : '')); }
  catch (e) { S.outdoor = { errors: [e.message], notes: [], source: {} }; }
  S.planCache.clear();
}
export async function loadHistory(day) {
  if (S.history[day]) return S.history[day];
  try {
    const r = await api(`/api/outdoor/history?from=${day}&to=${day}`);
    const m = {}; for (const x of r.hourly) m[x.time] = x;
    S.history[day] = m;
  } catch { S.history[day] = {}; }
  return S.history[day];
}
/** 편집 후: 설정·모형을 다시 받아 현재 화면 갱신 */
export async function afterEdit(opts = {}) {
  await loadState();
  await loadModel();
  if (opts.outdoor) await loadOutdoor();
  render();
}

// ------------------------------------------------------------------ 공통 계산
export function classes() {
  const list = (S.cfg && S.cfg.classes) || [];
  return list.length ? list : Object.keys((S.cfg && S.cfg.timetable) || {});
}
export function planFor(cls, day) {
  const key = `${cls}|${day}|${S.modelKey}|${S.state.version.cfg}|${S.outdoor && S.outdoor.fetchedAt}|${Object.keys(S.history[day] || {}).length}`;
  if (S.planCache.has(key)) return S.planCache.get(key);
  const now = nowKST();
  const oAt = P.makeOutdoorFn(day, S.outdoor, S.history[day] || {}, S.model, now);
  const wAt = P.makeWeatherFn(day, S.outdoor, now);
  const pred = P.predictDay(S.model, S.cfg, cls, day, oAt);
  const plan = P.planVentilation(pred, oAt, wAt, S.cfg.settings || {}, S.model);
  const res = { pred, plan, oAt, wAt };
  S.planCache.set(key, res);
  return res;
}
export function defaultDate() {
  const n = nowKST();
  const slots = P.buildSlots(P.bellForDate(S.cfg || {}, n.date));
  const end = slots.length ? slots[slots.length - 1].end : 17 * 60;
  if (isSchoolDay(n.date) && n.minutes < end) return n.date;
  return nextSchoolDay(n.date);
}
export function canEdit() { return !!(S.state && S.state.auth.canEdit); }
export function requireEdit() {
  if (canEdit()) return true;
  openLogin();
  return false;
}

export function statusBadge(status, { compact = false } = {}) {
  const st = P.STATUS[status] || { label: status };
  const sym = { must: '!', rec: '◆', brief: '◇', ok: '○', avoid: '✕', purifier: '■', away: '↗' }[status] || '·';
  return h(`span.st.st-${status}${compact ? '.compact' : ''}`, { title: st.desc || '' }, h('i', sym), compact ? null : st.label);
}

// ------------------------------------------------------------------ 머리말
function renderHeader() {
  const st = S.state;
  const school = (S.cfg && S.cfg.schoolName) || '';
  $('#school-name').textContent = school;
  document.title = (school ? school + ' · ' : '') + '교실 환기 도우미';
  // 터널
  const t = st.tunnel || {};
  const chip = $('#tunnel-chip');
  const label = { off: '외부 접속 꺼짐', downloading: '터널 준비 중', starting: '터널 연결 중', connecting: '터널 연결 중', connected: '외부 접속 켜짐', error: '터널 오류' }[t.state] || '외부 접속';
  clear(chip, icon('globe'), h('span', label));
  chip.className = 'chip tunnel-' + (t.state || 'off');
  // 로그인
  const a = st.auth;
  const ac = $('#auth-chip');
  if (a.isLocal) clear(ac, icon('unlock'), h('span', '이 PC · 편집 가능'));
  else if (a.canEdit) clear(ac, icon('unlock'), h('span', '편집 중'));
  else clear(ac, icon('lock'), h('span', '보기 전용'));
  ac.className = 'chip ' + (a.canEdit ? 'auth-edit' : 'auth-view');
  if (['starting', 'connecting', 'downloading'].includes(t.state)) pollTunnel();
}

let tunnelTimer = null;
function pollTunnel() {
  if (tunnelTimer) return;
  tunnelTimer = setTimeout(async () => {
    tunnelTimer = null;
    try { S.state.tunnel = await api('/api/tunnel'); renderHeader(); if (tunnelModalBody) fillTunnel(tunnelModalBody); } catch { /* 무시 */ }
  }, 2500);
}

let tunnelModalBody = null;
const add = (el, ...xs) => el.append(...xs.filter(x => x != null && x !== false));
function fillTunnel(body) {
  const t = S.state.tunnel || {};
  const local = S.state.auth.isLocal;
  clear(body);
  if (t.url && (t.state === 'connected' || t.state === 'connecting')) {
    add(body, 
      h('p.muted', '휴대폰이나 다른 컴퓨터에서 아래 주소로 접속할 수 있습니다.'),
      h('div.url-row', h('input.url', { value: t.url, readOnly: true, onclick: e => e.target.select() }),
        h('button.btn', { onclick: () => copy(t.url) }, icon('copy'), '복사')),
      h('div.qr-box', qrSvg(t.url, 200)),
      t.mode === 'quick' ? h('p.note', '※ 무료 임시 주소(trycloudflare.com)라 프로그램을 다시 켜면 주소가 바뀝니다. 고정 주소가 필요하면 [설정 → 외부 접속]을 보세요.') : null,
      t.state === 'connecting' ? h('p.note', '주소가 막 만들어졌습니다. 접속이 안 되면 30초쯤 뒤에 다시 열어 보세요.') : null,
      h('p.note', '보기는 누구나 가능하고, 수정은 편집 비밀번호로 로그인해야 합니다.'));
  } else if (t.state === 'off') {
    add(body, h('p', '외부 접속(터널)이 꺼져 있습니다.'), h('p.muted', local ? 'START_Windows.bat 으로 실행하면 자동으로 켜집니다. 지금 켜려면 아래 [터널 다시 시작]을 누르세요.' : '선생님 PC에서 켤 수 있습니다.'));
  } else if (t.state === 'error') {
    add(body, h('p.err', t.error || '터널 연결 오류'), h('p.muted', '학교 방화벽이 Cloudflare 연결(포트 7844)을 막는 경우가 있습니다. 잠시 후 자동으로 다시 시도합니다.'));
  } else {
    add(body, h('p', t.state === 'downloading' ? `Cloudflare 터널 프로그램을 내려받는 중… ${t.downloadPct ?? 0}%` : '터널을 연결하는 중입니다…'), h('div.spinner'));
    pollTunnel();
  }
  if (local) add(body, h('div.row-end', h('button.btn', { onclick: async () => { await post('/api/tunnel/restart'); toast('터널을 다시 시작합니다.'); S.state.tunnel = await api('/api/tunnel'); fillTunnel(body); pollTunnel(); } }, icon('refresh'), '터널 다시 시작')));
  if (t.log && t.log.length && local) add(body, h('details.log', h('summary', '연결 기록 보기'), h('pre', t.log.join('\n'))));
}
function openTunnel() {
  const body = h('div.tunnel-body');
  tunnelModalBody = body;
  fillTunnel(body);
  const m = modal('외부 접속 주소', body);
  const obs = new MutationObserver(() => { if (!document.body.contains(m.box)) { tunnelModalBody = null; obs.disconnect(); } });
  obs.observe(document.body, { childList: true, subtree: true });
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('복사했습니다.', 'ok'); }
  catch { toast('복사하지 못했습니다. 주소를 길게 눌러 복사하세요.', 'warn'); }
}

export function openLogin() {
  const a = S.state.auth;
  if (a.isLocal) { toast('이 PC에서는 로그인 없이 편집할 수 있습니다.'); return; }
  if (a.canEdit) {
    modal('로그아웃', h('p', '편집 권한을 끝낼까요?'), [{ label: '취소' }, {
      label: '로그아웃', primary: true, onClick: async () => { await post('/api/logout').catch(() => {}); setToken(''); await afterEdit(); toast('보기 전용으로 바뀌었습니다.'); },
    }]);
    return;
  }
  if (!a.hasPassword) {
    modal('편집하려면', h('div', h('p', '아직 편집 비밀번호가 정해지지 않았습니다.'), h('p.muted', '선생님 PC(프로그램을 실행한 컴퓨터)에서 [설정 → 편집 비밀번호]를 먼저 정해 주세요.')), [{ label: '확인', primary: true }]);
    return;
  }
  const inp = h('input', { type: 'password', placeholder: '편집 비밀번호', autocomplete: 'current-password' });
  const msg = h('p.err');
  const go = async close => {
    try {
      const r = await post('/api/login', { password: inp.value });
      setToken(r.token); close(); await afterEdit(); toast('편집할 수 있습니다.', 'ok');
    } catch (e) { msg.textContent = e.message; return false; }
    return false;
  };
  const m = modal('편집 로그인', h('div', h('label.field', h('span', '비밀번호'), inp), msg), [{ label: '취소' }, { label: '로그인', primary: true, onClick: go }]);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') go(m.close); });
}

// ------------------------------------------------------------------ 탭·렌더링
function renderTabs() {
  const nav = $('#tabs');
  clear(nav, TABS.map(t => h('a.tab', { href: '#' + t.id, class: t.id === S.tab ? 'active' : '', 'aria-current': t.id === S.tab ? 'page' : null }, t.label)));
}
let renderSeq = 0;
export async function render() {
  const seq = ++renderSeq;
  renderTabs();
  const view = $('#view');
  const tab = TABS.find(t => t.id === S.tab) || TABS[0];
  view.classList.add('loading');
  try {
    const content = await tab.render();
    if (seq !== renderSeq) return;
    clear(view, content);
  } catch (e) {
    console.error(e);
    clear(view, h('div.card.error-card', h('h3', '화면을 그리지 못했습니다'), h('p', e.message || String(e))));
  } finally { view.classList.remove('loading'); }
}
function onHash() {
  const id = (location.hash || '#today').slice(1).split('?')[0];
  S.tab = TABS.some(t => t.id === id) ? id : 'today';
  render();
  window.scrollTo({ top: 0 });
}
export function go(tab, opts = {}) {
  if (opts.date) S.date = opts.date;
  if (opts.cls) S.focusClass = opts.cls;
  if (location.hash === '#' + tab) render(); else location.hash = tab;
}

// ------------------------------------------------------------------ 시작
async function boot() {
  $('#tunnel-chip').addEventListener('click', openTunnel);
  $('#auth-chip').addEventListener('click', openLogin);
  try {
    await loadState();
  } catch (e) {
    clear($('#view'), h('div.card.error-card', h('h3', '서버에 연결하지 못했습니다'), h('p', e.message)));
    return;
  }
  S.date = defaultDate();
  await Promise.all([loadModel(), loadOutdoor()]);
  window.addEventListener('hashchange', onHash);
  onHash();
  // 10분마다 외부 자료, 1분마다 '지금' 화면 갱신
  setInterval(async () => { await loadOutdoor(); if (['today', 'plan'].includes(S.tab)) render(); }, 10 * 60 * 1000);
  setInterval(() => { if (S.tab === 'today' && !document.querySelector('.modal-wrap')) render(); }, 60 * 1000);
}
boot();

export { P, toMin };
