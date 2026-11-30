// 아주 작은 QR 코드 생성기 (바이트 모드, 오류정정 M, 버전 1~10)
const EC_M = { // 버전: [블록당 EC 코드워드 수, [블록 수, 데이터 코드워드], ...]
  1: [10, [1, 16]], 2: [16, [1, 28]], 3: [26, [1, 44]], 4: [18, [2, 32]], 5: [24, [2, 43]],
  6: [16, [4, 27]], 7: [18, [4, 31]], 8: [22, [2, 38], [2, 39]], 9: [22, [3, 36], [2, 37]], 10: [26, [4, 43], [1, 44]],
};
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// GF(256) 연산
const EXP = new Array(512), LOG = new Array(256);
(() => { let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; })();
const gmul = (a, b) => (a && b) ? EXP[LOG[a] + LOG[b]] : 0;
function rsGen(n) { let g = [1]; for (let i = 0; i < n; i++) { const ng = new Array(g.length + 1).fill(0); for (let j = 0; j < g.length; j++) { ng[j] ^= g[j]; ng[j + 1] ^= gmul(g[j], EXP[i]); } g = ng; } return g; }
function rsRem(data, n) {
  const g = rsGen(n); const res = new Array(n).fill(0);
  for (const d of data) { const f = d ^ res[0]; res.shift(); res.push(0); for (let j = 0; j < n; j++) res[j] ^= gmul(g[j + 1], f); }
  return res;
}

function utf8(str) { return Array.from(new TextEncoder().encode(str)); }

export function qrMatrix(text) {
  const bytes = utf8(text);
  let ver = 0;
  for (let v = 1; v <= 10; v++) {
    const cap = EC_M[v].slice(1).reduce((a, [n, k]) => a + n * k, 0);
    const bitsNeeded = 4 + (v < 10 ? 8 : 16) + 8 * bytes.length;
    if (bitsNeeded <= cap * 8) { ver = v; break; }
  }
  if (!ver) throw new Error('주소가 너무 깁니다');
  const ecInfo = EC_M[ver];
  const ecLen = ecInfo[0];
  const groups = ecInfo.slice(1);
  const totalData = groups.reduce((a, [n, k]) => a + n * k, 0);
  // 비트 스트림
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  put(0b0100, 4); put(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, totalData * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < totalData; pad = pad === 0xec ? 0x11 : 0xec) data.push(pad);
  // 블록 나누기 + 오류정정
  const blocks = [], ecBlocks = [];
  let off = 0;
  for (const [n, k] of groups) for (let i = 0; i < n; i++) { const blk = data.slice(off, off + k); off += k; blocks.push(blk); ecBlocks.push(rsRem(blk, ecLen)); }
  const final = [];
  const maxK = Math.max(...blocks.map(b => b.length));
  for (let i = 0; i < maxK; i++) for (const b of blocks) if (i < b.length) final.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const e of ecBlocks) final.push(e[i]);
  // 행렬
  const N = ver * 4 + 17;
  const M = Array.from({ length: N }, () => new Array(N).fill(null));
  const fn = Array.from({ length: N }, () => new Array(N).fill(false));
  const set = (r, c, v) => { M[r][c] = v ? 1 : 0; fn[r][c] = true; };
  const finder = (r, c) => { for (let i = -1; i <= 7; i++) for (let j = -1; j <= 7; j++) { const rr = r + i, cc = c + j; if (rr < 0 || cc < 0 || rr >= N || cc >= N) continue; const on = i >= 0 && i <= 6 && j >= 0 && j <= 6 && (i === 0 || i === 6 || j === 0 || j === 6 || (i >= 2 && i <= 4 && j >= 2 && j <= 4)); set(rr, cc, on); } };
  finder(0, 0); finder(0, N - 7); finder(N - 7, 0);
  for (let i = 8; i < N - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const al = ALIGN[ver];
  for (const r of al) for (const c of al) {
    if ((r === 6 && c === 6) || (r === 6 && c === al[al.length - 1]) || (r === al[al.length - 1] && c === 6)) continue;
    for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) set(r + i, c + j, Math.max(Math.abs(i), Math.abs(j)) !== 1);
  }
  set(N - 8, 8, 1); // 고정 어두운 모듈
  for (let i = 0; i < 9; i++) { if (!fn[8][i]) set(8, i, 0); if (!fn[i][8]) set(i, 8, 0); }
  for (let i = 0; i < 8; i++) { if (!fn[8][N - 1 - i]) set(8, N - 1 - i, 0); if (!fn[N - 1 - i][8]) set(N - 1 - i, 8, 0); }
  if (ver >= 7) { // 버전 정보
    let rem = ver; for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vbits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) { const b = (vbits >> i) & 1; const r = Math.floor(i / 3), c = N - 11 + (i % 3); set(r, c, b); set(c, r, b); }
  }
  // 데이터 배치
  const dataBits = [];
  for (const b of final) for (let i = 7; i >= 0; i--) dataBits.push((b >> i) & 1);
  let bi = 0, up = true;
  for (let col = N - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let k = 0; k < N; k++) {
      const r = up ? N - 1 - k : k;
      for (let cc = 0; cc < 2; cc++) { const c = col - cc; if (!fn[r][c]) { M[r][c] = bi < dataBits.length ? dataBits[bi++] : 0; } }
    }
    up = !up;
  }
  // 마스크 선택
  const masks = [(r, c) => (r + c) % 2 === 0, r => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0, (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0];
  let best = null;
  for (let mi = 0; mi < 8; mi++) {
    const T = M.map(row => row.slice());
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!fn[r][c] && masks[mi](r, c)) T[r][c] ^= 1;
    placeFormat(T, N, mi);
    const sc = penalty(T, N);
    if (!best || sc < best.sc) best = { sc, T };
  }
  return best.T;
}

function placeFormat(T, N, mask) { // T[행][열]
  const data = (0b00 << 3) | mask; // 오류정정 M = 00
  let rem = data; for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const g = i => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) T[i][8] = g(i);
  T[7][8] = g(6); T[8][8] = g(7); T[8][7] = g(8);
  for (let i = 9; i < 15; i++) T[8][14 - i] = g(i);
  for (let i = 0; i < 8; i++) T[8][N - 1 - i] = g(i);
  for (let i = 8; i < 15; i++) T[N - 15 + i][8] = g(i);
  T[N - 8][8] = 1;
}

function penalty(T, N) {
  let p = 0;
  for (let r = 0; r < N; r++) for (const line of [T[r], T.map(row => row[r])]) {
    let run = 1;
    for (let i = 1; i < N; i++) { if (line[i] === line[i - 1]) run++; else { if (run >= 5) p += run - 2; run = 1; } }
    if (run >= 5) p += run - 2;
    for (let i = 0; i + 10 < N; i++) {
      const sl = line.slice(i, i + 11).join('');
      if (sl === '10111010000' || sl === '00001011101') p += 40;
    }
  }
  for (let r = 0; r < N - 1; r++) for (let c = 0; c < N - 1; c++) { const v = T[r][c]; if (v === T[r + 1][c] && v === T[r][c + 1] && v === T[r + 1][c + 1]) p += 3; }
  let dark = 0; for (const row of T) for (const v of row) dark += v;
  p += Math.floor(Math.abs(dark * 100 / (N * N) - 50) / 5) * 10;
  return p;
}

/** SVG 문자열 대신 DOM 요소 반환 */
export function qrSvg(text, size = 200) {
  const M = qrMatrix(text);
  const N = M.length, q = 4, tot = N + q * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${tot} ${tot}`); svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('shape-rendering', 'crispEdges'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'QR 코드');
  const bg = document.createElementNS(ns, 'rect'); bg.setAttribute('width', tot); bg.setAttribute('height', tot); bg.setAttribute('fill', '#fff'); svg.appendChild(bg);
  let d = '';
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (M[r][c]) d += `M${c + q},${r + q}h1v1h-1z`;
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', d); path.setAttribute('fill', '#000'); svg.appendChild(path);
  return svg;
}
