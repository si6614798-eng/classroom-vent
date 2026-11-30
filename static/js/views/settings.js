// '설정' 화면: 학교·일과표, 환기 기준, 외부 자료(기상청·에어코리아), 비밀번호, 외부 접속
import { h, clear, api, post, toast, modal, icon, toMin, hm } from '../util.js';
import { S, afterEdit, requireEdit, render, loadOutdoor, canEdit } from '../app.js';
import * as P from '../plan.js';

export async function renderSettings() {
  const page = h('div.page.settings');
  if (!canEdit()) page.append(h('div.card.notice', '보기 전용입니다. 바꾸려면 위쪽 [보기 전용]을 눌러 로그인하세요.'));
  page.append(schoolCard(), bellCard(), outdoorCard(), ventCard(), passwordCard(), tunnelCard(), backupCard());
  return page;
}

const num = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
async function savePatch(patch, msg = '저장했습니다.') {
  if (!requireEdit()) return false;
  try { await post('/api/config', { patch }); toast(msg, 'ok'); await afterEdit({ outdoor: !!patch.settings }); return true; }
  catch (e) { toast(e.message, 'err', 6000); return false; }
}

function schoolCard() {
  const name = h('input', { value: S.cfg.schoolName || '', maxlength: 40, placeholder: '예: ○○고등학교' });
  return h('section.card', h('div.card-head', h('h3', '학교')),
    h('div.form-row', h('label.field', h('span', '학교 이름(화면 위에 표시)'), name),
      h('button.btn.primary', { onclick: () => savePatch({ schoolName: name.value.trim() }) }, '저장')));
}

// ------------------------------------------------------------------ 일과표
function bellCard() {
  const presets = S.cfg.bellPresets || {};
  const which = S.bellEdit || '__base';
  const src = which === '__base' ? S.cfg.bell : presets[which];
  const draft = JSON.parse(JSON.stringify(src || { dayStart: '08:00', dayEnd: '16:50', periods: [] }));
  const card = h('section.card');
  const body = h('div');
  const renderBody = () => {
    clear(body);
    const rows = draft.periods.map((p, i) => h('tr',
      h('th', `${i + 1}교시`),
      h('td', h('input', { type: 'time', value: p.start, onchange: e => { p.start = e.target.value; renderBody(); } })),
      h('td', h('input', { type: 'time', value: p.end, onchange: e => { p.end = e.target.value; renderBody(); } })),
      h('td.small.muted', gapText(draft.periods, i, draft)),
      h('td', h('button.icon-btn.danger', { 'aria-label': `${i + 1}교시 지우기`, onclick: () => { draft.periods.splice(i, 1); renderBody(); }, html: icon('trash').innerHTML }))));
    body.append(
      h('div.form-row',
        h('label.field', h('span', '등교(아침 시간 시작)'), h('input', { type: 'time', value: draft.dayStart, onchange: e => { draft.dayStart = e.target.value; renderBody(); } })),
        h('label.field', h('span', '하교(청소 끝)'), h('input', { type: 'time', value: draft.dayEnd, onchange: e => { draft.dayEnd = e.target.value; renderBody(); } }))),
      h('table.data-table.bell', h('thead', h('tr', h('th', ''), h('th', '시작'), h('th', '끝'), h('th', '다음까지'), h('th', ''))), h('tbody', rows)),
      h('div.row',
        h('button.btn.small', { onclick: () => {
          const last = draft.periods[draft.periods.length - 1];
          const s = last ? toMin(last.end) + 10 : 8 * 60 + 40;
          draft.periods.push({ start: hm(s), end: hm(s + 50) }); renderBody();
        } }, icon('plus'), '교시 추가'),
        h('span.grow'),
        which !== '__base' ? h('button.btn.danger.small', { onclick: async () => {
          const np = { ...presets }; delete np[which]; S.bellEdit = '__base'; await savePatch({ bellPresets: np }, '일과표를 지웠습니다.');
        } }, '이 일과표 지우기') : null,
        h('button.btn.primary', { onclick: async () => {
          if (which === '__base') await savePatch({ bell: draft }, '기본 일과표를 저장했습니다.');
          else await savePatch({ bellPresets: { ...presets, [which]: draft } }, `'${which}' 일과표를 저장했습니다.`);
        } }, '저장')));
  };
  renderBody();
  card.append(h('div.card-head', h('h3', '일과표 (교시 시각)'),
    h('div.row',
      h('select', { onchange: e => { S.bellEdit = e.target.value; render(); } },
        h('option', { value: '__base', selected: which === '__base' }, '기본 일과표'),
        Object.keys(presets).map(n => h('option', { value: n, selected: which === n }, n))),
      h('button.btn.small', { onclick: () => {
        if (!requireEdit()) return;
        const nm = h('input', { placeholder: '예: 시험일, 단축수업(45분)' });
        modal('새 일과표', h('label.field', h('span', '이름'), nm), [{ label: '취소' }, { label: '만들기', primary: true, onClick: async () => {
          const n = nm.value.trim(); if (!n) return false;
          await savePatch({ bellPresets: { ...presets, [n]: JSON.parse(JSON.stringify(S.cfg.bell)) } }, '만들었습니다. 시각을 고친 뒤 저장하세요.');
          S.bellEdit = n; render();
        } }]);
      } }, icon('plus'), '새 일과표'))),
    h('p.muted.small', '쉬는 시간이 30분 이상이면 점심시간으로 봅니다. 날짜별로 다른 일과표(단축수업·시험)는 [시간표·교환수업]의 요일 머리에서 고릅니다.'),
    body);
  return card;
}
function gapText(periods, i, draft) {
  const p = periods[i];
  const next = periods[i + 1];
  if (!next) return draft.dayEnd ? `종례·청소 ~${draft.dayEnd}` : '';
  const g = toMin(next.start) - toMin(p.end);
  if (!(g >= 0)) return '시각 확인 필요';
  return g >= 30 ? `점심 ${g}분` : `쉬는 시간 ${g}분`;
}

// ------------------------------------------------------------------ 바깥 자료
function outdoorCard() {
  const st = S.cfg.settings || {};
  const loc = st.location || {};
  const lists = S.state.lists;
  const key = h('input', { type: 'password', placeholder: S.cfg.hasApiKey ? '저장됨 (바꾸려면 새로 붙여넣기)' : '공공데이터포털 일반 인증키(Decoding 또는 Encoding)', autocomplete: 'off' });
  const lat = h('input', { value: loc.lat ?? '', placeholder: '예: 37.5665', inputmode: 'decimal' });
  const lon = h('input', { value: loc.lon ?? '', placeholder: '예: 126.9780', inputmode: 'decimal' });
  const grid = h('span.muted.small', loc.nx != null ? `기상청 격자 ${loc.nx}, ${loc.ny}` : '');
  const sido = h('select', h('option', { value: '' }, '시·도 선택'), lists.sido.map(s => h('option', { value: s, selected: st.sido === s }, s)));
  const station = h('input', { value: st.station || '', placeholder: '측정소 이름 (예: 종로구)', list: 'station-list' });
  const stList = h('datalist#station-list');
  const region = h('select', h('option', { value: '' }, '예보 권역 선택'), lists.regions.map(s => h('option', { value: s, selected: st.forecastRegion === s }, s)));
  sido.addEventListener('change', () => { if (!region.value && lists.sidoRegion[sido.value]) region.value = lists.sidoRegion[sido.value]; });
  const useOm = h('input', { type: 'checkbox', checked: st.useOpenMeteo !== false });
  const result = h('div.test-result');
  const geo = h('button.btn.small', { onclick: () => {
    if (!navigator.geolocation) { toast('이 브라우저는 위치를 지원하지 않습니다.', 'warn'); return; }
    navigator.geolocation.getCurrentPosition(p => { lat.value = p.coords.latitude.toFixed(5); lon.value = p.coords.longitude.toFixed(5); toast('현재 위치를 넣었습니다. 학교에서 눌렀는지 확인하고 저장하세요.'); },
      () => toast('위치를 가져오지 못했습니다. 지도에서 학교 좌표를 찾아 직접 넣어 주세요.', 'warn'), { timeout: 10000 });
  } }, icon('pin'), '현재 위치 넣기');
  const loadStations = h('button.btn.small', { onclick: async () => {
    if (!sido.value) { toast('시·도를 먼저 고르세요.', 'warn'); return; }
    try { const r = await api(`/api/stations?sido=${encodeURIComponent(sido.value)}`); clear(stList, r.stations.map(s => h('option', { value: s }))); toast(`${sido.value} 측정소 ${r.stations.length}곳 — 입력칸에서 고르세요.`); station.focus(); }
    catch (e) { toast(e.message, 'err', 6000); }
  } }, '측정소 목록');
  const save = async () => {
    if (!requireEdit()) return;
    if (key.value.trim()) {
      try { await post('/api/secrets', { apiKey: key.value.trim() }); key.value = ''; } catch (e) { toast(e.message, 'err'); return; }
    }
    await savePatch({ settings: { location: { lat: lat.value.trim() || null, lon: lon.value.trim() || null }, sido: sido.value, station: station.value.trim(), forecastRegion: region.value, useOpenMeteo: useOm.checked } }, '외부 자료 설정을 저장했습니다.');
  };
  const test = async () => {
    if (!requireEdit()) return;
    clear(result, h('div.spinner'));
    try {
      const r = await post('/api/outdoor/test');
      if (r.error) { clear(result, h('p.err', r.error)); return; }
      clear(result, ['kma', 'air', 'forecast'].filter(k => r[k]).map(k => h('p', { class: r[k].ok ? 'ok' : 'err' }, (r[k].ok ? '✓ ' : '✕ ') + r[k].msg)));
      await loadOutdoor(true);
    } catch (e) { clear(result, h('p.err', e.message)); }
  };
  return h('section.card',
    h('div.card-head', h('h3', '외부 자료 연결 (기상청 · 에어코리아)')),
    h('h4', '① 공공데이터포털 인증키'),
    h('div.form-row', h('label.field.grow', h('span', '인증키 (기상청·에어코리아 공용)'), key,
      h('small.muted', S.cfg.hasApiKey ? '✓ 저장되어 있습니다. 화면에는 다시 표시되지 않습니다.' : '아래 [인증키 받는 법]을 보세요. 키가 없어도 위치만 넣으면 Open-Meteo 예측값으로 임시 표시됩니다.'))),
    h('h4', '② 학교 위치 (날씨 예보 격자)'),
    h('div.form-row', h('label.field', h('span', '위도'), lat), h('label.field', h('span', '경도'), lon), geo, grid),
    h('h4', '③ 대기질 측정소 · 예보 권역'),
    h('div.form-row',
      h('label.field', h('span', '시·도'), sido),
      h('div.field', h('span', '에어코리아 측정소'), h('div.row', station, loadStations), stList),
      h('label.field', h('span', '대기질 예보 권역'), region)),
    h('label.check-field', useOm, '키가 없거나 오류일 때 Open-Meteo 예측값을 임시로 사용'),
    h('div.row', h('button.btn.primary', { onclick: save }, '저장'), h('button.btn', { onclick: test }, '연결 시험'), h('span.grow')),
    result,
    h('details.guide', h('summary', '인증키 받는 법 (무료, 5분)'),
      h('ol',
        h('li', '공공데이터포털(data.go.kr)에 회원가입·로그인합니다.'),
        h('li', '"기상청_단기예보 ((구)_동네예보) 조회서비스"를 찾아 [활용신청]을 누릅니다 (개발계정, 자동 승인).'),
        h('li', '"한국환경공단_에어코리아_대기오염정보"도 같은 방법으로 [활용신청]합니다.'),
        h('li', '마이페이지 → 개발계정 → 아무 신청 건을 열어 "일반 인증키(Decoding)"를 복사해 위 칸에 붙여넣고 저장합니다. (두 서비스가 같은 키를 씁니다)'),
        h('li', '발급 직후에는 1~2시간 동안 "등록되지 않은 인증키" 오류가 날 수 있습니다. 그동안에는 Open-Meteo 예측값이 임시로 쓰입니다.')),
      h('p.small.muted', '학교 좌표는 네이버·카카오 지도에서 학교를 찾아 좌표를 복사하거나, 학교에서 [현재 위치 넣기]를 누르면 됩니다. 측정소는 학교와 가장 가까운 에어코리아 측정소(보통 동 이름)를 고르세요.')));
}

// ------------------------------------------------------------------ 환기 기준
function ventCard() {
  const st = S.cfg.settings || {};
  const th = st.thresholds || {}, w = st.weights || {};
  const f = {};
  const inp = (k, v, attrs = {}) => (f[k] = h('input', { type: 'number', value: v, step: 'any', ...attrs }));
  return h('section.card',
    h('div.card-head', h('h3', '환기 판단 기준')),
    h('div.form-grid',
      h('label.field', h('span', 'PM2.5 기준 (㎍/㎥)'), inp('pm25', th.pm25 ?? 35), h('small.muted', '학교보건법 시행규칙 교사 기준 35')),
      h('label.field', h('span', 'PM10 기준 (㎍/㎥)'), inp('pm10', th.pm10 ?? 75), h('small.muted', '학교보건법 시행규칙 교사 기준 75')),
      h('label.field', h('span', 'PM1 참고값 (㎍/㎥)'), inp('pm1', th.pm1 ?? 25), h('small.muted', 'PM1은 법정 기준이 없어 참고용')),
      h('label.field', h('span', '가중치 PM2.5 / PM10 / PM1'), h('div.row', inp('w25', w.pm25 ?? 1, { min: 0, max: 3 }), inp('w10', w.pm10 ?? 1, { min: 0, max: 3 }), inp('w1', w.pm1 ?? 0.5, { min: 0, max: 3 }))),
      h('label.field', h('span', '하루 권장 환기 횟수(최대)'), inp('vpd', st.ventPerDay ?? 3, { min: 0, max: 10 })),
      h('label.field', h('span', '하루 최소 환기 횟수'), inp('minv', st.minVentPerDay ?? 3, { min: 0, max: 6 }), h('small.muted', '이산화탄소 관리를 위해 꼭 여는 횟수 (바깥이 나쁨 이상이면 3분만)')),
      h('label.field', h('span', '쉬는 시간 / 점심 / 아침 환기(분)'), h('div.row', inp('bv', st.breakVentMin ?? 10), inp('lv', st.lunchVentMin ?? 20), inp('mv', st.morningVentMin ?? 10))),
      h('label.field', h('span', '창문 환기 시 시간당 환기 횟수(ACH)'), inp('ach', st.ach ?? 6, { min: 1, max: 20 }), h('small.muted', '맞통풍 5~10, 한쪽만 2~4')),
      h('label.field', h('span', '추움 / 더움 기준(℃)'), h('div.row', inp('cold', st.coldTemp ?? 0), inp('hot', st.hotTemp ?? 33))),
      h('label.field', h('span', '강한 바람 기준(m/s)'), inp('wind', st.windStrong ?? 9)),
      h('label.check-field', (f.away = h('input', { type: 'checkbox', checked: st.awayVent !== false })), '이동수업·체육으로 교실이 빌 때 "창문 열어 두기" 제안')),
    h('div.row', h('button.btn.primary', { onclick: () => savePatch({ settings: {
      thresholds: { pm25: num(f.pm25.value, 35), pm10: num(f.pm10.value, 75), pm1: num(f.pm1.value, 25) },
      weights: { pm25: num(f.w25.value, 1), pm10: num(f.w10.value, 1), pm1: num(f.w1.value, 0.5) },
      ventPerDay: num(f.vpd.value, 3), minVentPerDay: num(f.minv.value, 3), breakVentMin: num(f.bv.value, 10), lunchVentMin: num(f.lv.value, 20),
      morningVentMin: num(f.mv.value, 10), ach: num(f.ach.value, 6), coldTemp: num(f.cold.value, 0), hotTemp: num(f.hot.value, 33),
      windStrong: num(f.wind.value, 9), awayVent: f.away.checked,
    } }, '환기 기준을 저장했습니다.') }, '저장')),
    h('details.guide', h('summary', '어떻게 판단하나요?'),
      h('p.small', '시간표로 예측한 쉬는 시간별 실내 농도와 그 시각 바깥 농도를 비교해, 창문을 열었을 때 이후 수업 시간까지 학생들이 마시는 미세먼지 양(PM2.5·PM10·PM1을 기준값으로 나눠 가중합)이 가장 많이 줄어드는 쉬는 시간부터 고릅니다.'),
      h('ul.small',
        h('li', '필수: 기준 초과가 예상되고 바깥이 더 깨끗할 때'),
        h('li', '권장: 정한 횟수 안에서 효과가 큰 순서'),
        h('li', '짧게: 바깥이 나쁨 이상이어도 최소 횟수를 채우기 위한 3분 환기'),
        h('li', '자제/청정기: 바깥이 나쁨 이상이고 실내보다 탁해 창문을 열면 오히려 나빠질 때 (바깥이 좋음·보통이면 자제하지 않음)'),
        h('li', '비·눈, 추위·더위, 강한 바람이면 시간·창문 폭을 줄여 계산하고 안내합니다.'))));
}

// ------------------------------------------------------------------ 비밀번호
function passwordCard() {
  const a = S.state.auth;
  const old = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '현재 비밀번호' });
  const nw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: '새 비밀번호(4자 이상)' });
  return h('section.card',
    h('div.card-head', h('h3', '편집 비밀번호')),
    h('p.small.muted', a.hasPassword ? '외부(휴대폰·다른 컴퓨터)에서 시간표·설정을 바꾸려면 이 비밀번호로 로그인해야 합니다. 보기는 누구나 가능합니다.'
      : '아직 없습니다. 외부에서 고치려면 먼저 정해 주세요. (이 PC에서는 비밀번호 없이 편집됩니다)'),
    h('div.form-row',
      a.hasPassword && !a.isLocal ? h('label.field', h('span', '현재 비밀번호'), old) : null,
      h('label.field', h('span', a.hasPassword ? '새 비밀번호' : '비밀번호 정하기'), nw),
      h('button.btn.primary', { onclick: async () => {
        if (!requireEdit()) return;
        try { await post('/api/password', { old: old.value, new: nw.value }); toast('편집 비밀번호를 저장했습니다.', 'ok'); afterEdit(); }
        catch (e) { toast(e.message, 'err'); }
      } }, '저장')));
}

// ------------------------------------------------------------------ 외부 접속
function tunnelCard() {
  const t = S.state.tunnel || {};
  const local = S.state.auth.isLocal;
  const card = h('section.card', h('div.card-head', h('h3', '외부 접속 (Cloudflare 터널)')));
  card.append(h('p.small', t.url ? h('span', '현재 주소: ', h('a', { href: t.url, target: '_blank', rel: 'noopener' }, t.url)) : `상태: ${t.state || 'off'}`));
  card.append(h('p.small.muted', '기본은 계정 없이 쓰는 무료 임시 주소(trycloudflare.com)입니다. 프로그램을 켤 때마다 주소가 바뀌므로, 매번 같은 주소가 필요하면 Cloudflare 계정과 도메인으로 "고정 주소 터널"을 만들어 토큰을 넣으세요.'));
  if (local) {
    const tok = h('input', { type: 'password', placeholder: S.cfg.hasTunnelToken ? '저장됨 (지우려면 비우고 저장)' : 'eyJ… 로 시작하는 터널 토큰' });
    const host = h('input', { value: S.cfg.tunnelHost || '', placeholder: '예: vent.myschool.kr' });
    card.append(h('details.guide', h('summary', '고정 주소 터널 설정 (선택)'),
      h('ol.small',
        h('li', 'Cloudflare에 가입하고 학교·개인 도메인을 추가합니다.'),
        h('li', 'Zero Trust → Networks → Tunnels → [Create a tunnel] → Cloudflared → 이름 입력.'),
        h('li', '설치 안내 화면의 명령에 나오는 긴 토큰(eyJ…)만 복사해 아래 칸에 붙여넣습니다.'),
        h('li', 'Public Hostname(공개 주소)을 추가하고 Service 는 HTTP, URL 은 localhost:' + S.state.port + ' 로 정합니다.'),
        h('li', '저장한 뒤 [터널 다시 시작]을 누릅니다.')),
      h('div.form-grid', h('label.field', h('span', '터널 토큰'), tok), h('label.field', h('span', '공개 주소'), host)),
      h('div.row', h('button.btn.primary', { onclick: async () => {
        const body = { tunnelHost: host.value.trim() };
        if (tok.value.trim() || S.cfg.hasTunnelToken) body.tunnelToken = tok.value.trim();
        try { await post('/api/secrets', body); toast('저장했습니다. 터널을 다시 시작합니다.', 'ok'); await post('/api/tunnel/restart'); afterEdit(); }
        catch (e) { toast(e.message, 'err', 6000); }
      } }, '저장 후 다시 시작'))));
  }
  return card;
}

function backupCard() {
  return h('section.card', h('div.card-head', h('h3', '백업')),
    h('p.small.muted', '설정·시간표·교환 기록은 프로그램 폴더의 data\\config.json, 측정값은 data\\airdata.db 에 저장됩니다. 폴더째 복사해 두면 그대로 옮길 수 있습니다.'),
    h('a.btn.small', { href: '/api/export/config' }, icon('download'), '설정·시간표 백업 파일 받기 (인증키 제외)'));
}

export { P };
