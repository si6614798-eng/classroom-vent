// '시간표·교환수업' 화면: 날짜별 시간표(교환·수업변경·행사), 기본 시간표, 과목 장소 설정, 변경 내역
import { h, clear, post, toast, modal, confirmBox, addDays, mondayOf, nowKST, dayLabel, weekday, WD, icon, isSchoolDay, nextSchoolDay } from '../util.js';
import { S, classes, afterEdit, requireEdit, render, go } from '../app.js';
import * as P from '../plan.js';

const MODES = [
  { id: 'week', label: '날짜별 시간표' },
  { id: 'all', label: '하루 전체 학급' },
  { id: 'base', label: '기본 시간표' },
  { id: 'subjects', label: '과목 장소 설정' },
  { id: 'changes', label: '변경 내역' },
];

export async function renderTimetable() {
  const page = h('div.page.tt');
  if (!S.ttMode) S.ttMode = 'week';
  page.append(h('div.subtabs', MODES.map(m => h('button.subtab', { class: S.ttMode === m.id ? 'on' : '', onclick: () => { S.ttMode = m.id; S.ttSel = null; render(); } }, m.label))));
  if (!classes().length) {
    page.append(h('div.card', h('p', '아직 시간표가 없습니다.'), h('a.btn.primary', { href: '#data' }, '시간표 파일 올리기')));
    return page;
  }
  if (!S.ttClass || !classes().includes(S.ttClass)) S.ttClass = classes()[0];
  if (!S.ttWeek) S.ttWeek = mondayOf(isSchoolDay(nowKST().date) ? nowKST().date : nextSchoolDay(nowKST().date));
  if (S.ttDate) { S.ttWeek = mondayOf(S.ttDate); if (S.ttMode === 'all') S.ttDay = S.ttDate; S.ttDate = null; }
  const fn = { week: weekView, all: allView, base: baseView, subjects: subjectsView, changes: changesView }[S.ttMode];
  page.append(fn());
  return page;
}

function maxPeriods() {
  let n = 0;
  const bells = [S.cfg.bell, ...Object.values(S.cfg.bellPresets || {})];
  for (const b of bells) n = Math.max(n, (b && b.periods || []).length);
  for (const d of Object.values(S.cfg.timetable || {})) for (const a of Object.values(d)) n = Math.max(n, a.length);
  return Math.max(n, 1);
}
function knownSubjects() {
  const set = new Set();
  for (const d of Object.values(S.cfg.timetable || {})) for (const a of Object.values(d)) for (const x of a) if (x) set.add(x);
  return [...set].sort((a, b) => a.localeCompare(b, 'ko'));
}
function subjectDatalist() {
  return h('datalist#subj-list', knownSubjects().map(s => h('option', { value: s })));
}

function classSelect(onChange) {
  return h('select', { 'aria-label': '학급', onchange: e => { S.ttClass = e.target.value; S.ttSel = null; onChange ? onChange() : render(); } },
    classes().map(c => h('option', { value: c, selected: c === S.ttClass }, c)));
}

function actionBar() {
  const acts = [
    { id: 'view', label: '보기', ico: null },
    { id: 'swap', label: '교환하기', ico: 'swap', help: '바꿀 두 칸을 차례로 누르세요 (다른 요일끼리도 됩니다).' },
    { id: 'set', label: '수업 바꾸기', ico: 'edit', help: '바꿀 칸을 누르고 새 과목(보강·자습 등)을 적으세요.' },
  ];
  const cur = S.ttAction || 'view';
  const help = (acts.find(a => a.id === cur) || {}).help;
  return h('div.actbar',
    h('div.seg-group', acts.map(a => h('button.seg', {
      class: cur === a.id ? 'on' : '',
      onclick: () => { if (a.id !== 'view' && !requireEdit()) return; S.ttAction = a.id; S.ttSel = null; render(); },
    }, a.ico ? icon(a.ico) : null, a.label))),
    h('button.btn', { onclick: () => { if (requireEdit()) eventModal(); } }, icon('flag'), '행사 등록'),
    help ? h('span.act-help', help) : null);
}

// ------------------------------------------------------------------ 날짜별(한 학급, 한 주)
function weekView() {
  const days = [0, 1, 2, 3, 4].map(i => addDays(S.ttWeek, i));
  const N = maxPeriods();
  const today = nowKST().date;
  const wrap = h('section.card');
  wrap.append(h('div.toolbar',
    h('div.daynav',
      h('button.icon-btn', { 'aria-label': '이전 주', onclick: () => { S.ttWeek = addDays(S.ttWeek, -7); render(); }, html: icon('left').innerHTML }),
      h('b', `${dayLabel(days[0])} – ${dayLabel(days[4])}`),
      h('button.icon-btn', { 'aria-label': '다음 주', onclick: () => { S.ttWeek = addDays(S.ttWeek, 7); render(); }, html: icon('right').innerHTML }),
      h('button.btn.small', { onclick: () => { S.ttWeek = mondayOf(today); render(); } }, '이번 주')),
    h('label.inline', '학급 ', classSelect())));
  wrap.append(actionBar());
  const presets = Object.keys(S.cfg.bellPresets || {});
  const tbl = h('table.ttgrid');
  tbl.append(h('thead', h('tr', h('th', '교시'), days.map(d => h('th', { class: d === today ? 'today' : '' },
    h('div', dayLabel(d)),
    presets.length ? h('select.tiny-select', {
      'aria-label': '일과표', onchange: async e => { if (!requireEdit()) { render(); return; } await post('/api/daybell', { date: d, preset: e.target.value || null }); toast('일과표를 바꿨습니다.'); afterEdit(); },
    }, h('option', { value: '' }, '기본 일과'), presets.map(p => h('option', { value: p, selected: (S.cfg.dayBell || {})[d] === p }, p))) : null)))));
  const effByDay = days.map(d => P.effectiveDay(S.cfg, S.ttClass, d, N));
  const tb = h('tbody');
  for (let p = 1; p <= N; p++) {
    tb.append(h('tr', h('th', `${p}교시`), days.map((d, i) => cellTd(S.ttClass, d, p, effByDay[i][p - 1]))));
  }
  tbl.append(tb);
  wrap.append(h('div.table-scroll', tbl), subjectDatalist(),
    h('div.tt-legend', h('span', h('i.sw.chg'), '교환·변경'), h('span', h('i.sw.evt'), '행사'), h('span', h('i.sw.place-away'), '교실 비움(이동·체육)')));
  wrap.append(h('div.row-end', h('a.link', { href: '#plan', onclick: () => { S.date = isSchoolDay(today) && days.includes(today) ? today : days[0]; S.focusClass = S.ttClass; } }, '이 학급 환기 계획 보기 →')));
  return wrap;
}

function cellTd(cls, day, p, e) {
  const base = (((S.cfg.timetable || {})[cls] || {})[String(weekday(day))] || [])[p - 1] || '';
  const sel = S.ttSel && S.ttSel.cls === cls && S.ttSel.day === day && S.ttSel.p === p;
  const cl = ['tcell', e.src === 'override' ? 'chg' : '', e.src === 'event' ? 'evt' : '', e.place !== 'class' && e.subject ? 'place-away' : '', sel ? 'sel' : ''].join(' ');
  return h('td', { class: cl, tabindex: 0, onclick: () => onCell(cls, day, p, e), onkeydown: ev => { if (ev.key === 'Enter') onCell(cls, day, p, e); } },
    h('div.subj', e.subject || h('span.muted', '–')),
    e.src === 'override' ? h('div.tiny', e.ov && e.ov.type === 'swap' ? '교환' : '변경', base && base !== e.subject ? ` · 원래 ${base}` : '') : null,
    e.src === 'event' ? h('div.tiny', P.EVENT_KIND_LABEL[e.eventKind] || '행사') : null);
}

async function onCell(cls, day, p, e) {
  const act = S.ttAction || 'view';
  if (act === 'swap') {
    if (e.src === 'event') { toast('행사 칸은 교환할 수 없습니다.', 'warn'); return; }
    if (!S.ttSel) { S.ttSel = { cls, day, p, subject: e.subject }; render(); return; }
    if (S.ttSel.cls !== cls) { toast('같은 학급의 두 칸을 고르세요.', 'warn'); S.ttSel = null; render(); return; }
    if (S.ttSel.day === day && S.ttSel.p === p) { S.ttSel = null; render(); return; }
    const a = S.ttSel; S.ttSel = null;
    const note = h('input', { value: '교환수업', maxlength: 60 });
    modal('교환수업', h('div',
      h('p.swap-line', h('b', `${dayLabel(a.day)} ${a.p}교시 ${a.subject || '(빈칸)'}`), ' ⇄ ', h('b', `${dayLabel(day)} ${p}교시 ${e.subject || '(빈칸)'}`)),
      h('label.field', h('span', '메모'), note)), [
      { label: '취소', onClick: () => render() },
      { label: '교환하기', primary: true, onClick: async () => {
        try { await post('/api/override/swap', { class: cls, a: { date: a.day, period: a.p }, b: { date: day, period: p }, note: note.value }); }
        catch (err) { toast(err.message, 'err'); return false; }
        toast(`${cls} 교환 완료 — 환기 계획이 다시 계산됐습니다.`, 'ok');
        afterEdit();
      } }]);
    return;
  }
  if (act === 'set') { setModal(cls, day, p, e); return; }
  // 보기 모드: 바뀐 칸이면 정보 + 되돌리기
  if (e.src === 'override' || e.src === 'event') {
    const body = h('div',
      h('p', `${cls} · ${dayLabel(day)} ${p}교시: `, h('b', e.subject || '(빈칸)')),
      e.src === 'override' ? h('p.muted', `${e.ov.type === 'swap' ? '교환수업' : '수업 변경'} — ${e.ov.note || ''}${e.ov.from ? ` (원래 ${e.ov.from})` : ''}`) : h('p.muted', `행사: ${P.EVENT_KIND_LABEL[e.eventKind]} · 대상 ${(e.event.classes || ['*']).join(', ').replace('*', '전체')}`));
    modal('바뀐 수업', body, [
      { label: '닫기' },
      { label: e.src === 'override' ? (e.ov.type === 'swap' ? '교환 취소(두 칸 모두)' : '원래대로') : '행사 지우기', danger: true, onClick: async () => {
        if (!requireEdit()) return;
        if (e.src === 'override') await post('/api/override/delete', { ids: [e.ovId] });
        else await post('/api/event/delete', { id: e.eventId });
        toast('되돌렸습니다.', 'ok'); afterEdit();
      } }]);
  } else if (canQuickHint()) {
    toast('수업을 바꾸려면 위의 [교환하기] 또는 [수업 바꾸기]를 먼저 누르세요.');
  }
}
let hinted = 0;
function canQuickHint() { return hinted++ < 2; }

function setModal(cls, day, p, e) {
  const inp = h('input', { value: e.subject || '', list: 'subj-list', maxlength: 30, placeholder: '예: 자습, 보강(수학)' });
  const note = h('input', { value: '수업 변경', maxlength: 60 });
  const acts = [{ label: '취소' }];
  if (e.src === 'override') acts.push({ label: '원래대로', danger: true, onClick: async () => { await post('/api/override/delete', { ids: [e.ovId] }); toast('원래 수업으로 되돌렸습니다.', 'ok'); afterEdit(); } });
  acts.push({ label: '저장', primary: true, onClick: async () => {
    try { await post('/api/override/set', { class: cls, date: day, period: p, subject: inp.value.trim(), note: note.value }); }
    catch (err) { toast(err.message, 'err'); return false; }
    toast('바꿨습니다. 환기 계획이 다시 계산됐습니다.', 'ok'); afterEdit();
  } });
  modal(`${cls} · ${dayLabel(day)} ${p}교시`, h('div',
    h('label.field', h('span', '과목'), inp), h('label.field', h('span', '메모'), note),
    h('p.muted.small', '이 날짜에만 적용됩니다. 매주 바뀌는 것은 [기본 시간표]에서 고치세요. 빈칸으로 저장하면 그 시간 수업 없음(교실 비움)으로 봅니다.'), subjectDatalist()), acts);
}

export function eventModal(defaults = {}) {
  const N = maxPeriods();
  const date = h('input', { type: 'date', value: defaults.date || S.ttDay || (S.ttWeek || nowKST().date) });
  const until = h('input', { type: 'date', value: '' });
  const name = h('input', { placeholder: '예: 체육대회, 강당 특강, 단축수업', maxlength: 40, value: defaults.name || '' });
  const kinds = Object.entries(P.EVENT_KIND_LABEL);
  let kind = defaults.kind || 'outdoor';
  const kindBox = h('div.radio-row', kinds.map(([k, l]) => h('label', h('input', { type: 'radio', name: 'evkind', value: k, checked: k === kind, onchange: () => { kind = k; } }), l)));
  const pchecks = Array.from({ length: N }, (_, i) => h('input', { type: 'checkbox', value: i + 1, checked: (defaults.periods || []).includes(i + 1) }));
  const grades = [...new Set(classes().map(c => (/^(\d)-/.exec(c) || [])[1]).filter(Boolean))];
  const target = h('select', h('option', { value: '*' }, '전체 학급'), grades.map(g => h('option', { value: `${g}학년` }, `${g}학년 전체`)), h('option', { value: 'pick' }, '학급 고르기…'));
  const pickBox = h('div.pick-classes', { hidden: true }, classes().map(c => h('label', h('input', { type: 'checkbox', value: c }), c)));
  target.addEventListener('change', () => { pickBox.hidden = target.value !== 'pick'; });
  const body = h('div.event-form',
    h('label.field', h('span', '행사 이름'), name),
    h('div.field', h('span', '종류'), kindBox),
    h('div.field-row', h('label.field', h('span', '날짜'), date), h('label.field', h('span', '끝나는 날(여러 날이면)'), until)),
    h('div.field', h('span', '교시'), h('div.check-row', pchecks.map((c, i) => h('label', c, `${i + 1}`)),
      h('button.btn.small', { type: 'button', onclick: () => pchecks.forEach(c => { c.checked = true; }) }, '종일'))),
    h('label.field', h('span', '대상'), target), pickBox,
    h('p.muted.small', '실외 행사(체육대회 등)와 강당·이동 행사는 교실이 비는 것으로 보고, 돌아온 뒤 먼지가 늘어나는 것까지 반영합니다. 같은 칸의 교환·변경 기록은 지워집니다.'));
  modal('행사 등록', body, [{ label: '취소' }, { label: '등록', primary: true, onClick: async () => {
    const periods = pchecks.filter(c => c.checked).map(c => +c.value);
    let cl = [target.value];
    if (target.value === 'pick') cl = [...pickBox.querySelectorAll('input:checked')].map(i => i.value);
    const dates = [];
    if (date.value) {
      let d = date.value;
      const end = until.value && until.value >= d ? until.value : d;
      while (d <= end) { if (isSchoolDay(d)) dates.push(d); d = addDays(d, 1); }
      if (!dates.length) dates.push(date.value);
    }
    if (!name.value.trim() || !periods.length || !cl.length || !dates.length) { toast('이름·날짜·교시·대상을 정해 주세요.', 'warn'); return false; }
    try {
      const r = await post('/api/event/add', { dates, periods, classes: cl, name: name.value.trim(), kind });
      toast(`행사를 등록했습니다${r.removedOverrides ? ` (겹친 교환 ${r.removedOverrides}칸 정리)` : ''}.`, 'ok');
    } catch (err) { toast(err.message, 'err'); return false; }
    afterEdit();
  } }], { wide: true });
}

// ------------------------------------------------------------------ 하루 전체 학급
function allView() {
  if (!S.ttDay) S.ttDay = isSchoolDay(nowKST().date) ? nowKST().date : nextSchoolDay(nowKST().date);
  const day = S.ttDay;
  const N = maxPeriods();
  const wrap = h('section.card');
  wrap.append(h('div.toolbar', h('div.daynav',
    h('button.icon-btn', { 'aria-label': '이전 수업일', onclick: () => { S.ttDay = nextSchoolDay(day, -1); render(); }, html: icon('left').innerHTML }),
    h('b', dayLabel(day)),
    h('button.icon-btn', { 'aria-label': '다음 수업일', onclick: () => { S.ttDay = nextSchoolDay(day, 1); render(); }, html: icon('right').innerHTML }),
    h('input', { type: 'date', value: day, onchange: e => { if (e.target.value) { S.ttDay = e.target.value; render(); } } }))));
  wrap.append(actionBar());
  const tbl = h('table.ttgrid.all');
  tbl.append(h('thead', h('tr', h('th', '학급'), Array.from({ length: N }, (_, i) => h('th', `${i + 1}교시`)))));
  const tb = h('tbody');
  for (const c of classes()) {
    const eff = P.effectiveDay(S.cfg, c, day, N);
    tb.append(h('tr', h('th', c), eff.map((e, i) => cellTd(c, day, i + 1, e))));
  }
  tbl.append(tb);
  wrap.append(h('div.table-scroll', tbl), subjectDatalist());
  return wrap;
}

// ------------------------------------------------------------------ 기본 시간표
function baseView() {
  const N = maxPeriods();
  const tt = (S.cfg.timetable || {})[S.ttClass] || {};
  const wrap = h('section.card');
  wrap.append(h('div.toolbar', h('label.inline', '학급 ', classSelect()),
    h('span.muted.small', '매주 반복되는 시간표입니다. 칸을 누르면 고칠 수 있습니다.'),
    h('a.btn.small', { href: '/api/export/timetable' }, icon('download'), 'CSV로 내려받기')));
  const tbl = h('table.ttgrid');
  tbl.append(h('thead', h('tr', h('th', '교시'), [1, 2, 3, 4, 5].map(w => h('th', WD[w] + '요일')))));
  const tb = h('tbody');
  for (let p = 1; p <= N; p++) {
    tb.append(h('tr', h('th', `${p}교시`), [1, 2, 3, 4, 5].map(w => {
      const subj = (tt[String(w)] || [])[p - 1] || '';
      return h('td.tcell', { tabindex: 0, class: P.subjectPlace(S.cfg, subj) !== 'class' && subj ? 'place-away' : '', onclick: () => editBase(w, p, subj) }, h('div.subj', subj || h('span.muted', '–')));
    })));
  }
  tbl.append(tb);
  wrap.append(h('div.table-scroll', tbl), subjectDatalist());
  if (S.cfg.sampleTimetable) wrap.append(h('p.note', '지금은 예시 시간표입니다. [데이터] 탭에서 실제 시간표 파일을 올리면 바뀝니다.'));
  return wrap;
}
function editBase(w, p, subj) {
  if (!requireEdit()) return;
  const inp = h('input', { value: subj, list: 'subj-list', maxlength: 30 });
  modal(`${S.ttClass} · ${WD[w]}요일 ${p}교시 (매주)`, h('div', h('label.field', h('span', '과목'), inp), subjectDatalist()), [
    { label: '취소' },
    { label: '저장', primary: true, onClick: async () => {
      await post('/api/timetable/cell', { class: S.ttClass, weekday: w, period: p, subject: inp.value.trim() });
      toast('기본 시간표를 고쳤습니다.', 'ok'); afterEdit();
    } }]);
}

// ------------------------------------------------------------------ 과목 장소
function subjectsView() {
  const subs = knownSubjects();
  const counts = {};
  for (const d of Object.values(S.cfg.timetable || {})) for (const a of Object.values(d)) for (const x of a) if (x) counts[x] = (counts[x] || 0) + 1;
  const draft = {};
  const tbl = h('table.data-table');
  tbl.append(h('thead', h('tr', h('th', '과목'), h('th.num', '주당 칸 수(전체)'), h('th', '수업 장소'))));
  const tb = h('tbody');
  for (const s of subs) {
    const cur = P.subjectPlace(S.cfg, s);
    tb.append(h('tr', h('th', s), h('td.num', String(counts[s] || 0)), h('td', h('select', { onchange: e => { draft[s] = e.target.value; } },
      ['class', 'away', 'outdoor'].map(p => h('option', { value: p, selected: p === cur }, P.PLACE_LABEL[p]))))));
  }
  tbl.append(tb);
  return h('section.card',
    h('div.card-head', h('h3', '과목별 수업 장소'), h('button.btn.primary', { onclick: async () => {
      if (!requireEdit()) return;
      const subjects = { ...(S.cfg.subjects || {}) };
      for (const [k, v] of Object.entries(draft)) subjects[k] = { ...(subjects[k] || {}), place: v };
      await post('/api/config', { patch: { subjects } });
      toast('저장했습니다. 분석과 환기 계획에 반영됩니다.', 'ok'); afterEdit();
    } }, '저장')),
    h('p.muted.small', '교실을 비우는 수업(이동수업·체육)은 그 시간 교실 공기를 \'빈 교실\'로 보고, 환기 계획에서 "나가기 전에 창문 열어 두기"를 제안합니다.'),
    h('div.table-scroll', tbl));
}

// ------------------------------------------------------------------ 변경 내역
function changesView() {
  const today = nowKST().date;
  const ovs = [...(S.cfg.overrides || [])].sort((a, b) => (a.date + a.class + a.period).localeCompare(b.date + b.class + b.period));
  const evs = [...(S.cfg.events || [])].sort((a, b) => a.date.localeCompare(b.date));
  const showPast = !!S.ttShowPast;
  const fo = ovs.filter(o => showPast || o.date >= today);
  const fe = evs.filter(e => showPast || e.date >= today);
  const wrap = h('section.card');
  wrap.append(h('div.card-head', h('h3', '교환·변경·행사 내역'),
    h('label.inline.small', h('input', { type: 'checkbox', checked: showPast, onchange: e => { S.ttShowPast = e.target.checked; render(); } }), ' 지난 날짜도 보기')));
  if (!fo.length && !fe.length) { wrap.append(h('p.muted', '등록된 변경이 없습니다.')); return wrap; }
  if (fe.length) {
    wrap.append(h('h4', '행사'));
    wrap.append(h('ul.change-list', fe.map(e => h('li',
      h('span.date', dayLabel(e.date)), h('b', e.name), h('span.muted', ` ${P.EVENT_KIND_LABEL[e.kind] || ''} · ${e.periods.join('·')}교시 · ${(e.classes || ['*']).join(', ').replace('*', '전체')}`),
      e.sample ? h('span.tag.small', '예시') : null,
      h('button.icon-btn.danger', { 'aria-label': '지우기', onclick: async () => { if (!requireEdit()) return; if (await confirmBox('행사 지우기', `${e.name}(${e.date})을 지울까요?`, '지우기', true)) { await post('/api/event/delete', { id: e.id }); afterEdit(); } }, html: icon('trash').innerHTML })))));
  }
  if (fo.length) {
    wrap.append(h('h4', '교환·수업 변경'));
    const seen = new Set();
    const items = [];
    for (const o of fo) {
      if (seen.has(o.id)) continue;
      seen.add(o.id);
      const pair = o.pair ? ovs.find(x => x.id === o.pair) : null;
      if (pair) seen.add(pair.id);
      items.push(h('li',
        h('span.date', dayLabel(o.date)), h('b', o.class),
        pair ? h('span', ` ${o.period}교시 ${pair.subject || '(빈칸)'} ⇄ ${pair.date !== o.date ? dayLabel(pair.date) + ' ' : ''}${pair.period}교시 ${o.subject || '(빈칸)'}`)
          : h('span', ` ${o.period}교시 → ${o.subject || '(수업 없음)'}${o.from ? ` (원래 ${o.from})` : ''}`),
        h('span.muted', ` ${o.note || ''}`), o.sample ? h('span.tag.small', '예시') : null,
        h('button.icon-btn.danger', { 'aria-label': '취소', onclick: async () => { if (!requireEdit()) return; await post('/api/override/delete', { ids: [o.id] }); toast('취소했습니다.', 'ok'); afterEdit(); }, html: icon('trash').innerHTML })));
    }
    wrap.append(h('ul.change-list', items));
  }
  return wrap;
}

export { go, clear };
