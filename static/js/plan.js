// 환기 계획 엔진 (순수 함수 – 화면과 분리, Node 에서도 시험 가능)
// 1) 날짜별 실제 시간표(기본 + 교환수업 + 행사)  2) 시간칸별 실내 농도 예측
// 3) 외부 농도·날씨와 비교해 "어느 쉬는 시간에 환기하면 노출이 가장 많이 줄어드는지" 탐욕적 최적화

export const METRICS = ['pm1', 'pm25', 'pm10'];
export const EVENT_KIND_LABEL = { outdoor: '실외 행사', away: '강당·이동 행사', indoor: '교실 내 행사', none: '수업 없음' };
export const EVENT_KIND_PLACE = { outdoor: 'outdoor', away: 'away', indoor: 'class', none: 'none' };
export const PLACE_LABEL = { class: '교실', away: '이동수업', outdoor: '실외·체육', none: '수업 없음' };
export const DEFAULT_SUBJECT_PLACES = {
  '체육': 'outdoor', '스포츠': 'outdoor', '스포츠 생활': 'outdoor', '운동과 건강': 'outdoor',
  '음악': 'away', '미술': 'away', '정보': 'away', '과학탐구실험': 'away', '과학실험': 'away',
};
const NO_CLASS = '(수업 없음)';

const toMin = s => { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? (+m[1]) * 60 + (+m[2]) : NaN; };
const isoWeekday = day => { const w = new Date(day + 'T00:00:00Z').getUTCDay(); return w === 0 ? 7 : w; };

export function bellForDate(cfg, day) {
  const name = (cfg.dayBell || {})[day];
  const presets = cfg.bellPresets || {};
  if (name && presets[name]) return presets[name];
  return cfg.bell || {};
}

export function buildSlots(bell) {
  const periods = (bell.periods || []).map(p => [toMin(p.start), toMin(p.end)])
    .filter(([s, e]) => !Number.isNaN(s) && !Number.isNaN(e) && e > s).sort((a, b) => a[0] - b[0]);
  if (!periods.length) return [];
  let dayStart = toMin(bell.dayStart || '08:00'); if (Number.isNaN(dayStart)) dayStart = periods[0][0] - 30;
  let dayEnd = toMin(bell.dayEnd || '17:00'); if (Number.isNaN(dayEnd)) dayEnd = periods[periods.length - 1][1] + 30;
  const slots = [];
  if (periods[0][0] > dayStart) slots.push({ key: 'B0', kind: 'morning', start: dayStart, end: periods[0][0], after: 0 });
  periods.forEach(([s, e], i) => {
    const no = i + 1;
    slots.push({ key: `P${no}`, kind: 'period', no, start: s, end: e });
    if (no < periods.length) {
      const ns = periods[no][0];
      if (ns > e) slots.push({ key: `B${no}`, kind: ns - e >= 30 ? 'lunch' : 'break', start: e, end: ns, after: no });
    } else if (dayEnd > e) slots.push({ key: `B${no}`, kind: 'after', start: e, end: dayEnd, after: no });
  });
  return slots;
}

export function subjectPlace(cfg, subject) {
  if (!subject) return 'none';
  const sc = (cfg.subjects || {})[subject];
  if (sc && sc.place) return sc.place;
  if (DEFAULT_SUBJECT_PLACES[subject]) return DEFAULT_SUBJECT_PLACES[subject];
  for (const [k, v] of Object.entries(DEFAULT_SUBJECT_PLACES)) if (subject.startsWith(k) && subject.length <= k.length + 3) return v;
  return 'class';
}

export function eventApplies(ev, cls) {
  for (const t of ev.classes || ['*']) {
    if (t === '*' || t === cls) return true;
    const m = /^(\d)\s*(?:학년|-\*|G)$/.exec(String(t));
    if (m && cls.startsWith(m[1] + '-')) return true;
  }
  return false;
}

export function effectiveDay(cfg, cls, day, nperiods) {
  const wd = isoWeekday(day);
  const base = ((cfg.timetable || {})[cls] || {})[String(wd)] || [];
  const out = [];
  for (let p = 1; p <= nperiods; p++) out.push({ p, subject: base[p - 1] || '', src: 'base' });
  for (const ev of cfg.events || []) {
    if (ev.date !== day || !eventApplies(ev, cls)) continue;
    for (const p of ev.periods || []) if (p >= 1 && p <= nperiods)
      out[p - 1] = { p, subject: ev.name || '행사', src: 'event', eventKind: ev.kind || 'indoor', eventId: ev.id, event: ev };
  }
  for (const ov of cfg.overrides || []) {
    if (ov.date === day && ov.class === cls) {
      const p = +ov.period;
      if (p >= 1 && p <= nperiods) out[p - 1] = { p, subject: ov.subject || '', src: 'override', note: ov.note || '', ovId: ov.id, ov };
    }
  }
  for (const e of out) {
    if (e.src === 'event') { e.place = EVENT_KIND_PLACE[e.eventKind] || 'class'; e.key = '[행사] ' + (EVENT_KIND_LABEL[e.eventKind] || '행사'); }
    else { e.place = subjectPlace(cfg, e.subject); e.key = e.subject || NO_CLASS; }
  }
  return out;
}

export function dayInfo(cfg, cls, day) {
  const bell = bellForDate(cfg, day);
  const slots = buildSlots(bell);
  const nper = slots.filter(s => s.kind === 'period').length;
  const eff = effectiveDay(cfg, cls, day, nper);
  return { bell, slots, eff, nper, bellName: (cfg.dayBell || {})[day] || '기본' };
}

// ------------------------------------------------------------------ 외부 농도·날씨 (시각별 조회 함수)
const GRADE_REP = { // 예보 등급 → 대표 농도 (PM2.5, PM10)
  '좋음': [9, 20], '보통': [21, 42], '나쁨': [48, 100], '매우나쁨': [90, 180],
};
const pad2 = n => String(n).padStart(2, '0');
const addDays = (day, n) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function hourKey(day, h) { // h: 0..24
  if (h >= 24) return `${addDays(day, 1)} 00:00`;
  return `${day} ${pad2(h)}:00`;
}

/**
 * outdoor: /api/outdoor 결과,  history: {'YYYY-MM-DD HH:00': {pm10, pm25, src}} (저장된 과거 자료)
 * now: {date, minutes}  → 반환: fn(minute) => {v:[pm1,pm25,pm10], kind, label}
 */
export function makeOutdoorFn(day, outdoor, history, model, now) {
  const map = new Map(); // key → {pm10, pm25, kind}
  for (const [k, v] of Object.entries(history || {})) if (v && (v.pm25 != null || v.pm10 != null))
    map.set(k, { pm10: v.pm10, pm25: v.pm25, kind: v.src === 'sample' ? 'sample' : 'measured' });
  const air = outdoor && outdoor.air;
  for (const r of (air && air.hourly) || []) {
    if (r.pm25 == null && r.pm10 == null) continue;
    const kind = r.kind === 'measured' ? 'measured' : r.kind === 'model' ? 'model' : 'forecast';
    const prev = map.get(r.time);
    if (!prev || (prev.kind !== 'measured' && kind === 'measured') || prev.kind === 'sample') map.set(r.time, { pm10: r.pm10, pm25: r.pm25, kind });
  }
  let latest = null; // 가장 최근 실측
  for (const [k, v] of map) if (v.kind === 'measured' && (!latest || k > latest.k)) latest = { k, ...v };
  const fc = ((air && air.forecast) || []).find(f => f.date === day);
  const ratio = (model && model.pm1Ratio) || 0.72;
  const om = (model && model.outdoorMean) || [];
  const fallback = [om[1] != null ? om[1] : 15, om[2] != null ? om[2] : 32];

  return function at(minute) {
    const hEnd = Math.min(24, Math.ceil(Math.max(minute, 1) / 60)); // 에어코리아: 끝 시각 기준
    const hNear = Math.min(24, Math.round(minute / 60));
    let rec = map.get(hourKey(day, hEnd)) || map.get(hourKey(day, hNear));
    let kind = rec ? rec.kind : null;
    let pm25 = rec ? rec.pm25 : null, pm10 = rec ? rec.pm10 : null;
    if (pm25 == null || pm10 == null) {
      let g25 = null, g10 = null;
      if (fc) {
        const r25 = GRADE_REP[(fc.pm25 || '').trim()], r10 = GRADE_REP[(fc.pm10 || '').trim()];
        g25 = r25 ? r25[0] : (r10 ? r10[0] : null);
        g10 = r10 ? r10[1] : (r25 ? r25[1] : null);
      }
      let w = 0; // 최근 실측의 지속(가까운 시간일수록 크게)
      if (latest && now) {
        const lt = latest.k; const lday = lt.slice(0, 10); const lh = +lt.slice(11, 13);
        const dh = (day === lday ? (minute / 60 - lh) : (day > lday ? 24 * daysBetween(lday, day) + minute / 60 - lh : -1));
        if (dh >= -1) w = Math.exp(-Math.max(0, dh) / 6);
      }
      const blend = (lv, gv, fb) => {
        if (lv != null && gv != null) return w * lv + (1 - w) * gv;
        if (gv != null) return gv;
        if (lv != null) return lv;
        return fb;
      };
      if (pm25 == null) pm25 = blend(latest && latest.pm25, g25, fallback[0]);
      if (pm10 == null) pm10 = blend(latest && latest.pm10, g10, fallback[1]);
      kind = fc ? 'grade' : (latest ? 'persist' : 'assumed');
    }
    return { v: [pm25 * ratio, pm25, pm10], kind };
  };
}
function daysBetween(a, b) { return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400e3); }

export function makeWeatherFn(day, outdoor, now) {
  const w = outdoor && outdoor.weather;
  const hourly = new Map();
  for (const r of (w && w.hourly) || []) hourly.set(r.time.slice(0, 13), r);
  return function at(minute) {
    const hh = Math.min(23, Math.round(minute / 60));
    let r = hourly.get(`${day} ${pad2(hh)}`);
    if (w && w.now && now && day === now.date && Math.abs(minute - now.minutes) < 90) r = { ...(r || {}), ...w.now };
    return r || null;
  };
}

// ------------------------------------------------------------------ 예측
function eff3(dict, key) { return dict && dict[key] ? dict[key] : null; }
function pick(arr, k) { return arr && arr[k] != null ? arr[k] : null; }

export function predictDay(model, cfg, cls, day, outdoorAt) {
  const info = dayInfo(cfg, cls, day);
  const pe = model.placeEffects || {};
  const lvl = (model.classLevel || {})[cls];
  // 등교 시간(9~17시) 외부 평균 → 날짜 수준
  const om = [0, 0, 0]; let n = 0;
  for (let m = 9 * 60; m <= 17 * 60; m += 60) { const o = outdoorAt(m).v; om[0] += o[0]; om[1] += o[1]; om[2] += o[2]; n++; }
  for (let k = 0; k < 3; k++) om[k] /= n;
  const slots = info.slots.map(s => {
    const e = s.kind === 'period' ? info.eff[s.no - 1] : null;
    const prevE = s.kind === 'period' ? (s.no >= 2 ? info.eff[s.no - 2] : null) : (s.after >= 1 ? info.eff[s.after - 1] : null);
    let occ = 1;
    if (s.kind === 'period') occ = e.place === 'class' ? 1 : 0;
    else if (s.kind === 'after') occ = 0.4;
    else if (s.kind === 'morning') occ = 0.7;
    const pred = [0, 1, 2].map(k => {
      const slope = pick(model.outdoorSlope, k) || 0;
      let base = lvl && lvl[k] != null ? lvl[k] : pick(model.globalLevel, k);
      if (base == null) base = [10, 14, 28][k];
      base += slope * om[k];
      let a = pick(eff3(model.alpha, s.key), k);
      if (a == null) a = pick(eff3(model.alphaByKind, s.kind), k) || 0;
      let b = 0;
      if (e) {
        const bv = pick(eff3(model.beta, e.key), k);
        b = bv != null ? bv : (pick(eff3(pe.cur, e.place), k) || 0);
        if (e.place === 'class' && bv == null && model.isPrior) b = 0;
      }
      let c = 0;
      if (prevE) {
        const fam = s.kind === 'period' ? 'nxt' : 'aft';
        const cv = pick(eff3(model[fam], prevE.key), k);
        c = cv != null ? cv : (pick(eff3(pe[fam], prevE.place), k) || 0);
      }
      return Math.max(0.5, base + a + b + c);
    });
    return { ...s, subject: e ? e.subject : '', place: e ? e.place : null, src: e ? e.src : null, entry: e, prev: prevE, occ, pred };
  });
  return { ...info, slots, outdoorMean: om };
}

// ------------------------------------------------------------------ 환기 계획 (노출량 최소화)
export const STATUS = {
  must: { label: '필수', desc: '기준 초과가 예상됩니다. 꼭 환기하세요.' },
  rec: { label: '권장', desc: '이때 환기하세요 — 효과가 큰 시간부터 골랐습니다.' },
  brief: { label: '짧게', desc: '바깥 공기가 나쁘지만 최소 환기(3분)는 하세요.' },
  ok: { label: '선택', desc: '열어도 괜찮지만 미세먼지 감소 효과는 작습니다.' },
  avoid: { label: '자제', desc: "바깥이 '나쁨' 이상이고 실내보다 탁해 창문을 닫는 편이 낫습니다." },
  purifier: { label: '청정기', desc: '실내가 기준을 넘지만 외부가 더 나쁩니다. 창문은 닫고 공기청정기를 강하게.' },
  away: { label: '비울 때', desc: '교실이 비는 시간 — 나가기 전에 창문을 열어 두세요.' },
};

// 바깥 공기가 환경부 예보 등급 '나쁨' 이상인지 (PM2.5 36↑ 또는 PM10 81↑)
export const outdoorBad = o => o != null && ((o[1] != null && o[1] > 35) || (o[2] != null && o[2] > 80));

/**
 * day: predictDay 결과, outdoorAt/weatherAt: 시각별 조회 함수, st: settings, model
 */
export function planVentilation(day, outdoorAt, weatherAt, st, model) {
  const slots = day.slots;
  const ach = +st.ach || 6;
  const tau = (model.tau || [40, 40, 30]).map(t => Math.max(10, +t || 40));
  const th = st.thresholds || { pm1: 25, pm25: 35, pm10: 75 };
  const ref = [th.pm1 || 25, th.pm25 || 35, th.pm10 || 75];
  const wts = st.weights || { pm1: 0.5, pm25: 1, pm10: 1 };
  const W = [wts.pm1 ?? 0.5, wts.pm25 ?? 1, wts.pm10 ?? 1];
  const K = Math.max(0, Math.round(+st.ventPerDay || 3));
  const minK = Math.max(0, Math.round(+st.minVentPerDay || 0));

  // 후보 만들기
  const cands = [];
  slots.forEach((s, i) => {
    let dur = null, type = 'break';
    if (s.kind === 'morning') dur = Math.min(+st.morningVentMin || 10, s.end - s.start);
    else if (s.kind === 'break') dur = Math.min(+st.breakVentMin || 10, s.end - s.start);
    else if (s.kind === 'lunch') dur = Math.min(+st.lunchVentMin || 20, s.end - s.start);
    else if (s.kind === 'period' && s.occ === 0 && s.place !== 'none' && st.awayVent !== false) { dur = Math.min(40, s.end - s.start); type = 'away'; }
    if (dur == null || dur <= 0) return;
    const mid = s.start + dur / 2;
    const wx = weatherAt ? weatherAt(mid) : null;
    const notes = [];
    let factor = 1;
    if (wx) {
      const wet = wx.precip && wx.precip !== 'none';
      if (wet || (wx.pop != null && wx.pop >= 60)) { factor *= 0.5; notes.push(wet ? `${wx.precipLabel || '비'} — 들이치지 않는 쪽 창문만` : `강수확률 ${Math.round(wx.pop)}% — 비 들이침 주의`); }
      if (wx.temp != null && wx.temp <= (st.coldTemp ?? 0)) { dur = Math.min(dur, 5); notes.push(`기온 ${Math.round(wx.temp)}℃ — 짧고 강하게(맞통풍 5분)`); }
      else if (wx.temp != null && wx.temp >= (st.hotTemp ?? 33)) { dur = Math.min(dur, 5); notes.push(`기온 ${Math.round(wx.temp)}℃ — 냉방 중이면 짧게`); }
      if (wx.windSpeed != null && wx.windSpeed >= (st.windStrong ?? 9)) { factor *= 0.8; notes.push(`바람 ${wx.windSpeed}m/s — 창문 조금만`); }
    }
    const o = outdoorAt(mid);
    const eta = (1 - Math.exp(-ach * dur / 60)) * factor;
    cands.push({ i, slot: s, dur, type, eta, mid, end: s.start + dur, outdoor: o.v, outdoorKind: o.kind, weather: wx, notes });
  });
  const candByI = new Map(cands.map(c => [c.i, c]));

  function simulate(chosen, etaOverride = {}) {
    const events = []; // {t, amt[k]}
    const E = [0, 0, 0];
    const levels = [];
    const changes = new Map();
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const mid = (s.start + s.end) / 2;
      const lv = [0, 1, 2].map(k => {
        let carry = 0;
        for (const ev of events) if (ev.t <= mid) carry += ev.amt[k] * Math.exp(-(mid - ev.t) / tau[k]);
        return Math.max(0.3, s.pred[k] - carry);
      });
      let avg = lv;
      if (chosen.has(i)) {
        const c = candByI.get(i);
        const eta = etaOverride[i] != null ? etaOverride[i] : c.eta;
        const startLv = [0, 1, 2].map(k => { // 환기 시작 시점의 농도
          let carry = 0;
          for (const ev of events) if (ev.t <= s.start) carry += ev.amt[k] * Math.exp(-(s.start - ev.t) / tau[k]);
          return Math.max(0.3, s.pred[k] - carry);
        });
        const amt = [0, 1, 2].map(k => eta * (startLv[k] - c.outdoor[k]));
        events.push({ t: c.end, amt });
        changes.set(i, { amt, startLv });
        const len = s.end - s.start;
        const wgt = (c.dur / 2 + Math.max(0, len - c.dur)) / len;
        avg = lv.map((v, k) => Math.max(0.3, v - amt[k] * wgt));
      }
      levels.push(avg);
      for (let k = 0; k < 3; k++) E[k] += s.occ * (s.end - s.start) * avg[k];
    }
    const J = E.reduce((acc, e, k) => acc + W[k] * e / ref[k], 0);
    return { E, J, levels, changes };
  }

  const base = simulate(new Set());
  const exceeds = c => {
    const p = c.slot.pred;
    return p[1] >= ref[1] || p[2] >= ref[2] || (W[0] > 0 && p[0] >= ref[0]);
  };
  const chosen = new Set();
  const reason = new Map();
  let cur = base;
  // ① 기준 초과 + 외부가 더 깨끗 → 필수
  const mustList = cands.filter(c => exceeds(c) && c.type !== 'away')
    .map(c => ({ c, gain: cur.J - simulate(new Set([c.i])).J })).filter(x => x.gain > 1e-6).sort((a, b) => b.gain - a.gain);
  for (const { c } of mustList) { chosen.add(c.i); reason.set(c.i, 'must'); }
  cur = simulate(chosen);
  // ② 남은 횟수는 효과가 큰 순서로 (탐욕적)
  while (chosen.size < K) {
    let best = null;
    for (const c of cands) {
      if (chosen.has(c.i)) continue;
      const trial = new Set(chosen); trial.add(c.i);
      const gain = cur.J - simulate(trial).J;
      if (gain > 1e-4 && (!best || gain > best.gain)) best = { c, gain };
    }
    if (!best) break;
    chosen.add(best.c.i); reason.set(best.c.i, best.c.type === 'away' ? 'away' : 'rec');
    cur = simulate(chosen);
  }
  // ③ 최소 환기 횟수(이산화탄소 등)
  //    바깥이 '좋음·보통'이면 평소 시간만큼, '나쁨' 이상이면 3분만 짧게. 바깥이 괜찮은 시간부터 고름.
  const briefEta = {};
  const fresh = new Set();
  const eta3 = 1 - Math.exp(-ach * 3 / 60);
  const nonAwayChosen = () => [...chosen].filter(i => candByI.get(i).type !== 'away').length;
  while (nonAwayChosen() < minK) {
    let best = null;
    for (const c of cands) {
      if (chosen.has(c.i) || c.type === 'away') continue;
      const bad = outdoorBad(c.outdoor);
      const eta = bad ? eta3 : c.eta;
      const trial = new Set(chosen); trial.add(c.i);
      const J = simulate(trial, { ...briefEta, [c.i]: eta }).J;
      const score = J + (bad ? 1e6 : 0);
      if (!best || score < best.score) best = { c, eta, bad, score };
    }
    if (!best) break;
    chosen.add(best.c.i); briefEta[best.c.i] = best.eta;
    if (best.bad) reason.set(best.c.i, 'brief');
    else { reason.set(best.c.i, 'rec'); fresh.add(best.c.i); }
  }
  const final = simulate(chosen, briefEta);

  // 후보별 상태·설명
  for (const c of cands) {
    const alone = base.J - simulate(new Set([c.i])).J;
    c.gain = alone;
    const ch = final.changes.get(c.i);
    c.change = ch ? ch.amt : null;
    c.levelAtStart = ch ? ch.startLv : c.slot.pred;
    c.flag = null;
    if (reason.has(c.i)) { c.status = reason.get(c.i); if (fresh.has(c.i)) c.flag = 'fresh'; }
    else if (exceeds(c) && alone <= 0) c.status = 'purifier';
    else if (alone <= -1e-4 && outdoorBad(c.outdoor)) c.status = 'avoid';
    else { c.status = 'ok'; if (alone <= -1e-4) c.flag = 'cleanInside'; }
    if (c.status === 'brief') c.dur = 3;
    c.chosen = chosen.has(c.i);
    const gap = [0, 1, 2].map(k => c.levelAtStart[k] - c.outdoor[k]);
    c.gap = gap;
    c.why = explain(c, ref);
  }
  const red = [0, 1, 2].map(k => base.E[k] > 0 ? (base.E[k] - final.E[k]) / base.E[k] : 0);
  return { cands, chosen: [...chosen].sort((a, b) => a - b), base, final, reduction: red, ref };
}

function explain(c, ref) {
  const L = c.levelAtStart, O = c.outdoor;
  const parts = [];
  parts.push(`실내 예상 PM2.5 ${L[1].toFixed(0)} · PM10 ${L[2].toFixed(0)}`);
  parts.push(`외부 PM2.5 ${O[1].toFixed(0)} · PM10 ${O[2].toFixed(0)}`);
  let head;
  switch (c.status) {
    case 'must': head = `기준(PM2.5 ${ref[1]}, PM10 ${ref[2]}) 초과 예상 — 외부가 더 깨끗해 환기 효과가 큼`; break;
    case 'rec': head = c.flag === 'fresh'
      ? '바깥 공기가 괜찮아 평소처럼 환기(이산화탄소·냄새 관리) — 미세먼지 감소 효과는 작음'
      : '외부 공기가 더 깨끗하고, 이후 수업까지 효과가 이어지는 시점'; break;
    case 'away': head = '교실이 비는 동안 창문을 열어 두면 학생 노출 없이 환기됨'; break;
    case 'brief': head = "바깥 공기가 '나쁨' 이상이지만 이산화탄소 관리를 위해 최소 환기(3분)"; break;
    case 'purifier': head = '실내가 높지만 외부가 더 나쁨 — 창문 닫고 공기청정기 강풍'; break;
    case 'avoid': head = "바깥 공기가 '나쁨' 이상이고 실내보다 탁함 — 환기 자제"; break;
    default: head = c.flag === 'cleanInside'
      ? '지금은 실내가 바깥보다 깨끗해 미세먼지 이득은 없지만, 바깥도 괜찮아 열어도 무방'
      : '환기해도 되지만 효과는 작음';
  }
  return { head, detail: parts.join(' / ') };
}

export function slotLabel(s) {
  if (s.kind === 'period') return `${s.no}교시`;
  if (s.kind === 'morning') return '아침(조회 전)';
  if (s.kind === 'lunch') return '점심시간';
  if (s.kind === 'after') return '종례·청소';
  return `${s.after}–${s.after + 1}교시 사이`;
}
export function slotShort(s) {
  if (s.kind === 'period') return `${s.no}`;
  if (s.kind === 'morning') return '아침';
  if (s.kind === 'lunch') return '점심';
  if (s.kind === 'after') return '방과후';
  return `${s.after}·${s.after + 1}`;
}
