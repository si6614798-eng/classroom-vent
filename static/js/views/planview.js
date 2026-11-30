// '환기 계획' 화면: 날짜별 학급 타임라인 + 학급 상세(예상 농도 그래프, 환기 이유)
import { h, fmt, hm, api, addDays, isSchoolDay, nextSchoolDay, dayLabel, relDayLabel, gradeChip, gradeOf, icon, METRIC_LABEL, MI, nowKST } from '../util.js';
import { S, planFor, classes, loadHistory, statusBadge, render, go } from '../app.js';
import * as P from '../plan.js';
import { lineChart } from '../charts.js';
import { reductionText, legendRow } from './today.js';

const PLACE_ICON = { outdoor: '🏃', away: '🚶', none: '·' };

export async function renderPlan() {
  if (!S.date) S.date = nextSchoolDay(nowKST().date, 0);
  const day = S.date;
  await loadHistory(day);
  const page = h('div.page.plan');
  page.append(toolbar(day));
  const cls = filteredClasses();
  if (!classes().length) {
    page.append(h('div.card', h('p', '학급 시간표가 아직 없습니다. [데이터] 탭에서 시간표를 올려 주세요.'), h('a.btn.primary', { href: '#data' }, '데이터 올리기')));
    return page;
  }
  if (!isSchoolDay(day)) page.append(h('div.card.notice', `${dayLabel(day)}은 주말입니다. 다른 날짜를 고르세요.`));
  page.append(dayInfo(day));
  page.append(timeline(day, cls));
  if (S.focusClass && cls.includes(S.focusClass)) {
    const det = await detail(day, S.focusClass);
    page.append(det);
    setTimeout(() => det.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }
  page.append(printSheet(day, cls));
  return page;
}

function filteredClasses() {
  const all = classes();
  const f = S.planFilter || '*';
  if (f === '*') return all;
  return all.filter(c => c.startsWith(f + '-'));
}

function toolbar(day) {
  const grades = [...new Set(classes().map(c => (/^(\d)-/.exec(c) || [])[1]).filter(Boolean))];
  const setDay = d => { S.date = d; S.focusClass = S.focusClass || null; render(); };
  const dateInput = h('input', { type: 'date', value: day, onchange: e => e.target.value && setDay(e.target.value) });
  return h('div.toolbar',
    h('div.daynav',
      h('button.icon-btn', { 'aria-label': '이전 수업일', onclick: () => setDay(nextSchoolDay(day, -1)), html: icon('left').innerHTML }),
      h('div.daylabel', h('b', dayLabel(day)), relDayLabel(day) ? h('span.badge', relDayLabel(day)) : null),
      h('button.icon-btn', { 'aria-label': '다음 수업일', onclick: () => setDay(nextSchoolDay(day, 1)), html: icon('right').innerHTML }),
      dateInput,
      h('button.btn.small', { onclick: () => setDay(isSchoolDay(nowKST().date) ? nowKST().date : nextSchoolDay(nowKST().date)) }, '오늘')),
    h('div.filters',
      h('label.inline', '학년 ', h('select', { onchange: e => { S.planFilter = e.target.value; render(); } },
        h('option', { value: '*', selected: (S.planFilter || '*') === '*' }, '전체'),
        grades.map(g => h('option', { value: g, selected: S.planFilter === g }, `${g}학년`)))),
      h('label.inline', '색 기준 ', h('select', { onchange: e => { S.metric = e.target.value; render(); } },
        ['pm25', 'pm10', 'pm1'].map(m => h('option', { value: m, selected: S.metric === m }, METRIC_LABEL[m])))),
      h('button.btn.small', { onclick: () => window.print() }, icon('print'), '인쇄용')));
}

function dayInfo(day) {
  const cfg = S.cfg;
  const bellName = (cfg.dayBell || {})[day];
  const evs = (cfg.events || []).filter(e => e.date === day);
  const ovs = (cfg.overrides || []).filter(o => o.date === day);
  const fc = ((S.outdoor && S.outdoor.air && S.outdoor.air.forecast) || []).find(f => f.date === day);
  const oAt = P.makeOutdoorFn(day, S.outdoor, S.history[day] || {}, S.model, nowKST());
  const kinds = new Set(); for (let m = 9 * 60; m <= 16 * 60; m += 60) kinds.add(oAt(m).kind);
  const KIND = { measured: '실측', sample: '예시 자료', model: 'CAMS 모델', forecast: '시간별 예측', grade: '대기질 예보 등급', persist: '최근 실측값', assumed: '평소 값(가정)' };
  return h('div.card.dayinfo',
    h('div.di', h('span.muted', '일과표'), h('b', bellName || '기본')),
    h('div.di', h('span.muted', '행사'), evs.length ? evs.map(e => h('span.tag.ev', `${e.name} (${e.periods.join('·')}교시)`)) : h('span', '없음')),
    h('div.di', h('span.muted', '교환·변경'), ovs.length ? h('a.link', { href: '#timetable', onclick: () => { S.ttDate = day; } }, `${ovs.length}칸`) : h('span', '없음')),
    h('div.di', h('span.muted', '바깥 공기'), fc ? h('span', 'PM2.5 ', gradeChip('pm25', fc.pm25 || ''), ' PM10 ', gradeChip('pm10', fc.pm10 || '')) : null,
      h('span', { class: kinds.has('assumed') ? 'tiny warn' : 'tiny' }, ' 근거: ' + [...kinds].map(k => KIND[k] || k).join(', '))),
    S.model && S.model.isPrior ? h('div.di.warn', '측정 데이터가 없어 일반적인 교실 패턴(가정값)으로 예측 중') : null);
}

function levelClass(metric, v) {
  const g = gradeOf(metric, v);
  return `lv${g}`;
}

function timeline(day, cls) {
  const ref = planFor(cls[0], day).pred.slots;
  const k = MI[S.metric];
  const now = nowKST();
  const tbl = h('table.timeline');
  tbl.append(h('thead', h('tr', h('th.sticky', '학급'),
    ref.map(s => h('th', { class: `k-${s.kind}` + (now.date === day && s.end <= now.minutes ? ' past' : '') },
      h('div', s.kind === 'period' ? `${s.no}교시` : P.slotShort(s)), h('div.tiny', hm(s.start)))),
    h('th', '노출 변화'))));
  const tb = h('tbody');
  for (const c of cls) {
    const { pred, plan } = planFor(c, day);
    const byI = new Map(plan.cands.map(x => [x.i, x]));
    const tr = h('tr', { class: S.focusClass === c ? 'focus' : '' },
      h('th.sticky', h('button.cls-link', { onclick: () => { S.focusClass = c; render(); } }, c)));
    pred.slots.forEach((s, i) => {
      const cand = byI.get(i);
      const v = s.pred[k];
      if (s.kind === 'period') {
        const e = s.entry || {};
        const changed = e.src === 'override' ? 'chg' : e.src === 'event' ? 'evt' : '';
        tr.append(h('td.pcell', { class: `${levelClass(S.metric, v)} ${changed}`, title: `${s.subject || '수업 없음'} (${P.PLACE_LABEL[s.place] || ''})\n예상 ${METRIC_LABEL[S.metric]} ${fmt(v)}㎍/㎥` + (e.note ? `\n${e.note}` : '') + (cand ? `\n${cand.why.head}` : '') },
          h('div.subj', s.subject || '–'),
          h('div.pmeta', PLACE_ICON[s.place] ? h('span.place', PLACE_ICON[s.place]) : null,
            changed === 'chg' ? h('span.tag.small', '교환') : changed === 'evt' ? h('span.tag.small.ev', '행사') : null,
            cand && cand.chosen ? statusBadge(cand.status, { compact: true }) : null),
          h('div.lvbar')));
      } else {
        tr.append(h('td.bcell', { class: `k-${s.kind} ${levelClass(S.metric, v)}`, title: cand ? `${cand.why.head}\n${cand.why.detail}${cand.notes.length ? '\n' + cand.notes.join('\n') : ''}` : `예상 ${METRIC_LABEL[S.metric]} ${fmt(v)}` },
          cand ? statusBadge(cand.status, { compact: true }) : h('span.muted', '·'), cand && cand.notes.length ? h('i.wx-flag', '☂') : null));
      }
    });
    tr.append(h('td.num', reductionText(plan)));
    tb.append(tr);
  }
  tbl.append(tb);
  return h('section.card.timeline-card',
    h('div.card-head', h('h3', '학급별 하루 흐름'), h('span.muted.small', `칸 아래 색 = 예상 ${METRIC_LABEL[S.metric]} 수준, 학급 이름을 누르면 자세히`)),
    h('div.table-scroll', tbl), legendRow(),
    h('div.lv-legend', [1, 2, 3, 4].map(g => h('span', h(`i.lvsw.lv${g}`), ['', '좋음', '보통', '나쁨', '매우나쁨'][g]))),
  );
}

async function detail(day, cls) {
  const { pred, plan, oAt } = planFor(cls, day);
  const k = MI[S.metric];
  const card = h('section.card.detail', { id: 'detail' });
  card.append(h('div.card-head', h('h2', `${cls} · ${dayLabel(day)}`),
    h('div.row', ['pm25', 'pm10', 'pm1'].map(m => h('button.seg', { class: S.metric === m ? 'on' : '', onclick: () => { S.metric = m; render(); } }, METRIC_LABEL[m])),
      h('button.icon-btn', { 'aria-label': '닫기', onclick: () => { S.focusClass = null; render(); }, html: icon('x').innerHTML }))));
  // 실제 측정값(있으면)
  let measured = [];
  try {
    const r = await api(`/api/series?class=${encodeURIComponent(cls)}&date=${day}`);
    measured = r.points.map(p => [p[0], p[k + 1]]).filter(p => p[1] != null);
  } catch { /* 없음 */ }
  const slots = pred.slots;
  const x0 = slots[0].start, x1 = slots[slots.length - 1].end;
  const step = (levels) => { const pts = []; slots.forEach((s, i) => { pts.push([s.start + 0.01, levels[i][k]]); pts.push([s.end - 0.01, levels[i][k]]); }); return pts; };
  const base = step(plan.base.levels), withPlan = step(plan.final.levels);
  const outPts = []; for (let m = x0; m <= x1; m += 30) outPts.push([m, oAt(m).v[k]]);
  const series = [
    { name: '실내 예상(계획대로 환기)', color: 'var(--s1)', pts: withPlan },
    { name: '실내 예상(환기 안 함)', color: 'var(--muted)', pts: base, faint: true, width: 1.5 },
    { name: '바깥', color: 'var(--s2)', pts: outPts },
  ];
  if (measured.length) series.push({ name: '실제 측정', color: 'var(--s3)', pts: measured, width: 1.5 });
  const th = S.cfg.settings.thresholds || {};
  const refV = [th.pm1, th.pm25, th.pm10][k];
  const chosenSet = new Set(plan.chosen);
  card.append(lineChart({
    height: 270, x0, x1, unit: `${METRIC_LABEL[S.metric]} ㎍/㎥`, series,
    bands: slots.filter(s => s.kind === 'period').map(s => ({ x0: s.start, x1: s.end, label: s.subject || '', cls: s.occ ? 'b-class' : 'b-away' })),
    bandLabels: true,
    vmarks: plan.cands.filter(c => chosenSet.has(c.i)).map(c => ({ x0: c.slot.start, x1: c.slot.start + c.dur, cls: 'vm-' + c.status })),
    refs: refV ? [{ y: refV, label: `학교 기준 ${refV}` }] : [],
    xTicks: slots.filter(s => s.kind === 'period').map(s => ({ x: (s.start + s.end) / 2, label: `${s.no}` })),
    fmtX: x => { const s = slots.find(q => q.start <= x && x < q.end); return `${hm(x)} ${s ? P.slotLabel(s) : ''}`; },
    title: `${cls} 예상 실내 농도`,
  }));
  const red = plan.reduction;
  card.append(h('div.stats-row',
    h('div.stat', h('div.lbl', '권장 환기'), h('div.val', `${plan.chosen.length}회`)),
    h('div.stat', h('div.lbl', 'PM2.5 노출'), h('div.val', pctText(red[1]))),
    h('div.stat', h('div.lbl', 'PM10 노출'), h('div.val', pctText(red[2]))),
    h('div.stat', h('div.lbl', 'PM1 노출'), h('div.val', pctText(red[0])))));
  // 후보 설명
  const list = h('ol.cand-list');
  for (const c of plan.cands) {
    list.append(h('li', { class: c.chosen ? 'chosen' : '' },
      h('div.cand-head', statusBadge(c.status), h('b', `${P.slotLabel(c.slot)} ${hm(c.slot.start)}–${hm(c.slot.end)}`),
        c.chosen ? h('span.dur', `${c.status === 'away' ? '창문 열어두기 ' : ''}${Math.round(c.dur)}분`) : null),
      h('div', c.why.head), h('div.muted.small', c.why.detail),
      c.change ? h('div.small', `환기 효과(예상): PM2.5 ${signed(-c.change[1])} · PM10 ${signed(-c.change[2])} ㎍/㎥`) : null,
      c.notes.length ? h('div.small.wx', '☂ ' + c.notes.join(' · ')) : null));
  }
  card.append(h('h3', '쉬는 시간별 판단'), list);
  const tips = h('details.tips', h('summary', '환기 요령'), h('ul',
    h('li', '운동장 쪽은 아래 창문, 복도 쪽은 위 창문을 열면 맞바람이 생겨 빨리 바뀝니다.'),
    h('li', '바깥이 나쁨 이상이고 실내보다 탁할 때는 창문을 닫고 공기청정기를 강하게 — 그래도 이산화탄소 때문에 하루 몇 번은 짧게(3분) 엽니다.'),
    h('li', '체육·이동수업으로 교실이 비면, 나가기 전에 창문을 열어 두고 돌아와서 닫으면 수업 중 노출 없이 환기됩니다.')));
  card.append(tips);
  return card;
}
const pctText = r => { const v = Math.round(r * 100); return v > 0 ? `${v}% 감소` : v < 0 ? `${-v}% 증가` : '변화 없음'; };
const signed = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);

// 인쇄용 표 (화면에서는 숨김)
function printSheet(day, cls) {
  const ref = planFor(cls[0], day).pred.slots.filter(s => ['morning', 'break', 'lunch'].includes(s.kind));
  return h('section.print-only',
    h('h1', `${(S.cfg.schoolName || '')} 교실 환기 계획 — ${dayLabel(day, true)}`),
    h('table.print-table',
      h('thead', h('tr', h('th', '학급'), ref.map(s => h('th', `${P.slotShort(s)}\n${hm(s.start)}`)))),
      h('tbody', cls.map(c => {
        const { plan } = planFor(c, day);
        const by = new Map(plan.cands.map(x => [x.slot.key, x]));
        return h('tr', h('th', c), ref.map(s => { const x = by.get(s.key); return h('td', x ? (P.STATUS[x.status].label + (x.chosen ? ` ${Math.round(x.dur)}분` : '')) : ''); }));
      }))),
    h('p', '필수·권장: 창문 열기 / 짧게: 3분만 / 자제: 창문 닫고 공기청정기 / 청정기: 공기청정기 강풍'));
}

export { go };
