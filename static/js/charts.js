// SVG 차트 (라인·막대·히트맵) — 얇은 표시, 하나의 축, 호버 툴팁
import { h, s, fmt } from './util.js';

const niceMax = v => {
  if (!(v > 0)) return 10;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
};
const ticks = (max, n = 4) => { const st = max / n; return Array.from({ length: n + 1 }, (_, i) => +(i * st).toFixed(6)); };

/**
 * opts: {height, x0, x1, yMax?, series:[{name, color, pts:[[x,y]], width?, faint?, step?}],
 *        xTicks:[{x,label}], bands:[{x0,x1,label,cls}], vmarks:[{x,label,cls}], refs:[{y,label}],
 *        unit, fmtX, legend:true}
 */
export function lineChart(opts) {
  const W = 760, H = opts.height || 260;
  const m = { l: 40, r: 14, t: opts.bandLabels ? 36 : (opts.unit ? 24 : 14), b: 26 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  let yMax = opts.yMax;
  if (!yMax) {
    let mx = 0;
    for (const se of opts.series) for (const p of se.pts) if (p[1] != null && p[1] > mx) mx = p[1];
    for (const r of opts.refs || []) if (r.y > mx * 0.6) mx = Math.max(mx, r.y);
    yMax = niceMax(mx * 1.08);
  }
  const X = x => m.l + (x - opts.x0) / (opts.x1 - opts.x0) * pw;
  const Y = y => m.t + ph - Math.min(1.05, y / yMax) * ph;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': opts.title || '차트' });
  // 띠(교시 구간)
  for (const b of opts.bands || []) {
    svg.appendChild(s('rect', { x: X(b.x0), y: m.t, width: Math.max(0, X(b.x1) - X(b.x0)), height: ph, class: 'band ' + (b.cls || '') }));
    if (opts.bandLabels && b.label) {
      const cx = (X(b.x0) + X(b.x1)) / 2, wpx = X(b.x1) - X(b.x0);
      if (wpx > 18) svg.appendChild(s('text', { x: cx, y: m.t - 8, class: 'band-label', 'text-anchor': 'middle' }, b.label.length > Math.floor(wpx / 11) ? b.label.slice(0, Math.max(1, Math.floor(wpx / 11))) + '…' : b.label));
    }
  }
  // 격자 + y축
  for (const t of ticks(yMax)) {
    svg.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), class: t === 0 ? 'axis' : 'grid' }));
    svg.appendChild(s('text', { x: m.l - 6, y: Y(t) + 4, class: 'tick', 'text-anchor': 'end' }, fmt(t, t < 10 && yMax <= 10 ? 1 : 0)));
  }
  if (opts.unit) svg.appendChild(s('text', { x: 2, y: 11, class: 'tick unit' }, opts.unit));
  const clipId = 'clip' + Math.random().toString(36).slice(2, 9);
  svg.appendChild(s('defs', {}, s('clipPath', { id: clipId }, s('rect', { x: m.l, y: m.t - 4, width: pw, height: ph + 8 }))));
  for (const t of opts.xTicks || []) {
    svg.appendChild(s('text', { x: X(t.x), y: H - 8, class: 'tick', 'text-anchor': 'middle' }, t.label));
  }
  // 기준선
  for (const r of opts.refs || []) {
    if (r.y > yMax * 1.04) continue;
    svg.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: Y(r.y), y2: Y(r.y), class: 'ref' }));
    svg.appendChild(s('text', { x: W - m.r - 2, y: Y(r.y) - 4, class: 'ref-label', 'text-anchor': 'end' }, r.label));
  }
  // 세로 표시(환기 등)
  for (const v of opts.vmarks || []) {
    svg.appendChild(s('rect', { x: X(v.x0), y: m.t, width: Math.max(2, X(v.x1) - X(v.x0)), height: ph, class: 'vmark ' + (v.cls || '') }));
  }
  // 선
  for (const se of opts.series) {
    let d = '', pen = false;
    for (const [x, y] of se.pts) {
      if (y == null) { pen = false; continue; }
      d += (pen ? 'L' : 'M') + X(x).toFixed(1) + ',' + Y(y).toFixed(1);
      pen = true;
    }
    if (d) svg.appendChild(s('path', { d, 'clip-path': `url(#${clipId})`, class: 'series' + (se.faint ? ' faint' : ''), style: `stroke:${se.color};stroke-width:${se.width || 2}` }));
    if (se.endDot) {
      const last = [...se.pts].reverse().find(p => p[1] != null);
      if (last) svg.appendChild(s('circle', { cx: X(last[0]), cy: Y(last[1]), r: 4, class: 'dot', style: `fill:${se.color}` }));
    }
  }
  // 호버 레이어
  const xs = Array.from(new Set(opts.series.flatMap(se => se.pts.filter(p => p[1] != null).map(p => p[0])))).sort((a, b) => a - b);
  const cross = s('line', { y1: m.t, y2: m.t + ph, class: 'cross', visibility: 'hidden' });
  svg.appendChild(cross);
  const hit = s('rect', { x: m.l, y: m.t, width: pw, height: ph, class: 'hit', tabindex: 0 });
  svg.appendChild(hit);
  const wrap = h('div.chart-wrap');
  const tip = h('div.tip', { hidden: true });
  wrap.append(svg, tip);
  const show = (x, clientX) => {
    if (!xs.length) return;
    let best = xs[0];
    for (const v of xs) if (Math.abs(v - x) < Math.abs(best - x)) best = v;
    cross.setAttribute('x1', X(best)); cross.setAttribute('x2', X(best)); cross.setAttribute('visibility', 'visible');
    tip.replaceChildren(h('div.tip-head', opts.fmtX ? opts.fmtX(best) : best));
    for (const se of opts.series) {
      if (se.noTip) continue;
      const p = nearest(se.pts, best);
      if (!p || p[1] == null) continue;
      tip.appendChild(h('div.tip-row', h('i.key', { style: { background: se.color } }), h('b', fmt(p[1], p[1] < 10 ? 1 : 0)), h('span', se.name)));
    }
    if (opts.tipExtra) { const ex = opts.tipExtra(best); if (ex) tip.appendChild(h('div.tip-extra', ex)); }
    tip.hidden = false;
    const r = wrap.getBoundingClientRect();
    const px = (X(best) / W) * r.width;
    tip.style.left = Math.min(r.width - 170, Math.max(0, px + 12)) + 'px';
    tip.style.top = '8px';
  };
  const toX = ev => {
    const r = svg.getBoundingClientRect();
    const px = (ev.clientX - r.left) / r.width * W;
    return opts.x0 + (px - m.l) / pw * (opts.x1 - opts.x0);
  };
  hit.addEventListener('pointermove', ev => show(toX(ev)));
  hit.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
  hit.addEventListener('focus', () => show(xs[Math.floor(xs.length / 2)] ?? opts.x0));
  hit.addEventListener('blur', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
  hit.addEventListener('keydown', ev => {
    if (!xs.length) return;
    const cur = +cross.getAttribute('x1');
    let idx = xs.findIndex(v => Math.abs(X(v) - cur) < 0.5);
    if (ev.key === 'ArrowRight') idx = Math.min(xs.length - 1, idx + 1);
    else if (ev.key === 'ArrowLeft') idx = Math.max(0, idx - 1);
    else return;
    ev.preventDefault(); show(xs[idx]);
  });
  if (opts.legend !== false && opts.series.filter(x => !x.noLegend).length >= 2) {
    wrap.prepend(h('div.legend', opts.series.filter(x => !x.noLegend).map(se =>
      h('span.lg', h('i.line', { style: { background: se.color, opacity: se.faint ? 0.55 : 1 } }), se.name))));
  }
  return wrap;
}
function nearest(pts, x) {
  let best = null, bd = Infinity;
  for (const p of pts) { if (p[1] == null) continue; const d = Math.abs(p[0] - x); if (d < bd) { bd = d; best = p; } }
  return bd <= 30 ? best : null;
}

/** 세로 막대(한 계열). items:[{label, value, title}] */
export function columnChart(items, { height = 200, ref, refLabel, color = 'var(--s1)', unit = '', highlight } = {}) {
  const W = 760, H = height, m = { l: 40, r: 10, t: unit ? 24 : 14, b: 30 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const mx = Math.max(...items.map(i => i.value || 0), ref && ref < 1.6 * Math.max(...items.map(i => i.value || 0)) ? ref : 0);
  const yMax = niceMax(mx * 1.1);
  const Y = y => m.t + ph - (y / yMax) * ph;
  const band = pw / Math.max(1, items.length);
  const bw = Math.min(24, band * 0.62);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img' });
  for (const t of ticks(yMax)) {
    svg.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), class: t === 0 ? 'axis' : 'grid' }));
    svg.appendChild(s('text', { x: m.l - 6, y: Y(t) + 4, class: 'tick', 'text-anchor': 'end' }, fmt(t)));
  }
  if (unit) svg.appendChild(s('text', { x: 2, y: 11, class: 'tick unit' }, unit));
  const wrap = h('div.chart-wrap');
  const tip = h('div.tip', { hidden: true });
  items.forEach((it, i) => {
    const cx = m.l + band * i + band / 2;
    if (it.value != null) {
      const y = Y(it.value), y0 = Y(0);
      const r = Math.min(4, (y0 - y) / 2);
      const x = cx - bw / 2;
      const d = `M${x},${y0}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${y0}Z`;
      const bar = s('path', { d, class: 'bar' + (highlight && highlight(it) ? ' hl' : ''), style: `fill:${it.color || color}` });
      svg.appendChild(bar);
    }
    const hitR = s('rect', { x: m.l + band * i, y: m.t, width: band, height: ph, class: 'hit', tabindex: 0 });
    const on = () => {
      tip.replaceChildren(h('div.tip-head', it.title || it.label), h('div.tip-row', h('b', fmt(it.value, 1)), h('span', unit)));
      if (it.extra) tip.appendChild(h('div.tip-extra', it.extra));
      tip.hidden = false;
      const rr = wrap.getBoundingClientRect();
      tip.style.left = Math.min(rr.width - 170, Math.max(0, (cx / W) * rr.width + 10)) + 'px';
      tip.style.top = '6px';
    };
    hitR.addEventListener('pointerenter', on); hitR.addEventListener('focus', on);
    hitR.addEventListener('pointerleave', () => { tip.hidden = true; }); hitR.addEventListener('blur', () => { tip.hidden = true; });
    svg.appendChild(hitR);
    if (it.label) svg.appendChild(s('text', { x: cx, y: H - 10, class: 'tick' + (it.strong ? ' strong' : ''), 'text-anchor': 'middle' }, it.label));
  });
  if (ref && ref <= yMax) {
    svg.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: Y(ref), y2: Y(ref), class: 'ref' }));
    svg.appendChild(s('text', { x: W - m.r - 2, y: Y(ref) - 4, class: 'ref-label', 'text-anchor': 'end' }, refLabel || `기준 ${ref}`));
  }
  wrap.append(svg, tip);
  return wrap;
}

/** 0을 가운데 둔 가로 막대 (양수=나빠짐, 음수=좋아짐) */
export function divergingBar(v, maxAbs, { width = 140, faint = false } = {}) {
  const W = width, H = 18, mid = W / 2;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'dbar' + (faint ? ' faint' : '') });
  svg.appendChild(s('line', { x1: mid, x2: mid, y1: 1, y2: H - 1, class: 'axis' }));
  if (v != null && maxAbs > 0) {
    const len = Math.min(1, Math.abs(v) / maxAbs) * (mid - 2);
    if (len >= 0.5) {
      const x = v >= 0 ? mid : mid - len;
      svg.appendChild(s('rect', { x, y: 4, width: len, height: 10, rx: 2, class: v >= 0 ? 'pos' : 'neg' }));
    }
  }
  return svg;
}

const RAMP = ['#cde2fb', '#b7d3f6', '#9ec5f4', '#86b6ef', '#6da7ec', '#5598e7', '#3987e5', '#2a78d6', '#256abf', '#1c5cab', '#184f95', '#104281', '#0d366b'];
export function rampColor(t) {
  const i = Math.max(0, Math.min(RAMP.length - 1, Math.round(t * (RAMP.length - 1))));
  return { bg: RAMP[i], fg: i >= 6 ? '#ffffff' : '#0b0b0b' };
}
export function rampLegend(min, max, unit) {
  return h('div.ramp-legend', h('span', fmt(min)), h('span.ramp', RAMP.map(c => h('i', { style: { background: c } }))), h('span', `${fmt(max)} ${unit || ''}`));
}
