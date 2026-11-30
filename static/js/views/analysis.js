// '수업별 분석' 화면: 어떤 수업·시간대에 공기질이 나빠지는가
import { h, fmt, fmtSigned, hm, api, dayLabel, METRIC_LABEL, METRIC_KO, MI } from '../util.js';
import { S, classes, render } from '../app.js';
import * as P from '../plan.js';
import { lineChart, columnChart, divergingBar, rampColor, rampLegend } from '../charts.js';

export async function renderAnalysis() {
  const m = S.model, st = S.stats || {};
  const page = h('div.page.analysis');
  const k = MI[S.metric];
  page.append(h('div.toolbar',
    h('div.seg-group', ['pm25', 'pm10', 'pm1'].map(x => h('button.seg', { class: S.metric === x ? 'on' : '', onclick: () => { S.metric = x; render(); } }, `${METRIC_LABEL[x]} ${METRIC_KO[x]}`))),
    h('span.muted.small', m && !m.isPrior ? `${(st.coverage && Object.keys(st.coverage).length) || 0}개 학급 · ${(m.counts && m.counts.classDays) || 0}학급·일 자료로 분석` : '')));
  if (!m || m.isPrior) {
    page.append(h('div.card', h('h3', '분석할 측정 데이터가 아직 없습니다'),
      h('p', '학급별 대기질(PM1·PM2.5·PM10) 시간별 자료와 시간표를 [데이터] 탭에 올리면, 어떤 수업 뒤에 공기가 나빠지는지 자동으로 분석합니다.'),
      h('a.btn.primary', { href: '#data' }, '데이터 올리기')));
    return page;
  }
  page.append(insightTiles(m, st, k));
  page.append(subjectTable(m, st, k));
  page.append(h('div.grid-2', slotProfile(m, st, k), ioCard(m, st, k)));
  page.append(heatmap(st, k));
  page.append(await dayViewer(st, k));
  page.append(methodNote(m));
  return page;
}

function subjEntries(m, k) {
  const keys = new Set([...Object.keys(m.beta || {}), ...Object.keys(m.aft || {}), ...Object.keys(m.nxt || {})]);
  const cnt = m.counts || {};
  const raw = (S.stats && S.stats.subjectRaw) || {};
  const out = [];
  for (const s of keys) {
    if (s === '(수업 없음)') continue;
    const b = (m.beta[s] || [])[k], a = (m.aft[s] || [])[k], n = (m.nxt[s] || [])[k];
    const nCur = (cnt.cur || {})[s] || 0, nAft = (cnt.aft || {})[s] || 0;
    const place = (raw[s] && raw[s].place) || (s.startsWith('[행사]') ? 'outdoor' : P.subjectPlace(S.cfg, s));
    out.push({ s, b, a, n, nCur, nAft, place, score: (place === 'class' ? (b || 0) : 0) + (a || 0) + 0.6 * (n || 0) });
  }
  return out.sort((x, y) => y.score - x.score);
}

function insightTiles(m, st, k) {
  const subs = subjEntries(m, k).filter(x => x.nAft >= 4 || x.nCur >= 4);
  const topAft = [...subs].filter(x => x.a != null).sort((x, y) => y.a - x.a)[0];
  const topCur = [...subs].filter(x => x.place === 'class' && x.b != null).sort((x, y) => y.b - x.b)[0];
  const slotRaw = st.slotRaw || {};
  const meta = st.slotMeta || {};
  let topSlot = null;
  for (const [key, v] of Object.entries(slotRaw)) if (v[k] != null && (!topSlot || v[k] > topSlot.v)) topSlot = { key, v: v[k] };
  const slope = (m.outdoorSlope || [])[k] || 0;
  const r = (m.outdoorR || [])[k];
  const tiles = h('div.tiles');
  const tile = (label, value, sub) => h('div.tile', h('div.lbl', label), h('div.val', value), sub ? h('div.sub', sub) : null);
  if (topAft) tiles.append(tile('끝난 직후 가장 나빠지는 수업', topAft.s, `직후 쉬는 시간 ${METRIC_LABEL[S.metric]} ${fmtSigned(topAft.a)} ㎍/㎥ · 다음 수업 ${fmtSigned(topAft.n)}`));
  if (topCur) tiles.append(tile('수업 중 가장 높아지는 수업', topCur.s, `${fmtSigned(topCur.b)} ㎍/㎥ (교실 수업 평균 대비)`));
  if (topSlot) {
    const sm = meta[topSlot.key];
    const lbl = sm ? P.slotLabel({ ...sm, key: topSlot.key, no: +topSlot.key.slice(1), after: +topSlot.key.slice(1) }) : topSlot.key;
    tiles.append(tile('가장 높은 시간대', lbl, `평균 ${fmt(topSlot.v, 1)} ㎍/㎥${sm ? ` (${hm(sm.start)}–${hm(sm.end)})` : ''}`));
  }
  tiles.append(tile('바깥 공기의 영향', slope > 0 ? `바깥 +10 → 실내 +${fmt(slope * 10, 1)}` : '뚜렷하지 않음',
    r != null ? `날짜별 상관 r = ${fmt(r, 2)} · ${m.outdoorDays}학급·일` : '바깥 자료가 쌓이면 계산됩니다'));
  tiles.append(tile('환기 효과 지속', `약 ${fmt((m.tau || [])[k])}분`, '환기로 낮춘 농도가 절반 남짓으로 돌아오는 데 걸리는 시간의 척도'));
  tiles.append(tile('예측 설명력', `R² ${fmt((m.r2 || [])[k], 2)}`, `오차(표준편차) ±${fmt((m.resid || [])[k], 1)} ㎍/㎥`));
  return h('section', tiles);
}

function subjectTable(m, st, k) {
  const rows = subjEntries(m, k);
  const maxAbs = Math.max(1, ...rows.flatMap(r => [r.b, r.a, r.n].filter(v => v != null).map(Math.abs)));
  const tbl = h('table.data-table.subj');
  tbl.append(h('thead', h('tr', h('th', '수업'), h('th', '장소'), h('th.num', '횟수'),
    h('th', '수업 중'), h('th', '끝난 직후 쉬는 시간'), h('th', '다음 수업'), h('th', '환기 판단'))));
  const tb = h('tbody');
  for (const r of rows) {
    const weak = Math.max(r.nCur, r.nAft) < 4;
    const away = r.place !== 'class';
    let verdict = '';
    if ((r.a || 0) >= 3 || (r.n || 0) >= 3) verdict = '끝난 뒤 쉬는 시간에 환기';
    if (!away && (r.b || 0) >= 3) verdict = verdict ? verdict + ' · 수업 중 먼지 많음' : '수업 중 먼지 많음';
    if (away && !verdict) verdict = '교실 비는 시간 → 창문 열어 두기 좋음';
    tb.append(h('tr', { class: weak ? 'weak' : '' },
      h('th', r.s, weak ? h('span.tiny.muted', ' (자료 적음)') : null),
      h('td', P.PLACE_LABEL[r.place] || r.place),
      h('td.num', String(Math.max(r.nCur, r.nAft))),
      cellBar(r.b, maxAbs, away ? '빈 교실' : null),
      cellBar(r.a, maxAbs), cellBar(r.n, maxAbs),
      h('td.small', verdict)));
  }
  tbl.append(tb);
  return h('section.card',
    h('div.card-head', h('h3', `수업별 ${METRIC_LABEL[S.metric]} 영향`), h('span.muted.small', '같은 학급·같은 날의 평소 수준 대비 차이(㎍/㎥). 오른쪽(주황)=나빠짐, 왼쪽(파랑)=좋아짐')),
    h('div.table-scroll', tbl),
    h('p.muted.small', '※ 이동수업·체육처럼 교실을 비우는 수업은 \'수업 중\' 값이 낮게 나옵니다(빈 교실). 그런 수업은 끝난 뒤 돌아왔을 때의 값을 보세요.'));
}
function cellBar(v, maxAbs, note) {
  return h('td.bar-cell', h('div.bc', divergingBar(v, maxAbs, { width: 120, faint: !!note }), h('span.bv', v == null ? '–' : fmtSigned(v))), note ? h('div.tiny.muted', note) : null);
}

function slotProfile(m, st, k) {
  const meta = st.slotMeta || {};
  const raw = st.slotRaw || {};
  const keys = Object.keys(meta).sort((a, b) => meta[a].start - meta[b].start);
  const th = S.cfg.settings.thresholds || {};
  const ref = [th.pm1, th.pm25, th.pm10][k];
  const items = keys.map(key => {
    const sm = meta[key];
    const s = { ...sm, key, no: +key.slice(1), after: +key.slice(1) };
    return { label: P.slotShort(s), title: `${P.slotLabel(s)} ${hm(sm.start)}–${hm(sm.end)}`, value: (raw[key] || [])[k], strong: sm.kind !== 'period',
      color: sm.kind === 'period' ? 'var(--s1)' : 'var(--s1-strong)', extra: (m.alpha[key] || [])[k] != null ? `학급·날짜 효과를 뺀 시간칸 효과 ${fmtSigned(m.alpha[key][k])}` : '' };
  });
  return h('section.card',
    h('div.card-head', h('h3', `시간대별 평균 ${METRIC_LABEL[S.metric]}`)),
    columnChart(items, { height: 220, ref, refLabel: `학교 기준 ${ref}`, unit: '㎍/㎥' }),
    h('p.muted.small', '숫자는 교시, ·는 쉬는 시간, 점심·방과후(청소)는 따로 표시. 진한 막대가 쉬는 시간입니다.'));
}

function ioCard(m, st, k) {
  const od = st.outdoorDaily || {};
  const days = Object.keys(od).sort();
  const slope = (m.outdoorSlope || [])[k] || 0;
  const body = h('div');
  if (!days.length) {
    body.append(h('p.muted', '바깥(에어코리아) 시간별 자료가 쌓이면, 실내가 바깥 공기에 얼마나 따라가는지 계산합니다. [데이터 → 바깥 자료 받기]로 최근 3개월치를 한 번에 받을 수 있습니다.'));
  } else {
    const okey = k === 2 ? 'pm10' : 'pm25';
    const pts = days.map(d => [Date.parse(d + 'T00:00:00Z') / 864e5, od[d][okey] * (k === 0 ? (m.pm1Ratio || 0.7) : 1)]);
    body.append(lineChart({
      height: 180, x0: pts[0][0], x1: pts[pts.length - 1][0] + 0.001, unit: `바깥 ${k === 2 ? 'PM10' : 'PM2.5'} ㎍/㎥ (등교 시간 평균)`,
      series: [{ name: '바깥', color: 'var(--s2)', pts }],
      xTicks: pts.filter((_, i) => i % Math.ceil(pts.length / 6) === 0).map(p => ({ x: p[0], label: new Date(p[0] * 864e5).toISOString().slice(5, 10) })),
      fmtX: x => new Date(x * 864e5).toISOString().slice(0, 10), legend: false,
    }));
    body.append(h('p.small', slope > 0
      ? `바깥 농도가 10 ㎍/㎥ 오르면 교실은 평균 ${fmt(slope * 10, 1)} ㎍/㎥ 오릅니다. 바깥이 나쁜 날은 창문으로 들어오는 양도 커지므로 환기를 짧게 합니다.`
      : '아직 바깥과 실내의 관계가 뚜렷하지 않습니다.'));
  }
  return h('section.card', h('div.card-head', h('h3', '바깥 공기와의 관계')), body);
}

function heatmap(st, k) {
  const heat = st.heat || {};
  const meta = st.slotMeta || {};
  const keys = Object.keys(meta).sort((a, b) => meta[a].start - meta[b].start);
  const cls = Object.keys(heat).sort((a, b) => classes().indexOf(a) - classes().indexOf(b));
  let mn = Infinity, mx = -Infinity;
  for (const c of cls) for (const key of keys) { const v = (heat[c][key] || [])[k]; if (v != null) { mn = Math.min(mn, v); mx = Math.max(mx, v); } }
  const showNums = !!S.heatNums;
  const tbl = h('table.heat');
  tbl.append(h('thead', h('tr', h('th', '학급'), keys.map(key => { const s = { ...meta[key], key, no: +key.slice(1), after: +key.slice(1) }; return h('th', { title: P.slotLabel(s) }, P.slotShort(s)); }))));
  const tb = h('tbody');
  for (const c of cls) {
    tb.append(h('tr', h('th', c), keys.map(key => {
      const v = (heat[c][key] || [])[k];
      if (v == null) return h('td.empty', '');
      const col = rampColor((v - mn) / Math.max(1e-6, mx - mn));
      const s = { ...meta[key], key, no: +key.slice(1), after: +key.slice(1) };
      return h('td', { style: { background: col.bg, color: col.fg }, title: `${c} · ${P.slotLabel(s)}: ${fmt(v, 1)} ㎍/㎥`, tabindex: 0 }, showNums ? fmt(v) : '');
    })));
  }
  tbl.append(tb);
  return h('section.card',
    h('div.card-head', h('h3', `학급 × 시간대 평균 ${METRIC_LABEL[S.metric]}`),
      h('label.inline.small', h('input', { type: 'checkbox', checked: showNums, onchange: e => { S.heatNums = e.target.checked; render(); } }), ' 숫자 표시')),
    h('div.table-scroll', tbl), isFinite(mn) ? rampLegend(mn, mx, '㎍/㎥') : null);
}

async function dayViewer(st, k) {
  const cov = st.coverage || {};
  const cls = Object.keys(cov);
  if (!cls.length) return h('div');
  if (!S.viewCls || !cov[S.viewCls]) S.viewCls = cls[0];
  const days = cov[S.viewCls] || [];
  if (!S.viewDay || !days.includes(S.viewDay)) S.viewDay = days[days.length - 1];
  const card = h('section.card');
  card.append(h('div.card-head', h('h3', '하루 측정 그래프'),
    h('div.row',
      h('select', { onchange: e => { S.viewCls = e.target.value; render(); } }, cls.map(c => h('option', { value: c, selected: c === S.viewCls }, c))),
      h('select', { onchange: e => { S.viewDay = e.target.value; render(); } }, [...days].reverse().map(d => h('option', { value: d, selected: d === S.viewDay }, dayLabel(d, true)))))));
  let r;
  try { r = await api(`/api/series?class=${encodeURIComponent(S.viewCls)}&date=${S.viewDay}`); }
  catch (e) { card.append(h('p.err', e.message)); return card; }
  if (!r.points.length) { card.append(h('p.muted', '측정값이 없습니다.')); return card; }
  const slots = r.slots;
  const x0 = Math.min(slots[0].start, r.points[0][0]), x1 = Math.max(slots[slots.length - 1].end, r.points[r.points.length - 1][0]);
  const ser = [
    { name: 'PM1', color: 'var(--s3)', pts: r.points.map(p => [p[0], p[1]]) },
    { name: 'PM2.5', color: 'var(--s1)', pts: r.points.map(p => [p[0], p[2]]) },
    { name: 'PM10', color: 'var(--s2)', pts: r.points.map(p => [p[0], p[3]]) },
  ].filter(se => se.pts.some(p => p[1] != null));
  const od = r.outdoor || [];
  const okey = k === 2 ? 'pm10' : 'pm25';
  const oPts = od.map(o => [+o.time.slice(11, 13) * 60 - 30, o[okey]]).filter(p => p[0] >= x0 - 30 && p[0] <= x1 + 30 && p[1] != null);
  if (oPts.length) ser.push({ name: `바깥 ${k === 2 ? 'PM10' : 'PM2.5'}`, color: 'var(--s7)', pts: oPts, width: 1.5 });
  const th = S.cfg.settings.thresholds || {};
  card.append(lineChart({
    height: 280, x0, x1, unit: '㎍/㎥', series: ser,
    bands: slots.filter(s => s.kind === 'period').map(s => { const e = r.eff[s.no - 1] || {}; return { x0: s.start, x1: s.end, label: e.subject || '', cls: e.place === 'class' ? 'b-class' : 'b-away' }; }),
    bandLabels: true,
    refs: [{ y: th.pm25 || 35, label: `PM2.5 기준 ${th.pm25 || 35}` }, { y: th.pm10 || 75, label: `PM10 기준 ${th.pm10 || 75}` }],
    xTicks: slots.filter(s => s.kind === 'period').map(s => ({ x: (s.start + s.end) / 2, label: `${s.no}교시` })),
    fmtX: x => { const s = slots.find(q => q.start <= x && x < q.end); return `${hm(x)}${s ? ' · ' + P.slotLabel(s) : ''}`; },
    title: '하루 측정 그래프',
  }));
  const changed = r.eff.filter(e => e.src !== 'base');
  if (changed.length) card.append(h('p.small.muted', '이 날 바뀐 수업: ' + changed.map(e => `${e.p}교시 ${e.subject}${e.src === 'event' ? '(행사)' : '(교환)'}`).join(', ')));
  return card;
}

function methodNote(m) {
  return h('details.card.method', h('summary', '분석 방법 (자세히)'),
    h('p', '측정값을 날짜별 일과표의 교시·쉬는 시간 칸으로 나눠 평균을 낸 뒤, 다음 모형으로 각 요인의 효과를 함께 추정합니다.'),
    h('p.mono', '실내 농도 = 학급·날짜 수준 + 시간대 효과 + 수업 중 효과 + 직전 수업의 여파(쉬는 시간·다음 수업)'),
    h('ul',
      h('li', '같은 학급·같은 날 안에서 비교하므로 교실 위치나 그날 바깥 공기 차이는 걸러집니다.'),
      h('li', '횟수가 적은 수업의 효과는 0 쪽으로 줄여서 추정합니다(우연한 값에 휘둘리지 않도록).'),
      h('li', '날짜 수준은 바깥(에어코리아) 농도와 비교해, 앞으로의 날에는 예보를 반영해 예측합니다.'),
      h('li', `교환수업·행사로 바뀐 칸은 실제로 한 수업으로 계산합니다. 자료: ${m.counts.classDays}학급·일, ${m.counts.records}칸.`)));
}
