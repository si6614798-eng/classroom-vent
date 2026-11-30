// '데이터' 화면: 파일 올리기(대기질·시간표·바깥 자료), 열 지정, 보관 자료 관리, 예시 데이터
import { h, clear, api, post, toast, modal, confirmBox, icon, dayLabel } from '../util.js';
import { S, classes, afterEdit, requireEdit, render, loadOutdoor } from '../app.js';

const ROLES = [
  ['datetime', '일시(날짜+시각)'], ['date', '날짜'], ['time', '시각'], ['class', '학급'],
  ['pm1', 'PM1'], ['pm25', 'PM2.5'], ['pm10', 'PM10'],
];

export async function renderData() {
  const page = h('div.page.data');
  page.append(uploadCard());
  if (S.upload) page.append(uploadResult());
  page.append(inventoryCard());
  page.append(outdoorCard());
  page.append(templatesCard());
  return page;
}

// ------------------------------------------------------------------ 올리기
function uploadCard() {
  const input = h('input', { type: 'file', accept: '.csv,.xlsx,.xlsm,.xls,.txt,.tsv', multiple: false, hidden: true,
    onchange: e => { const f = e.target.files[0]; if (f) doUpload(f, S.upKind || 'auto'); e.target.value = ''; } });
  const drop = h('div.dropzone', { tabindex: 0, onclick: () => { if (requireEdit()) input.click(); }, onkeydown: e => { if (e.key === 'Enter' && requireEdit()) input.click(); } },
    icon('upload', 'big'),
    h('div', h('b', '파일을 여기로 끌어오거나 눌러서 고르세요')),
    h('div.muted.small', '엑셀(.xlsx) · CSV · 측정기 내보내기 파일 — 열 이름(일시, 반, PM2.5 …)을 자동으로 알아봅니다'));
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f && requireEdit()) doUpload(f, S.upKind || 'auto'); });
  const kind = h('div.seg-group', [['auto', '자동 판단'], ['air', '교실 대기질'], ['timetable', '시간표'], ['outdoor', '바깥 대기질(선택)']].map(([k, l]) =>
    h('button.seg', { class: (S.upKind || 'auto') === k ? 'on' : '', onclick: () => { S.upKind = k; render(); } }, l)));
  return h('section.card',
    h('div.card-head', h('h2', '데이터 올리기'), kind),
    drop, input,
    S.wantSample || !classes().length ? h('div.sample-box', h('div', h('b', '아직 데이터가 없나요?'), h('span.muted', ' 예시(가상) 데이터로 먼저 기능을 둘러볼 수 있습니다. 나중에 한 번에 지울 수 있습니다.')),
      h('button.btn', { onclick: loadSample }, '예시 데이터 불러오기')) : null);
}

async function loadSample() {
  if (!requireEdit()) return;
  toast('예시 데이터를 만드는 중…');
  const r = await post('/api/sample/load');
  S.wantSample = false;
  toast(`예시 데이터 ${r.rows.toLocaleString()}건을 불러왔습니다${r.keptTimetable ? ' (기존 시간표는 유지)' : ''}.`, 'ok');
  afterEdit();
}

async function doUpload(file, kind) {
  if (file.size > 60 * 1024 * 1024) { toast('60MB 이하 파일만 올릴 수 있습니다.', 'err'); return; }
  toast(`${file.name} 읽는 중…`);
  try {
    const r = await api('/api/upload', { method: 'POST', raw: file, headers: { 'X-Filename': encodeURIComponent(file.name), 'X-Kind': kind === 'outdoor' ? 'air' : kind } });
    if (kind === 'outdoor') r.kind = 'outdoor';
    S.upload = r;
    render();
  } catch (e) { toast(e.message, 'err', 7000); }
}

function uploadResult() {
  const r = S.upload;
  const card = h('section.card.upload-result');
  const head = h('div.card-head', h('h3', `올린 파일: ${r.filename}`), h('button.icon-btn', { 'aria-label': '닫기', onclick: () => { S.upload = null; render(); }, html: icon('x').innerHTML }));
  card.append(head);
  if (r.kind === 'timetable') return timetableResult(card, r);
  if (r.kind === 'outdoor') {
    card.append(h('p', '바깥 대기질(일시·PM10·PM2.5) 자료로 가져옵니다. 에어코리아 누리집의 \'최종확정 측정자료\' 등을 쓸 수 있습니다.'),
      h('button.btn.primary', { onclick: async () => {
        try { const x = await post('/api/import/outdoor', { uploadId: r.uploadId }); toast(`바깥 자료 ${x.stored}시간치를 저장했습니다.`, 'ok'); S.upload = null; afterEdit(); }
        catch (e) { toast(e.message, 'err'); }
      } }, '바깥 자료로 저장'));
    return card;
  }
  // 대기질
  const specs = r.sheets.map(sh => ({ index: sh.index, mapping: JSON.parse(JSON.stringify(sh.mapping)), classOverride: '', skip: !sh.mapping.ok && !sh.mapping.headerRow && sh.mapping.headerRow !== 0 }));
  card.append(h('p.muted', '열을 제대로 알아봤는지 확인하세요. 틀렸으면 아래에서 고친 뒤 [가져오기]를 누르세요.'));
  r.sheets.forEach((sh, si) => card.append(sheetBlock(sh, specs[si])));
  card.append(h('div.row-end', h('button.btn.primary', { onclick: async () => {
    for (const sp of specs) {
      if (sp.skip) continue;
      const m = sp.mapping;
      const hasClass = (m.wide && m.wide.length) || m.map.class != null || sp.classOverride || m.classHint;
      if (!hasClass) { toast('학급 열이 없는 시트는 학급을 골라 주세요.', 'warn'); return; }
    }
    try {
      const x = await post('/api/import/air', { uploadId: r.uploadId, sheets: specs.map(sp => ({ ...sp, mapping: sp.mapping })) });
      toast(`${x.inserted.toLocaleString()}건을 저장했습니다 (${x.classes.join(', ')}).`, 'ok', 6000);
      S.upload = null; afterEdit();
    } catch (e) { toast(e.message, 'err', 7000); }
  } }, '가져오기')));
  return card;
}

function sheetBlock(sh, spec) {
  const m = spec.mapping;
  const cols = m.columns || [];
  const box = h('div.sheet-block');
  box.append(h('div.sheet-head', h('label.inline', h('input', { type: 'checkbox', checked: !spec.skip, onchange: e => { spec.skip = !e.target.checked; } }), h('b', ` 시트: ${sh.name}`)), h('span.muted.small', ` ${sh.rowCount.toLocaleString()}행`)));
  if (m.issues && m.issues.length) box.append(h('ul.issues', m.issues.map(t => h('li', t))));
  if (m.wide && m.wide.length) {
    box.append(h('p.small', '학급별로 열이 나뉜 형식으로 알아봤습니다: ', m.wide.map(w => `${w.class}(${w.metric.toUpperCase()})`).join(', ')));
  } else {
    const grid = h('div.map-grid');
    for (const [role, label] of ROLES) {
      const sel = h('select', { onchange: e => { const v = e.target.value; if (v === '') delete m.map[role]; else m.map[role] = +v; } },
        h('option', { value: '' }, '(없음)'), cols.map((c, j) => h('option', { value: j, selected: m.map[role] === j }, c || `열${j + 1}`)));
      grid.append(h('label.field', h('span', label), sel));
    }
    box.append(grid);
    if (m.map.class == null) {
      const inp = h('input', { list: 'cls-list', placeholder: m.classHint || '예: 1-3', value: m.classHint || '', oninput: e => { spec.classOverride = e.target.value; } });
      spec.classOverride = m.classHint || '';
      box.append(h('label.field.narrow', h('span', '이 시트의 학급'), inp), h('datalist#cls-list', classes().map(c => h('option', { value: c }))));
    }
  }
  if (sh.parsed && sh.parsed.length) {
    box.append(h('div.small.muted', '읽은 결과 미리보기'));
    box.append(h('div.table-scroll', h('table.data-table.compact',
      h('thead', h('tr', ['학급', '일시', 'PM1', 'PM2.5', 'PM10'].map(x => h('th', x)))),
      h('tbody', sh.parsed.map(r => h('tr', r.map(v => h('td', v == null ? '–' : String(v)))))))));
  } else if (sh.preview && sh.preview.length) {
    box.append(h('div.table-scroll', h('table.data-table.compact',
      h('thead', h('tr', cols.slice(0, 12).map(c => h('th', c)))),
      h('tbody', sh.preview.map(r => h('tr', r.slice(0, 12).map(v => h('td', String(v)))))))));
  }
  return box;
}

function timetableResult(card, r) {
  const t = r.timetable;
  const cls = Object.keys(t.timetable);
  const first = cls[0];
  const existing = Object.keys(S.cfg.timetable || {}).length && !S.cfg.sampleTimetable;
  card.append(h('p', `시간표 ${cls.length}개 학급, 최대 ${t.maxPeriod}교시, 과목 ${t.subjects.length}개를 읽었습니다 (${t.formats.map(f => ({ long: '세로형', wide: '가로형', grid: '격자형' }[f])).join(', ')}).`),
    h('p.small', '학급: ' + cls.join(', ')),
    h('p.small.muted', '과목: ' + t.subjects.join(', ')));
  const days = ['월', '화', '수', '목', '금'];
  const tbl = h('table.ttgrid.compact', h('thead', h('tr', h('th', first), days.map(d => h('th', d)))),
    h('tbody', Array.from({ length: t.maxPeriod }, (_, i) => h('tr', h('th', `${i + 1}`), [1, 2, 3, 4, 5].map(w => h('td', (t.timetable[first][String(w)] || [])[i] || '–'))))));
  card.append(h('div.table-scroll', tbl));
  const save = async merge => {
    try { await post('/api/timetable', { timetable: t.timetable, merge }); toast('시간표를 저장했습니다. 교실을 비우는 과목은 [시간표 → 과목 장소 설정]에서 확인하세요.', 'ok', 6000); S.upload = null; afterEdit(); }
    catch (e) { toast(e.message, 'err'); }
  };
  card.append(h('div.row-end',
    existing ? h('button.btn', { onclick: () => save(true) }, '기존 시간표에 합치기(같은 학급만 바꿈)') : null,
    h('button.btn.primary', { onclick: () => save(false) }, existing ? '전체를 이 시간표로 바꾸기' : '이 시간표로 저장')));
  return card;
}

// ------------------------------------------------------------------ 보관 자료
function inventoryCard() {
  const inv = S.state.inventory;
  const card = h('section.card');
  card.append(h('div.card-head', h('h3', '저장된 교실 대기질 자료')));
  if (!inv.classes.length) { card.append(h('p.muted', '아직 없습니다.')); return card; }
  const tt = new Set(Object.keys(S.cfg.timetable || {}));
  const tbl = h('table.data-table');
  tbl.append(h('thead', h('tr', ['학급', '측정 건수', '기간', '측정일 수', '출처', ''].map(x => h('th', x)))));
  const tb = h('tbody');
  let hasSample = false;
  for (const c of inv.classes) {
    const isSample = (c.src || '').includes('sample');
    hasSample = hasSample || isSample;
    const unmatched = tt.size && !tt.has(c.class);
    tb.append(h('tr', { class: unmatched ? 'warn-row' : '' },
      h('th', c.class, unmatched ? h('div.tiny.err', '시간표에 없는 이름') : null),
      h('td.num', c.rows.toLocaleString()),
      h('td', `${c.from.slice(0, 10)} ~ ${c.to.slice(0, 10)}`),
      h('td.num', String(c.days)),
      h('td', (c.src || '').split(',').map(s => ({ sample: '예시', upload: '올린 파일' }[s] || s)).join(', ')),
      h('td.actions',
        unmatched ? h('button.btn.small', { onclick: () => renameModal(c.class) }, '학급 이름 맞추기') : null,
        h('button.icon-btn.danger', { 'aria-label': '지우기', onclick: async () => {
          if (!requireEdit()) return;
          if (await confirmBox('자료 지우기', `${c.class}의 측정 자료 ${c.rows.toLocaleString()}건을 지울까요?`, '지우기', true)) {
            await post('/api/data/delete', { class: c.class }); toast('지웠습니다.'); afterEdit();
          }
        }, html: icon('trash').innerHTML }))));
  }
  tbl.append(tb);
  card.append(h('div.table-scroll', tbl));
  if (hasSample) card.append(h('div.sample-box', h('span', '예시(가상) 데이터가 들어 있습니다. 실제 자료를 올렸다면 지우세요.'),
    h('button.btn.danger', { onclick: async () => {
      if (!requireEdit()) return;
      if (await confirmBox('예시 데이터 지우기', '예시 측정값·예시 행사·교환 기록과 (예시라면) 예시 시간표를 지웁니다.', '지우기', true)) {
        await post('/api/sample/clear'); toast('예시 데이터를 지웠습니다.', 'ok'); afterEdit();
      }
    } }, '예시 데이터 모두 지우기')));
  return card;
}

function renameModal(old) {
  if (!requireEdit()) return;
  const sel = h('select', Object.keys(S.cfg.timetable || {}).map(c => h('option', { value: c }, c)));
  const remember = h('input', { type: 'checkbox', checked: true });
  modal('학급 이름 맞추기', h('div',
    h('p', `대기질 자료의 '${old}'이(가) 시간표의 어느 학급인가요?`),
    h('label.field', h('span', '시간표 학급'), sel),
    h('label.inline', remember, ' 다음에 올리는 파일에도 같은 이름이면 자동으로 바꾸기')), [
    { label: '취소' },
    { label: '바꾸기', primary: true, onClick: async () => {
      const r = await post('/api/data/rename', { old, new: sel.value, remember: remember.checked });
      toast(`${r.renamed.toLocaleString()}건을 ${sel.value}(으)로 옮겼습니다.`, 'ok'); afterEdit();
    } }]);
}

function outdoorCard() {
  const o = S.state.inventory.outdoor;
  const st = S.cfg.settings || {};
  const card = h('section.card');
  card.append(h('div.card-head', h('h3', '바깥 대기질 기록 (분석용)')),
    h('p.small', o.rows ? `${o.rows.toLocaleString()}시간치 저장됨 (${(o.from || '').slice(0, 10)} ~ ${(o.to || '').slice(0, 10)}${(o.src || '').includes('sample') ? ', 예시 포함' : ''})` : '아직 없습니다.'),
    h('p.muted.small', '교실 자료가 있는 기간의 바깥 농도가 있으면 "바깥 공기가 실내에 얼마나 영향을 주는지"까지 분석합니다. 프로그램이 켜져 있는 동안에는 10분마다 자동으로 쌓입니다.'),
    h('div.row',
      h('button.btn', { disabled: !S.cfg.hasApiKey || !st.station, onclick: async () => {
        if (!requireEdit()) return;
        toast('에어코리아에서 최근 3개월 자료를 받는 중…');
        try { const r = await post('/api/outdoor/sync', { term: '3MONTH' }); toast(`${r.station} 측정소 ${r.stored.toLocaleString()}시간치를 저장했습니다.`, 'ok'); await loadOutdoor(); afterEdit(); }
        catch (e) { toast(e.message, 'err', 7000); }
      } }, icon('download'), '에어코리아 최근 3개월 받기'),
      !S.cfg.hasApiKey || !st.station ? h('span.muted.small', '([설정]에서 인증키와 측정소를 먼저 정하세요)') : null));
  return card;
}

function templatesCard() {
  const a = (href, label) => h('a.btn.small', { href }, icon('download'), label);
  return h('section.card',
    h('div.card-head', h('h3', '입력 양식')),
    h('p.muted.small', '측정기에서 내려받은 파일을 그대로 올려도 대부분 알아봅니다. 잘 안 되면 아래 양식에 맞춰 주세요.'),
    h('div.row.wrap',
      a('/api/template/air.csv', '교실 대기질 양식'),
      a('/api/template/timetable_long.csv', '시간표 양식(세로형)'),
      a('/api/template/timetable_wide.csv', '시간표 양식(가로형)'),
      a('/api/template/timetable_grid.xlsx', '시간표 양식(격자형·학급별 시트)')),
    h('ul.small.muted',
      h('li', '대기질: 일시(예: 2026-11-16 08:40), 학급(예: 1-3), PM1, PM2.5, PM10. 학급 열이 없으면 파일·시트 이름(예: 1-3.csv)이나 올릴 때 고른 학급으로 저장합니다.'),
      h('li', '학급마다 파일이 따로 있으면 하나씩 올리면 됩니다. 같은 시각 자료를 다시 올리면 새 값으로 바뀝니다.'),
      h('li', '시간표: 세로형(학급·요일·교시·과목), 가로형(학급 + 월1…금7), 격자형(교시×요일, 학급별 시트) 모두 됩니다.')));
}

export { clear, dayLabel };
