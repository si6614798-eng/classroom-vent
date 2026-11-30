// '오늘' 화면: 바깥 날씨·미세먼지 + 다음 쉬는 시간 환기 안내 + 오늘 전체 표
import { h, fmt, hm, nowKST, isSchoolDay, nextSchoolDay, dayLabel, relDayLabel, gradeChip, gradeOf, GRADE_TXT, icon } from '../util.js';
import { S, planFor, classes, loadHistory, statusBadge, go, loadOutdoor, render, canEdit } from '../app.js';
import * as P from '../plan.js';
import { lineChart } from '../charts.js';

const DIRS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
const windDir = d => d == null ? '' : DIRS[Math.round(((d % 360) + 360) % 360 / 45) % 8] + '풍';

export async function renderToday() {
  const n = nowKST();
  const school = isSchoolDay(n.date);
  const day = school ? n.date : nextSchoolDay(n.date);
  await loadHistory(day);
  const page = h('div.page');
  if (!classes().length) page.append(welcomeCard());
  page.append(outdoorSection(n, day));
  if (classes().length) {
    page.append(nextBreakCard(n, day));
    page.append(dayGridCard(n, day));
  }
  return page;
}

function welcomeCard() {
  return h('div.card.welcome',
    h('h2', '처음 오셨네요 — 3단계면 준비 끝'),
    h('ol.steps',
      h('li', h('b', '데이터 올리기'), ' — 학급별 시간표와 대기질(PM1·PM2.5·PM10) 파일을 [데이터] 탭에 올리세요. 엑셀·CSV 모두 됩니다.'),
      h('li', h('b', '학교 위치·인증키'), ' — [설정]에서 학교 위치와 공공데이터포털 인증키를 넣으면 기상청·에어코리아 자료가 연결됩니다.'),
      h('li', h('b', '교환수업·행사'), ' — [시간표·교환수업] 탭에서 바뀐 수업을 표시하면 환기 계획이 바로 다시 계산됩니다.')),
    h('div.row', h('a.btn.primary', { href: '#data' }, '데이터 올리러 가기'), h('a.btn', { href: '#data', onclick: () => { S.wantSample = true; } }, '예시 데이터로 먼저 둘러보기')));
}

// ------------------------------------------------------------------ 바깥 환경
function outdoorSection(n, day) {
  const o = S.outdoor || {};
  const w = o.weather, air = o.air;
  const wrap = h('section.grid-3.outdoor');
  // 날씨
  const now = w && w.now;
  const today = (w && w.daily || []).find(d => d.date === n.date);
  const wc = h('div.card.wx',
    h('div.card-head', h('h3', '지금 바깥 날씨'), h('span.src', (o.source && o.source.weather) || '')),
    now ? h('div.wx-main',
      h('div.big', fmt(now.temp, 1), h('small', '℃')),
      h('div.wx-desc',
        h('div', now.precip && now.precip !== 'none' ? h('b.wet', icon('rain'), now.precipLabel) : (now.sky || '강수 없음')),
        h('div.muted', `습도 ${fmt(now.humidity)}% · ${windDir(now.windDir)} ${fmt(now.windSpeed, 1)}m/s`),
        today ? h('div.muted', `최저 ${fmt(today.tmin)}℃ / 최고 ${fmt(today.tmax)}℃`) : null,
        h('div.tiny', now.time ? `${now.time} 기준` : '')))
      : h('p.muted', o.config && !o.config.hasLocation ? '학교 위치를 설정하면 날씨가 표시됩니다.' : '날씨 자료를 받지 못했습니다.'));
  // 미세먼지
  const an = air && air.now;
  const fc = (air && air.forecast) || [];
  const ac = h('div.card.air',
    h('div.card-head', h('h3', '바깥 미세먼지'), h('span.src', (o.source && o.source.air) || '')),
    an ? h('div.air-main',
      h('div.air-item', h('div.lbl', '초미세먼지 PM2.5'), h('div.val', fmt(an.pm25), h('small', '㎍/㎥')), gradeChip('pm25', an.pm25)),
      h('div.air-item', h('div.lbl', '미세먼지 PM10'), h('div.val', fmt(an.pm10), h('small', '㎍/㎥')), gradeChip('pm10', an.pm10)))
      : h('p.muted', '대기질 자료가 없습니다. [설정]에서 측정소를 정해 주세요.'),
    an && an.time ? h('div.tiny', `${an.time} ${air.station ? air.station + ' 측정소' : ''}`) : null,
    fc.length ? h('div.fc', fc.slice(0, 3).map(f => h('div.fc-day',
      h('span.fc-date', relDayLabel(f.date) || f.date.slice(5)),
      h('span', 'PM2.5 '), gradeChip('pm25', f.pm25 || ''), h('span', ' PM10 '), gradeChip('pm10', f.pm10 || '')))) : null);
  // 시간별
  const hc = h('div.card.hourly', h('div.card-head', h('h3', `${relDayLabel(day) || dayLabel(day)} 시간별 바깥 공기`),
    canEdit() ? h('button.icon-btn', { title: '새로 고침', 'aria-label': '새로 고침', onclick: async () => { await loadOutdoor(true); render(); }, html: icon('refresh').innerHTML }) : null));
  hc.append(hourlyChart(day));
  if (w && (w.hourly || []).length) hc.append(hourlyWeatherStrip(day));
  wrap.append(wc, ac, hc);
  const msgs = [...(o.errors || []).map(e => h('li.err', e)), ...(o.notes || []).map(e => h('li', e))];
  const sec = h('div', wrap);
  if (msgs.length) sec.append(h('ul.notices', msgs));
  return sec;
}

function hourlyChart(day) {
  const oAt = P.makeOutdoorFn(day, S.outdoor, S.history[day] || {}, S.model, nowKST());
  const pts25 = [], pts10 = [], kinds = {};
  for (let hh = 7; hh <= 18; hh++) {
    const r = oAt(hh * 60);
    pts25.push([hh * 60, r.v[1]]); pts10.push([hh * 60, r.v[2]]); kinds[hh * 60] = r.kind;
  }
  const KIND = { measured: '실측', sample: '예시', model: 'CAMS 모델', forecast: '예측', grade: '예보 등급 추정', persist: '최근 실측 유지', assumed: '가정값' };
  if (Object.values(kinds).every(k => k === 'assumed')) {
    return h('div.empty-chart', h('p.muted', '바깥 미세먼지 자료가 아직 없습니다.'),
      h('a.btn.small', { href: '#settings' }, '학교 위치·측정소 설정하기'));
  }
  return lineChart({
    height: 190, x0: 7 * 60, x1: 18 * 60, unit: '㎍/㎥',
    series: [{ name: 'PM2.5', color: 'var(--s1)', pts: pts25 }, { name: 'PM10', color: 'var(--s2)', pts: pts10 }],
    xTicks: [7, 9, 11, 13, 15, 17].map(x => ({ x: x * 60, label: `${x}시` })),
    refs: [{ y: 35, label: 'PM2.5 나쁨 기준 35' }, { y: 80, label: 'PM10 나쁨 기준 80' }],
    fmtX: x => `${hm(x)} (${KIND[kinds[x]] || ''})`,
    title: '시간별 바깥 미세먼지',
  });
}

function hourlyWeatherStrip(day) {
  const wAt = P.makeWeatherFn(day, S.outdoor, nowKST());
  const cells = [];
  for (let hh = 8; hh <= 17; hh++) {
    const r = wAt(hh * 60);
    const wet = r && ((r.precip && r.precip !== 'none') || (r.pop != null && r.pop >= 60));
    cells.push(h('div.wcell' + (wet ? '.rainy' : ''),
      h('div.t', `${hh}시`),
      h('div', r && r.temp != null ? `${Math.round(r.temp)}°` : '–'),
      h('div.p', r ? (r.precip && r.precip !== 'none' ? r.precipLabel : (r.pop != null ? `${Math.round(r.pop)}%` : '')) : '')));
  }
  return h('div.wstrip', { title: '기온 · 강수확률(또는 강수 형태)' }, cells);
}

// ------------------------------------------------------------------ 다음 쉬는 시간
function nextBreakCard(n, day) {
  const isToday = day === n.date;
  const cls = classes();
  const ref = planFor(cls[0], day);
  const slots = ref.pred.slots;
  const brk = slots.filter(s => ['morning', 'break', 'lunch'].includes(s.kind));
  let target = isToday ? brk.find(s => s.end > n.minutes) : brk[0];
  const card = h('section.card.next');
  if (!target) {
    card.append(h('h2', '오늘 수업이 모두 끝났습니다'), h('p.muted', '내일 계획은 [환기 계획]에서 볼 수 있습니다.'),
      h('a.btn', { href: '#plan', onclick: () => { S.date = nextSchoolDay(n.date); } }, '다음 수업일 계획 보기'));
    return card;
  }
  const inProgress = isToday && target.start <= n.minutes;
  const mins = Math.round(target.start - n.minutes);
  const when = !isToday ? `${dayLabel(day)} 첫 쉬는 시간` : inProgress ? '지금 쉬는 시간입니다' : `${mins >= 60 ? Math.floor(mins / 60) + '시간 ' : ''}${mins % 60}분 뒤`;
  const groups = { must: [], rec: [], brief: [], ok: [], avoid: [], purifier: [] };
  const outs = [];
  for (const c of cls) {
    const { plan } = planFor(c, day);
    const cand = plan.cands.find(x => x.slot.key === target.key);
    if (!cand) continue;
    (groups[cand.status] || groups.ok).push({ c, cand });
    outs.push(cand.outdoor);
  }
  const o = outs[0];
  const oKind = ref.oAt((target.start + target.end) / 2).kind;
  card.append(
    h('div.next-head',
      h('div', h('div.eyebrow', when), h('h2', `${P.slotLabel(target)} · ${hm(target.start)}–${hm(target.end)}`)),
      o ? h('div.next-out', h('span.muted', oKind === 'assumed' ? '바깥(자료 없음·평소 값 가정) ' : oKind === 'measured' ? '바깥(실측) ' : '바깥(예상) '), `PM2.5 ${fmt(o[1])} `, gradeChip('pm25', o[1]), ` PM10 ${fmt(o[2])} `, gradeChip('pm10', o[2])) : null));
  if (oKind === 'assumed') card.append(h('p.note.warn-note', '바깥 미세먼지 자료가 없어 평소 값을 가정해 판단했습니다. [설정 → 외부 자료 연결]에서 학교 위치와 측정소를 정하면 실제 값으로 판단합니다.'));
  const order = ['must', 'rec', 'brief', 'purifier', 'avoid', 'ok'];
  const lists = h('div.next-groups');
  for (const k of order) {
    const g = groups[k];
    if (!g.length) continue;
    lists.append(h(`div.ng.ng-${k}`,
      h('div.ng-head', statusBadge(k), h('span.muted', P.STATUS[k].desc)),
      h('div.ng-classes', g.map(({ c, cand }) => h('button.cls-pill', {
        title: cand.why.head + '\n' + cand.why.detail + (cand.notes.length ? '\n' + cand.notes.join('\n') : ''),
        onclick: () => go('plan', { date: day, cls: c }),
      }, c, cand.notes.length ? h('i.wx-flag', '☂') : null)))));
  }
  card.append(lists);
  const allNotes = [...new Set(Object.values(groups).flat().flatMap(x => x.cand.notes))];
  if (allNotes.length) card.append(h('ul.wx-notes', allNotes.map(t => h('li', t))));
  if (S.model && S.model.isPrior) card.append(h('p.note', '※ 아직 측정 데이터가 없어 일반적인 교실 패턴(가정값)으로 계산했습니다. 데이터를 올리면 우리 학교에 맞게 바뀝니다.'));
  return card;
}

// ------------------------------------------------------------------ 하루 전체 표
function dayGridCard(n, day) {
  const cls = classes();
  const ref = planFor(cls[0], day);
  const cols = ref.pred.slots.filter(s => ['morning', 'break', 'lunch'].includes(s.kind));
  const card = h('section.card');
  card.append(h('div.card-head', h('h3', `${relDayLabel(day) ? relDayLabel(day) + ' · ' : ''}${dayLabel(day)} 학급별 환기 시점`),
    h('a.link', { href: '#plan', onclick: () => { S.date = day; } }, '자세히 보기 →')));
  const tbl = h('table.grid-table');
  tbl.append(h('thead', h('tr', h('th', '학급'), cols.map(s => h('th', { class: n.date === day && s.end <= n.minutes ? 'past' : '' }, h('div', P.slotShort(s)), h('div.tiny', hm(s.start)))), h('th', '노출 변화'))));
  const tb = h('tbody');
  let sumChosen = 0;
  for (const c of cls) {
    const { plan } = planFor(c, day);
    sumChosen += plan.chosen.length;
    const byKey = new Map(plan.cands.map(x => [x.slot.key, x]));
    tb.append(h('tr',
      h('th', h('button.cls-link', { onclick: () => go('plan', { date: day, cls: c }) }, c)),
      cols.map(s => {
        const cand = byKey.get(s.key);
        return h('td', { class: n.date === day && s.end <= n.minutes ? 'past' : '', title: cand ? `${cand.why.head}\n${cand.why.detail}` : '' }, cand ? statusBadge(cand.status, { compact: true }) : '');
      }),
      h('td.num', reductionText(plan))));
  }
  tbl.append(tb);
  card.append(h('div.table-scroll', tbl), legendRow(),
    h('p.muted.small', `학급당 평균 ${(sumChosen / Math.max(1, cls.length)).toFixed(1)}회 환기 권장 · 노출 변화 = 계획대로 환기했을 때, 환기를 안 할 때보다 학생들이 마시는 미세먼지 양(PM2.5·PM10)이 얼마나 줄거나(−) 느는지(+)`));
  return card;
}

export function reductionText(plan) {
  const r = plan.reduction;
  const W = S.cfg.settings.weights || {};
  const tot = ((W.pm25 ?? 1) * r[1] + (W.pm10 ?? 1) * r[2]) / ((W.pm25 ?? 1) + (W.pm10 ?? 1));
  const v = Math.round(tot * 100);
  return v > 0 ? `−${v}%` : v < 0 ? `+${-v}%` : '0%';
}

export function legendRow() {
  return h('div.st-legend', ['must', 'rec', 'away', 'brief', 'ok', 'purifier', 'avoid'].map(k => h('span', statusBadge(k), h('small.muted', ' ' + P.STATUS[k].desc.split('.')[0]))));
}

export { GRADE_TXT, gradeOf };
