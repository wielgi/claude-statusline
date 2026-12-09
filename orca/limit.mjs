// Tygodniowy limit Claude + prognoza na dzień resetu — część wtyczki Orca niezależna od Orki
// (da się ją wywołać z Node bez hosta). Prognozę liczy ten sam `advisor.js` co statusline,
// a odczyty trafiają do wspólnej historii `~/.claude/statusline`, więc tempo jest liczone
// z pracy we wszystkich terminalach i w Orce razem.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const advisor = require('../src/advisor.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const KEY = 'seven_day';

// Dymek paska stanu Orki mieści najwyżej 256 znaków — teksty krótkie, całość przycinana.
const TOOLTIP_MAX = 256;

const TEXT = {
  pl: {
    noData: 'brak danych',
    noDataTip: 'Brak odczytu limitu: API nie odpowiada, a statusline nic jeszcze nie zapisał.',
    weekly: (pct, at, left) => `Tydzień ${pct}% · reset ${at} (za ${left})`,
    projected: (p) => `Prognoza ~${p}%`,
    runsOutAt: (at) => `Skończy się ~${at}`,
    early: 'Za wcześnie na prognozę',
    warnAbove: (p) => `ostrzeżenie od ${p}%`,
    today: (used, budget) => `Dziś ${used}% z ${budget}%`,
    hours: (h, d) => `Praca ${h}, dni ${d}`,
    clock: 'Czas zegarowy',
    fromApi: (t) => `API ${t}`,
    fromLog: (t, why) => `Odczyt z ${t}, API: ${why}`,
    runsOut: (at) => `koniec ~${at}`,
    todayShort: (used, budget) => `${used}% z ${budget}%`,
    why: {
      'no-credentials': 'brak .credentials.json',
      'token-expired': 'token wygasł',
      'http-401': 'token nieważny',
      'http-429': 'za dużo zapytań',
      network: 'brak sieci',
    },
  },
  en: {
    noData: 'no data',
    noDataTip: 'No limit reading: the API does not answer and the statusline has logged nothing yet.',
    weekly: (pct, at, left) => `Week ${pct}% · resets ${at} (in ${left})`,
    projected: (p) => `Forecast ~${p}%`,
    runsOutAt: (at) => `Runs out ~${at}`,
    early: 'Too early to forecast',
    warnAbove: (p) => `warning from ${p}%`,
    today: (used, budget) => `Today ${used}% of ${budget}%`,
    hours: (h, d) => `Work ${h}, days ${d}`,
    clock: 'Clock time',
    fromApi: (t) => `API ${t}`,
    fromLog: (t, why) => `Reading from ${t}, API: ${why}`,
    runsOut: (at) => `ends ~${at}`,
    todayShort: (used, budget) => `${used}% of ${budget}%`,
    why: {
      'no-credentials': 'no .credentials.json',
      'token-expired': 'token expired',
      'http-401': 'token rejected',
      'http-429': 'rate limited',
      network: 'offline',
    },
  },
};

const OTHER_WINDOWS = {
  five_hour: '5h',
  seven_day_opus: 'Opus (wk)',
  seven_day_sonnet: 'Sonnet (wk)',
};

const TONE = { green: 'success', yellow: 'warning', red: 'danger' };
const ICON = { green: 'gauge', yellow: 'warning', red: 'error' };

function credentialsFile(configDir) {
  const dir = configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, '.credentials.json');
}

/**
 * Pobiera zużycie z API — wyłącznie odczyt, tym samym tokenem co Claude Code i Orca.
 * Tokenu nie odświeżamy: odświeżenie wydaje nową parę i unieważnia starą, którą trzyma Claude Code.
 * @returns {Promise<{ ok: true, data: object } | { ok: false, reason: string }>}
 */
export async function fetchUsage({ configDir, nowMs = Date.now(), fetchImpl = fetch } = {}) {
  let oauth;
  try {
    oauth = JSON.parse(fs.readFileSync(credentialsFile(configDir), 'utf8')).claudeAiOauth;
  } catch {
    return { ok: false, reason: 'no-credentials' };
  }
  if (!oauth || !oauth.accessToken) return { ok: false, reason: 'no-credentials' };
  if (oauth.expiresAt && oauth.expiresAt <= nowMs) return { ok: false, reason: 'token-expired' };
  try {
    const res = await fetchImpl(USAGE_URL, {
      headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // `Retry-After` w sekundach — worker nie pyta wcześniej (429 przy zbyt częstych zapytaniach).
      const retryAfterMs = (parseInt(res.headers.get('retry-after') || '', 10) || 0) * 1000;
      return { ok: false, reason: `http-${res.status}`, retryAfterMs };
    }
    return { ok: true, data: await res.json(), fetchedAt: nowMs };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

function percentOf(w) {
  if (!w || typeof w !== 'object') return null;
  const p = typeof w.utilization_precise === 'number' ? w.utilization_precise : w.utilization;
  return typeof p === 'number' && Number.isFinite(p) ? p : null;
}

export function langOf(setting) {
  return setting === 'pl' || setting === 'en' ? setting : advisor.LANG;
}

function scheduleOf(settings) {
  const hours = String(settings.activeHours ?? '').trim();
  if (!hours) return null;
  return advisor.parseActiveSchedule(hours, String(settings.activeDays ?? '').trim() || '1-7');
}

function clip(s, max) {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function fmtPct(p) {
  return String(Math.round(p));
}

function fmtClock(ms, lang) {
  return new Date(ms).toLocaleTimeString(lang === 'pl' ? 'pl-PL' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
}

/**
 * Jeden przebieg: odczyt (API, a bez niego ostatni zapis w historii), zapis do wspólnej historii,
 * prognoza i gotowy element paska stanu.
 * @returns {{ text: string, tone: string, tooltip: string, source: 'api'|'log'|'none' }}
 */
export function buildStatus({ usage, settings = {}, nowMs = Date.now() }) {
  const lang = langOf(settings.language);
  const t = TEXT[lang];
  const sched = scheduleOf(settings);
  const margin = typeof settings.margin === 'number' ? settings.margin : undefined;

  const history = advisor.loadHistory();
  let pct = null;
  let resetsAtMs = null;
  let source = 'none';
  let readAt = nowMs;

  const week = usage.ok ? usage.data[KEY] : null;
  if (week && percentOf(week) != null && week.resets_at) {
    pct = percentOf(week);
    // API podaje np. 06:59:59.73 — do pełnej minuty, tak jak `resets_at` w statusline.
    resetsAtMs = Math.round(Date.parse(week.resets_at) / 60_000) * 60_000;
    source = 'api';
    readAt = usage.fetchedAt || nowMs;
  }

  let samples;
  if (source === 'api') {
    samples = advisor.recordSample(history, KEY, resetsAtMs, WEEK, nowMs, pct, { sessionId: 'orca', model: '' });
    advisor.saveHistory(history);
  } else {
    // Bez API: ostatni odczyt, który statusline (albo wcześniejszy przebieg) zapisał w historii.
    const w = history.windows && history.windows[KEY];
    const last = w && w.samples && w.samples[w.samples.length - 1];
    if (last && w.resetsAt > nowMs) {
      pct = last[1];
      resetsAtMs = w.resetsAt;
      readAt = last[0];
      samples = w.samples;
      source = 'log';
    }
  }

  if (source === 'none') {
    return { text: t.noData, tone: 'neutral', icon: 'gauge', tooltip: clip(t.noDataTip, TOOLTIP_MAX), source };
  }

  // Procent tylko rośnie w oknie — najświeższy może pochodzić z odczytu innego terminala.
  const freshest = samples.reduce((m, s) => Math.max(m, s[1]), pct);
  const fc = advisor.forecastWindow(
    { pct: freshest, resetsAtMs, durationMs: WEEK, nowMs, samples },
    { sched, margin, lang }
  );

  let text = `${fmtPct(freshest)}%`;
  if (fc.status === 'over' && fc.exhaustAt) text += ` → ${t.runsOut(advisor.fmtWhen(fc.exhaustAt, lang))}`;
  else if (typeof fc.projected === 'number') text += ` → ~${fmtPct(fc.projected)}%`;
  if (fc.today) text += ` (${t.todayShort(advisor.round1(fc.today.used), advisor.round1(fc.today.budget))})`;

  // Dymek: stan, prognoza z progiem i radą, dzisiejszy budżet, pozostałe okna, harmonogram i źródło.
  const advice = { roomy: advisor.TEXTS[lang].roomy, tight: advisor.TEXTS[lang].tight, over: advisor.TEXTS[lang].slow };
  let forecastLine = t.early;
  if (fc.status === 'over' && fc.exhaustAt) forecastLine = `${t.runsOutAt(advisor.fmtWhen(fc.exhaustAt, lang))} · ${advice.over}`;
  else if (typeof fc.projected === 'number') {
    forecastLine = [
      t.projected(fmtPct(fc.projected)),
      typeof fc.warnAbove === 'number' ? t.warnAbove(Math.round(fc.warnAbove)) : null,
      advice[fc.status],
    ].filter(Boolean).join(' · ');
  }
  const lines = [
    t.weekly(fmtPct(freshest), advisor.fmtWhen(resetsAtMs, lang), advisor.shortDuration(resetsAtMs - nowMs)),
    forecastLine,
  ];
  if (fc.today) lines.push(t.today(advisor.round1(fc.today.used), advisor.round1(fc.today.budget)));
  if (usage.ok) {
    const others = Object.entries(OTHER_WINDOWS)
      .map(([key, label]) => [label, percentOf(usage.data[key])])
      .filter(([, p]) => p != null)
      .map(([label, p]) => `${label} ${fmtPct(p)}%`);
    if (others.length) lines.push(others.join(' · '));
  }
  const schedule = sched ? t.hours(settings.activeHours, settings.activeDays || '1-7') : t.clock;
  const from = source === 'api'
    ? t.fromApi(fmtClock(readAt, lang))
    : t.fromLog(fmtClock(readAt, lang), t.why[usage.reason] || usage.reason);
  lines.push(`${schedule} · ${from}`);

  return {
    text,
    tone: TONE[fc.color] || 'neutral',
    icon: ICON[fc.color] || 'gauge',
    // Orca rysuje dymek jako zwykły tekst bez zachowania nowych linii — sekcje rozdziela kreska.
    tooltip: clip(lines.join(' | '), TOOLTIP_MAX),
    source,
    forecast: fc,
  };
}
