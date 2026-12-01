'use strict';

// `claude-statusline chart` — wykres zużycia limitów z logu limits.csv (wszystkie terminale).
// Generuje samodzielny plik HTML (SVG + odrobina JS na tooltipy) i otwiera go w przeglądarce.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const advisor = require('./advisor');

const DURATIONS = { five_hour: 5 * 3600e3, seven_day: 7 * 86400e3 };

function readLog(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n').slice(1)) {
    const [ts, windowKey, pct, resetsAt] = line.split(',');
    if (!ts || !windowKey) continue;
    const t = Date.parse(ts);
    const r = Date.parse(resetsAt);
    const p = parseFloat(pct);
    if (!Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(p)) continue;
    rows.push({ t, key: windowKey, pct: p, resetsAt: r });
  }
  return rows.sort((a, b) => a.t - b.t);
}

/** Okna (np. kolejne tygodnie) z próbkami; wartości tylko rosnące — jak w statusline. */
function buildWindows(rows) {
  const byWin = new Map();
  for (const r of rows) {
    const id = `${r.key}|${Math.round(r.resetsAt / 3600e3)}`;
    if (!byWin.has(id)) byWin.set(id, { key: r.key, resetsAt: r.resetsAt, points: [] });
    const w = byWin.get(id);
    const last = w.points[w.points.length - 1];
    if (last && r.pct < last.pct) continue;
    w.points.push({ t: r.t, pct: r.pct });
  }
  return [...byWin.values()].filter((w) => DURATIONS[w.key]);
}

/** Dzienne zużycie (punkty procentowe) dla okna tygodniowego, z podziałem na dni kalendarzowe. */
function dailyUsage(win) {
  const out = [];
  let prevPct = 0;
  const byDay = new Map();
  for (const p of win.points) {
    const d = new Date(p.t);
    d.setHours(0, 0, 0, 0);
    byDay.set(d.getTime(), p.pct);
  }
  for (const [day, pct] of [...byDay.entries()].sort((a, b) => a[0] - b[0])) {
    out.push({ day, used: Math.max(0, pct - prevPct) });
    prevPct = pct;
  }
  return out;
}

function buildData(rows, nowMs) {
  const windows = buildWindows(rows);
  const weeks = windows.filter((w) => w.key === 'seven_day').sort((a, b) => a.resetsAt - b.resetsAt);
  const current = weeks.find((w) => w.resetsAt > nowMs) || weeks[weeks.length - 1];
  const previous = weeks.filter((w) => w !== current).slice(-4);
  const dur = DURATIONS.seven_day;
  const toSeries = (w) => ({
    label: new Date(w.resetsAt - dur).toLocaleDateString(advisor.LANG === 'pl' ? 'pl-PL' : 'en-GB', { day: '2-digit', month: '2-digit' }),
    resetsAt: w.resetsAt,
    points: w.points.map((p) => ({ x: (p.t - (w.resetsAt - dur)) / 86400e3, y: p.pct, t: p.t })),
  });
  let forecast = null;
  if (current) {
    const last = current.points[current.points.length - 1];
    const fc = advisor.forecastWindow({
      pct: last.pct, resetsAtMs: current.resetsAt, durationMs: dur, nowMs: Math.max(last.t, Math.min(nowMs, current.resetsAt - 1)),
      samples: current.points.map((p) => [p.t, p.pct]),
    });
    forecast = { text: fc.text, color: fc.color, projected: fc.projected, exhaustDay: fc.exhaustAt ? (fc.exhaustAt - (current.resetsAt - dur)) / 86400e3 : null };
  }
  return {
    lang: advisor.LANG,
    generatedAt: nowMs,
    current: current ? toSeries(current) : null,
    previous: previous.map(toSeries),
    daily: current ? dailyUsage(current) : [],
    dailyBudget: current
      ? (() => {
          const last = current.points[current.points.length - 1];
          const daysLeft = Math.max(1, (current.resetsAt - nowMs) / 86400e3);
          return (100 - last.pct) / daysLeft;
        })()
      : null,
    forecast,
  };
}

const HTML = (data) => `<!doctype html>
<html lang="${data.lang}"><head><meta charset="utf-8">
<title>Claude Code — ${data.lang === 'pl' ? 'zużycie limitu' : 'limit usage'}</title>
<style>
:root{--surface:#fff;--page:#f9f9f9;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--s1:#257de0;--past:#b3b3b3;--warn:#dc3c3d}
@media (prefers-color-scheme:dark){:root{--surface:#191919;--page:#0b0b0b;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--s1:#338ced;--past:#5a5a5a;--warn:#eb6263}}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.45 system-ui,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:24px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--ink2);margin:0 0 20px}
.card{background:var(--surface);border-radius:10px;padding:16px 18px;margin-bottom:18px}
.card h2{font-size:15px;margin:0 0 2px}.card p{margin:0 0 10px;color:var(--ink2)}
.legend{display:flex;gap:16px;flex-wrap:wrap;color:var(--ink2);font-size:12px;margin-bottom:6px}
.legend i{display:inline-block;width:14px;height:0;border-top:2px solid;vertical-align:middle;margin-right:6px}
svg{display:block;width:100%;height:auto;overflow:visible}
.tick{fill:var(--ink2);font-size:11px}.grid{stroke:var(--grid)}.axis{stroke:var(--axis)}
#tip{position:fixed;pointer-events:none;background:var(--surface);color:var(--ink);border:1px solid var(--axis);border-radius:6px;padding:6px 8px;font-size:12px;display:none;box-shadow:0 2px 8px rgba(0,0,0,.15)}
table{border-collapse:collapse;font-size:12px;margin-top:8px}td,th{padding:2px 10px;text-align:right;border-bottom:1px solid var(--grid)}
summary{cursor:pointer;color:var(--ink2);font-size:12px}
</style></head><body><main>
<h1 id="title"></h1><p class="sub" id="sub"></p>
<div class="card"><h2 id="h-week"></h2><p id="p-week"></p><div class="legend" id="lg"></div><svg id="week" viewBox="0 0 900 340"></svg>
<details><summary id="tbl-week-s"></summary><div id="tbl-week"></div></details></div>
<div class="card"><h2 id="h-day"></h2><p id="p-day"></p><svg id="day" viewBox="0 0 900 260"></svg>
<details><summary id="tbl-day-s"></summary><div id="tbl-day"></div></details></div>
</main><div id="tip"></div>
<script>
const D = ${JSON.stringify(data)};
const PL = D.lang === 'pl';
const L = PL ? {
  title:'Zużycie tygodniowego limitu Claude Code', sub:'Odczyty ze wszystkich terminali na tym komputerze (procent jest wspólny dla konta).',
  hWeek:'Tydzień po tygodniu', pWeek:'Procent limitu od początku okna. Linia przerywana = równe tempo do resetu.',
  cur:'bieżący tydzień', past:'poprzednie tygodnie', pace:'równe tempo', fc:'prognoza',
  hDay:'Zużycie dzienne (bieżący tydzień)', pDay:'Punkty procentowe limitu zużyte danego dnia. Linia = budżet na dzień, żeby zmieścić się do resetu.',
  budget:'budżet / dzień', day:'dzień', used:'zużyto', table:'Pokaż tabelę', none:'Brak danych — statusline jeszcze nie zapisał odczytów.',
  dayN:'dzień', week:'tydzień od'
} : {
  title:'Claude Code weekly limit usage', sub:'Readings from all terminals on this machine (the percentage is account-wide).',
  hWeek:'Week over week', pWeek:'Percent of the limit since the window start. Dashed line = even pace to reset.',
  cur:'current week', past:'previous weeks', pace:'even pace', fc:'forecast',
  hDay:'Daily usage (current week)', pDay:'Limit percentage points used per day. Line = daily budget to last until reset.',
  budget:'budget / day', day:'day', used:'used', table:'Show table', none:'No data yet — the statusline has not logged any readings.',
  dayN:'day', week:'week from'
};
const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent && parent.appendChild(e); return e; };
const fmtT = (t) => new Date(t).toLocaleString(PL ? 'pl-PL' : 'en-GB', { weekday:'short', day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' });
const fmtD = (t) => new Date(t).toLocaleDateString(PL ? 'pl-PL' : 'en-GB', { weekday:'short', day:'2-digit', month:'2-digit' });
const tip = $('tip');
const showTip = (ev, html) => { tip.innerHTML = html; tip.style.display = 'block'; tip.style.left = (ev.clientX + 14) + 'px'; tip.style.top = (ev.clientY + 14) + 'px'; };
const hideTip = () => { tip.style.display = 'none'; };

$('title').textContent = L.title; $('sub').textContent = L.sub;
$('h-week').textContent = L.hWeek; $('p-week').textContent = L.pWeek + (D.forecast && D.forecast.text ? ' ' + L.fc + ': ' + D.forecast.text + '.' : '');
$('h-day').textContent = L.hDay; $('p-day').textContent = L.pDay;
$('tbl-week-s').textContent = L.table; $('tbl-day-s').textContent = L.table;

// --- wykres tygodniowy ---
(function week() {
  const svg = $('week'); const W = 900, H = 340, m = { l: 44, r: 16, t: 10, b: 30 };
  const x = (d) => m.l + (d / 7) * (W - m.l - m.r); const y = (p) => m.t + (1 - p / 100) * (H - m.t - m.b);
  if (!D.current) { el('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'tick' }, svg).textContent = L.none; return; }
  for (let p = 0; p <= 100; p += 25) { el('line', { x1: m.l, x2: W - m.r, y1: y(p), y2: y(p), class: p ? 'grid' : 'axis' }, svg); el('text', { x: m.l - 8, y: y(p) + 4, 'text-anchor': 'end', class: 'tick' }, svg).textContent = p + '%'; }
  for (let d = 0; d <= 7; d++) el('text', { x: x(d), y: H - 8, 'text-anchor': 'middle', class: 'tick' }, svg).textContent = L.dayN + ' ' + d;
  el('line', { x1: x(0), y1: y(0), x2: x(7), y2: y(100), stroke: 'var(--ink2)', 'stroke-width': 1.5, 'stroke-dasharray': '5 5' }, svg);
  const path = (pts) => pts.map((p, i) => (i ? 'L' : 'M') + x(p.x).toFixed(1) + ' ' + y(Math.min(100, p.y)).toFixed(1)).join(' ');
  for (const s of D.previous) el('path', { d: path(s.points), fill: 'none', stroke: 'var(--past)', 'stroke-width': 2, 'stroke-linejoin': 'round' }, svg);
  const cur = D.current; el('path', { d: path(cur.points), fill: 'none', stroke: 'var(--s1)', 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, svg);
  const last = cur.points[cur.points.length - 1];
  if (last && last.x < 7) {
    const f = D.forecast;
    if (f && f.projected != null) { const endY = Math.min(100, f.projected); const endX = f.exhaustDay != null ? Math.min(7, f.exhaustDay) : 7;
      el('line', { x1: x(last.x), y1: y(last.y), x2: x(endX), y2: y(endY), stroke: D.forecast && D.forecast.color === 'red' ? 'var(--warn)' : 'var(--s1)', 'stroke-width': 2, 'stroke-dasharray': '2 4', 'stroke-linecap': 'round' }, svg); }
    el('circle', { cx: x(last.x), cy: y(last.y), r: 5, fill: 'var(--s1)', stroke: 'var(--surface)', 'stroke-width': 2 }, svg);
    el('text', { x: x(last.x) - 9, y: y(last.y) - 8, 'text-anchor': 'end', class: 'tick', style: 'fill:var(--ink)' }, svg).textContent = Math.round(last.y) + '%';
  }
  // crosshair + tooltip
  const hair = el('line', { y1: m.t, y2: H - m.b, stroke: 'var(--axis)', visibility: 'hidden' }, svg);
  const hit = el('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: 'transparent' }, svg);
  const all = [{ s: cur, name: L.cur }, ...D.previous.map((s) => ({ s, name: L.week + ' ' + s.label }))];
  hit.addEventListener('mousemove', (ev) => {
    const r = svg.getBoundingClientRect(); const px = (ev.clientX - r.left) * (W / r.width); const d = ((px - m.l) / (W - m.l - m.r)) * 7;
    hair.setAttribute('x1', px); hair.setAttribute('x2', px); hair.setAttribute('visibility', 'visible');
    const rows = all.map(({ s, name }) => { let best = null; for (const p of s.points) if (p.x <= d) best = p; return best ? name + ': <b>' + Math.round(best.y) + '%</b> <span style="opacity:.7">(' + fmtT(best.t) + ')</span>' : null; }).filter(Boolean);
    rows.push(L.pace + ': ' + Math.round((d / 7) * 100) + '%');
    showTip(ev, rows.join('<br>'));
  });
  hit.addEventListener('mouseleave', () => { hair.setAttribute('visibility', 'hidden'); hideTip(); });
  $('lg').innerHTML = '<span><i style="border-color:var(--s1)"></i>' + L.cur + '</span>' + (D.previous.length ? '<span><i style="border-color:var(--past)"></i>' + L.past + '</span>' : '') + '<span><i style="border-color:var(--ink2);border-top-style:dashed"></i>' + L.pace + '</span><span><i style="border-color:var(--s1);border-top-style:dotted"></i>' + L.fc + '</span>';
  $('tbl-week').innerHTML = '<table><tr><th>' + L.week + '</th><th>%</th><th></th></tr>' + all.map(({ s, name }) => { const p = s.points[s.points.length - 1]; return '<tr><td>' + name + '</td><td>' + Math.round(p.y) + '%</td><td>' + fmtT(p.t) + '</td></tr>'; }).join('') + '</table>';
})();

// --- zużycie dzienne ---
(function day() {
  const svg = $('day'); const W = 900, H = 260, m = { l: 44, r: 16, t: 10, b: 30 };
  if (!D.daily.length) { el('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'tick' }, svg).textContent = L.none; return; }
  const maxY = Math.max(5, D.dailyBudget || 0, ...D.daily.map((d) => d.used)) * 1.15;
  const y = (v) => m.t + (1 - v / maxY) * (H - m.t - m.b); const n = D.daily.length; const bw = (W - m.l - m.r) / Math.max(n, 7);
  const step = maxY > 40 ? 10 : maxY > 20 ? 5 : 2;
  for (let v = 0; v <= maxY; v += step) { el('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v ? 'grid' : 'axis' }, svg); el('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' }, svg).textContent = v + '%'; }
  D.daily.forEach((d, i) => {
    const bx = m.l + i * bw + 6, w = bw - 12, top = y(d.used), h = y(0) - top;
    const over = D.dailyBudget && d.used > D.dailyBudget;
    el('path', { d: 'M' + bx + ' ' + y(0) + 'V' + (top + Math.min(4, h)) + 'q0 -4 4 -4h' + (w - 8) + 'q4 0 4 4V' + y(0) + 'Z', fill: over ? 'var(--warn)' : 'var(--s1)' }, svg);
    el('text', { x: bx + w / 2, y: H - 8, 'text-anchor': 'middle', class: 'tick' }, svg).textContent = fmtD(d.day);
    const hit = el('rect', { x: m.l + i * bw, y: m.t, width: bw, height: H - m.t - m.b, fill: 'transparent' }, svg);
    hit.addEventListener('mousemove', (ev) => showTip(ev, fmtD(d.day) + '<br>' + L.used + ': <b>' + d.used.toFixed(1) + '%</b>' + (D.dailyBudget ? '<br>' + L.budget + ': ' + D.dailyBudget.toFixed(1) + '%' : '')));
    hit.addEventListener('mouseleave', hideTip);
  });
  if (D.dailyBudget) { el('line', { x1: m.l, x2: W - m.r, y1: y(D.dailyBudget), y2: y(D.dailyBudget), stroke: 'var(--ink2)', 'stroke-width': 1.5, 'stroke-dasharray': '5 5' }, svg);
    el('text', { x: W - m.r, y: y(D.dailyBudget) - 6, 'text-anchor': 'end', class: 'tick' }, svg).textContent = L.budget + ' ' + D.dailyBudget.toFixed(1) + '%'; }
  $('tbl-day').innerHTML = '<table><tr><th>' + L.day + '</th><th>' + L.used + '</th></tr>' + D.daily.map((d) => '<tr><td>' + fmtD(d.day) + '</td><td>' + d.used.toFixed(1) + '%</td></tr>').join('') + '</table>';
})();
</script></body></html>`;

function openFile(file) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
}

function runChart({ open = true, out } = {}) {
  const file = advisor.LOG_FILE;
  if (!fs.existsSync(file)) {
    console.log(`No readings yet in ${file}. Use Claude Code for a while, then run again.`);
    return;
  }
  const data = buildData(readLog(file), Date.now());
  const target = out || path.join(advisor.DATA_DIR, 'chart.html');
  fs.writeFileSync(target, HTML(data));
  console.log(target);
  if (open) openFile(target);
}

module.exports = { runChart, buildData, readLog };
