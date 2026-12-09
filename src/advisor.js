'use strict';

// Prognoza limitów i podpowiedzi, jak oszczędzać zużycie.
// Wszystko liczone z danych, które Claude Code przysyła w wejściu statusline,
// plus lokalna historia odczytów limitu (żeby wiedzieć, ile zużyto dzisiaj).

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Stan (próbki bieżącego okna) i trwały log odczytów — w katalogu domowym, więc wspólne dla
// wszystkich terminali i worktree na tym komputerze.
const DATA_DIR = process.env.CLAUDE_STATUSLINE_DIR || path.join(os.homedir(), '.claude', 'statusline');
const HISTORY_FILE = path.join(DATA_DIR, 'limits-state.json');
const LOG_FILE = path.join(DATA_DIR, 'limits.csv');
// Rozmiar okna kontekstu per model — zna go tylko wejście statusline; wtyczka Orca czyta go stąd.
const CONTEXT_WINDOWS_FILE = path.join(DATA_DIR, 'context-windows.json');
const LOG_HEADER = 'timestamp,window,used_percentage,resets_at,session_id,model,context_tokens\n';
const SAMPLE_EVERY_MS = 5 * 60 * 1000;

function detectLang() {
  const forced = (process.env.CLAUDE_STATUSLINE_LANG || '').toLowerCase();
  if (forced === 'pl' || forced === 'en') return forced;
  try {
    if (Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('pl')) return 'pl';
  } catch {}
  return /^pl/i.test(process.env.LANG || '') ? 'pl' : 'en';
}

const LANG = detectLang();

const TEXTS = {
  pl: {
    resets: 'reset za',
    early: 'za wcześnie na prognozę',
    atReset: (p) => `~${p}% przy resecie`,
    runsOut: (when, early) => `skończy się ~${when} (${early} przed resetem)`,
    today: (used, budget) => `dziś ${used}% z ${budget}%`,
    roomy: 'możesz dołożyć agentów',
    tight: 'na styk',
    slow: 'zwolnij',
    cacheCold: 'cache zimny',
    tipLimit:
      'Limit skończy się przed resetem: mniej równoległych agentów, effort medium, ' +
      'Sonnet/Haiku do prostych zadań i subagentów, krótsze wątki (/clear przy zmianie tematu).',
    tipCold: (tok) =>
      `Cache wygasł — następna wiadomość wczyta od nowa ~${tok} tok. ` +
      'Przed dłuższą przerwą zrób /compact albo zacznij nową sesję od krótkiego podsumowania.',
    tipExpiring: (left, tok) =>
      `Cache wygaśnie za ${left} — dokończ wątek teraz; po przerwie ~${tok} tok. wczyta się od nowa.`,
    tipMiss: (why) => `Cache utracony: ${why}`,
    tipBigCtx: (tok) =>
      `Kontekst ~${tok} tok. — każda wiadomość czyta go w całości. ` +
      '/compact albo /clear przy zmianie tematu; duże pliki czytaj fragmentami.',
    tipRoomy: 'Duży zapas tygodniowego limitu — dobry moment na równoległych agentów albo wyższy effort.',
    miss: {
      model: 'zmiana modelu albo effortu przebudowuje cache — zmieniaj na początku nowego wątku',
      ttl: 'przerwa dłuższa niż czas życia cache — przed przerwą /compact',
      tools: 'zmiana narzędzi / serwerów MCP w trakcie sesji kasuje cache',
      system: 'zmiana CLAUDE.md, stylu odpowiedzi albo ustawień w trakcie sesji kasuje cache',
      compact: 'kompaktowanie kontekstu — po nim cache buduje się od nowa',
    },
  },
  en: {
    resets: 'resets',
    early: 'too early to forecast',
    atReset: (p) => `~${p}% at reset`,
    runsOut: (when, early) => `runs out ~${when} (${early} before reset)`,
    today: (used, budget) => `today ${used}% of ${budget}%`,
    roomy: 'room for more agents',
    tight: 'on the edge',
    slow: 'slow down',
    cacheCold: 'cache cold',
    tipLimit:
      'Limit will run out before reset: fewer parallel agents, medium effort, ' +
      'Sonnet/Haiku for simple tasks and subagents, shorter threads (/clear when switching topics).',
    tipCold: (tok) =>
      `Cache expired — next message re-reads ~${tok} tokens. ` +
      'Before a long break run /compact or start a fresh session from a short summary.',
    tipExpiring: (left, tok) =>
      `Cache expires in ${left} — finish the thread now; after a break ~${tok} tokens are re-read.`,
    tipMiss: (why) => `Cache lost: ${why}`,
    tipBigCtx: (tok) =>
      `Context ~${tok} tokens — every message re-reads all of it. ` +
      '/compact or /clear when switching topics; read big files in parts.',
    tipRoomy: 'Plenty of weekly headroom — good time for parallel agents or higher effort.',
    miss: {
      model: 'switching model or effort rebuilds the cache — switch at the start of a new thread',
      ttl: 'break longer than the cache TTL — /compact before breaks',
      tools: 'changing tools / MCP servers mid-session drops the cache',
      system: 'editing CLAUDE.md, output style or settings mid-session drops the cache',
      compact: 'context compaction — the cache is rebuilt afterwards',
    },
  },
};

const T = TEXTS[LANG];

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

function fmtWhen(ms, lang = LANG) {
  const d = new Date(ms);
  const locale = lang === 'pl' ? 'pl-PL' : 'en-GB';
  const day = d.toLocaleDateString(locale, { weekday: 'short' }).replace('.', '');
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return `${day} ${time}`;
}

function round1(x) {
  return x >= 10 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, '');
}

// --- historia odczytów limitu -------------------------------------------------

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return { windows: {} }; }
}

function saveHistory(h) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(h));
  } catch {}
}

// --- rozmiar okna kontekstu per model ---------------------------------------------

function loadContextWindows() {
  try { return JSON.parse(fs.readFileSync(CONTEXT_WINDOWS_FILE, 'utf8')) || {}; } catch { return {}; }
}

/** Zapisuje rozmiar okna dla modelu (id bez sufiksu `[1m]`), tylko gdy się zmienił. */
function rememberContextWindow(modelId, size) {
  if (!modelId || !(size > 0)) return;
  const key = String(modelId).replace(/\[1m\]$/i, '');
  const known = loadContextWindows();
  if (known[key] === size) return;
  known[key] = size;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONTEXT_WINDOWS_FILE, JSON.stringify(known, null, 2));
  } catch {}
}

function appendLog(row) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const fresh = !fs.existsSync(LOG_FILE);
    const csv = row.map((v) => (v == null ? '' : String(v).replace(/[,\n]/g, ' '))).join(',') + '\n';
    fs.appendFileSync(LOG_FILE, (fresh ? LOG_HEADER : '') + csv);
  } catch {}
}

/**
 * Dopisuje odczyt (co 5 min albo przy zmianie %) do stanu i do trwałego logu; zwraca próbki bieżącego okna.
 * `meta`: { sessionId, model, contextTokens } — tylko do logu.
 */
function recordSample(history, key, resetsAtMs, durationMs, nowMs, pct, meta = {}) {
  let w = history.windows[key];
  // Ten sam reset (± 1 h tolerancji na ewentualne drgania wartości z serwera) = to samo okno.
  if (!w || Math.abs(w.resetsAt - resetsAtMs) >= HOUR) w = history.windows[key] = { resetsAt: resetsAtMs, samples: [] };
  // Procent jest z serwera, wspólny dla wszystkich terminali i komputerów na koncie; w oknie
  // tylko rośnie. Terminal, który dawno nie pytał API, przysyła starszą (niższą) wartość — pomijamy ją.
  const last = w.samples[w.samples.length - 1];
  if (last && pct < last[1]) return w.samples;
  if (!last || nowMs - last[0] >= SAMPLE_EVERY_MS || last[1] !== pct) {
    w.samples.push([nowMs, pct]);
    appendLog([
      new Date(nowMs).toISOString(), key, pct, new Date(resetsAtMs).toISOString(),
      meta.sessionId, meta.model, meta.contextTokens,
    ]);
  }
  const windowStart = durationMs ? resetsAtMs - durationMs : nowMs - 8 * DAY;
  w.samples = w.samples.filter((s) => s[0] >= windowStart).slice(-3000);
  return w.samples;
}

function startOfToday(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// --- prognoza ------------------------------------------------------------------

const MIN_MARGIN = 2;
// Ostatnia 1/7 okna (w tygodniowym: ostatni dzień) ma już tylko minimalny zapas.
const LAST_STRETCH = 1 / 7;

/**
 * Zapas (punkty %) wymagany przy danej części okna do resetu. Błąd szacunku tempa mnoży się przez
 * pozostały czas: tuż po resecie `max` (20 — żółto od prognozy 80%), dzień po resecie ~17 (od 83%),
 * w połowie tygodnia ~10 (od 90%), od ostatniego dnia 2 (98% jeszcze bezpieczne). Liniowo pomiędzy.
 */
function safetyMargin(leftFraction, max = envNumber('CLAUDE_STATUSLINE_MARGIN', 20)) {
  const f = Math.min(1, Math.max(0, (leftFraction - LAST_STRETCH) / (1 - LAST_STRETCH)));
  return Math.max(MIN_MARGIN, MIN_MARGIN + (max - MIN_MARGIN) * f);
}

function envNumber(name, def) {
  const n = parseFloat(String(process.env[name] ?? '').replace(/_/g, ''));
  return Number.isFinite(n) ? n : def;
}

// --- godziny pracy -----------------------------------------------------------------
// Bez nich prognoza tygodniowa liczy czas zegarowy: 6 h pracy z rana rozciąga na noce i weekend
// i straszy, że limit skończy się dzień przed resetem. Z nimi tempo i czas do resetu liczą się
// wyłącznie w godzinach pracy (czas lokalny).

/** "8", "8:30" → ms od północy; null przy błędzie. */
function parseClock(s) {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(String(s).trim());
  if (!m) return null;
  const h = +m[1];
  const min = +(m[2] || 0);
  if (h > 24 || min > 59 || h * HOUR + min * 60000 > DAY) return null;
  return h * HOUR + min * 60000;
}

/** `CLAUDE_STATUSLINE_ACTIVE_HOURS` = "8-16", `CLAUDE_STATUSLINE_ACTIVE_DAYS` = "1-5" (1 = pon … 7 = nd). */
function parseActiveSchedule(hoursEnv, daysEnv) {
  const hm = /^\s*([\d:]+)\s*-\s*([\d:]+)\s*$/.exec(hoursEnv || '');
  if (!hm) return null;
  const start = parseClock(hm[1]);
  const end = parseClock(hm[2]);
  if (start == null || end == null || end <= start) return null;
  const days = new Set();
  for (const part of String(daysEnv || '1-7').split(',')) {
    const r = /^\s*([1-7])\s*(?:-\s*([1-7]))?\s*$/.exec(part);
    if (!r) continue;
    for (let d = +r[1]; d <= +(r[2] || r[1]); d++) days.add(d % 7); // getDay(): 0 = niedziela
  }
  return days.size ? { start, end, days } : null;
}

const ACTIVE = parseActiveSchedule(process.env.CLAUDE_STATUSLINE_ACTIVE_HOURS, process.env.CLAUDE_STATUSLINE_ACTIVE_DAYS);

/** Przedziały godzin pracy przecinające [fromMs, toMs]. */
function activeIntervals(fromMs, toMs, sched) {
  const out = [];
  const d = new Date(fromMs);
  d.setHours(0, 0, 0, 0);
  for (; d.getTime() < toMs; d.setDate(d.getDate() + 1)) {
    if (!sched.days.has(d.getDay())) continue;
    const a = Math.max(fromMs, atClock(d, sched.start));
    const b = Math.min(toMs, atClock(d, sched.end));
    if (b > a) out.push([a, b]);
  }
  return out;
}

function atClock(day, ms) {
  const t = new Date(day);
  t.setHours(Math.floor(ms / HOUR), Math.round((ms % HOUR) / 60000), 0, 0);
  return t.getTime();
}

/** Czas między dwiema chwilami: zegarowy albo — z harmonogramem — tylko w godzinach pracy. */
function spanMs(fromMs, toMs, sched) {
  if (toMs <= fromMs) return 0;
  if (!sched) return toMs - fromMs;
  return activeIntervals(fromMs, toMs, sched).reduce((sum, [a, b]) => sum + b - a, 0);
}

/** Chwila, w której od `fromMs` upłynie `needMs` czasu (w godzinach pracy, gdy jest harmonogram). */
function addSpan(fromMs, needMs, sched) {
  if (!sched) return fromMs + needMs;
  let rest = needMs;
  for (let from = fromMs; ; from += 7 * DAY) {
    for (const [a, b] of activeIntervals(from, from + 7 * DAY, sched)) {
      if (b - a >= rest) return a + rest;
      rest -= b - a;
    }
  }
}

/**
 * `opts` nadpisuje ustawienia z env — dla hostów bez tych zmiennych (wtyczka Orca):
 * `sched` (wynik `parseActiveSchedule` albo null = czas zegarowy), `margin` (punkty %), `lang`.
 * @returns {{ color: 'red'|'yellow'|'green'|null, text: string, status: string, headroom: number|null,
 *   projected?: number, exhaustAt?: number|null, today?: { used: number, budget: number },
 *   warnAbove?: number }}
 */
function forecastWindow({ pct, resetsAtMs, durationMs, nowMs, samples }, opts = {}) {
  const lang = TEXTS[opts.lang] ? opts.lang : LANG;
  const T = TEXTS[lang];
  const schedule = 'sched' in opts ? opts.sched : ACTIVE;
  const left = resetsAtMs - nowMs;
  const elapsed = durationMs - left;
  const minElapsed = durationMs >= DAY ? 12 * HOUR : 30 * 60 * 1000;
  if (!durationMs || left <= 0) return { color: null, text: '', status: 'none', headroom: null };
  if (elapsed < minElapsed || pct <= 0) return { color: null, text: T.early, status: 'early', headroom: null };

  // Godziny pracy tylko dla okna tygodniowego (5 h to i tak jedna sesja) i tylko, gdy od początku
  // okna jakieś już były — inaczej zużycie poza godzinami nie miałoby w czym się zmieścić.
  const windowStart = resetsAtMs - durationMs;
  const sched = durationMs >= DAY && schedule && spanMs(windowStart, nowMs, schedule) > 0 ? schedule : null;
  const activeLeft = spanMs(nowMs, resetsAtMs, sched);

  // Tempo: z historii odczytów wszystkich terminali (ostatnie 24 h, min. 6 h danych),
  // inaczej średnia od początku okna. Bez harmonogramu czas zegarowy — z nocami i przerwami,
  // tak jak będzie dalej. Z harmonogramem prognoza zakłada pracę wyłącznie w godzinach pracy:
  // tempo to przyrost w godzinach pracy ÷ czas pracy, a zużycie poza nimi tylko pomniejsza limit
  // (jest już w `pct`) — nie podbija tempa, bo nie da się przewidzieć, czy się powtórzy.
  const offHours = sched && samples ? splitIncrease(samples, windowStart, nowMs, pct, sched).other : 0;
  const rate = recentRate(samples, nowMs, pct, durationMs, sched)
    ?? Math.max(0, pct - offHours) / spanMs(windowStart, nowMs, sched);
  const projected = pct + rate * activeLeft;
  const parts = [];
  let color;
  let status;
  const allowed = activeLeft > 0 ? (100 - pct) / activeLeft : null;
  const headroom = rate > 0 && allowed != null ? allowed / rate : null;
  const exhaustAt = projected > 100 ? addSpan(nowMs, (100 - pct) / rate, sched) : null;
  // Wymagany zapas maleje z czasem do resetu: błąd szacunku tempa mnoży się przez pozostały czas,
  // więc 90% prognozy tuż po resecie to większe ryzyko niż te same 90% dzień przed resetem.
  const warnAbove = 100 - safetyMargin(left / durationMs, opts.margin);

  if (projected > 100) {
    parts.push(T.runsOut(fmtWhen(exhaustAt, lang), shortDuration(resetsAtMs - exhaustAt)));
    parts.push(T.slow);
    color = 'red';
    status = 'over';
  } else {
    parts.push(T.atReset(Math.round(projected)));
    if (projected > warnAbove) { parts.push(T.tight); status = 'tight'; }
    else if (headroom >= 1.5) { parts.push(T.roomy); status = 'roomy'; }
    else status = 'ok';
    color = status === 'tight' ? 'yellow' : 'green';
  }

  // Dzisiejsze zużycie wobec budżetu na dzień (pozostały limit z początku dnia / dni do resetu).
  let today;
  if (durationMs >= DAY && samples && samples.length) {
    const dayStart = Math.max(startOfToday(nowMs), resetsAtMs - durationMs);
    // Punkt odniesienia: ostatni odczyt sprzed północy; okno zaczęte dziś liczy od zera.
    // Bez takiego odczytu nie wiemy, ile zużyto dziś — nie zgadujemy.
    const beforeToday = [...samples].reverse().find((s) => s[0] < dayStart);
    const windowStartedToday = resetsAtMs - durationMs >= startOfToday(nowMs);
    const base = beforeToday ? beforeToday[1] : windowStartedToday ? 0 : null;
    if (base != null) {
      // Z harmonogramem: dni do resetu = godziny pracy do resetu ÷ godziny pracy dzisiaj
      // (dzień wolny liczy się zegarowo — budżet na dzień wolny nie ma sensu).
      const todayActive = sched ? spanMs(startOfToday(nowMs), startOfToday(nowMs) + DAY, sched) : 0;
      const daysLeft = Math.max(1, todayActive > 0
        ? spanMs(dayStart, resetsAtMs, sched) / todayActive
        : (resetsAtMs - dayStart) / DAY);
      const budget = (100 - base) / daysLeft;
      today = { used: Math.max(0, pct - base), budget };
      parts.push(T.today(round1(today.used), round1(budget)));
    }
  }

  return { color, text: parts.join(' · '), status, headroom, projected, exhaustAt, today, warnAbove };
}

/**
 * Tempo (% / ms) z odczytów z ostatnich 24 h; null, gdy historia krótsza niż 6 h
 * (z harmonogramem: niż 6 h pracy — np. w poniedziałek rano zostaje średnia z tygodnia).
 */
function recentRate(samples, nowMs, pct, durationMs, sched) {
  if (!samples || !samples.length) return null;
  const span = durationMs >= DAY ? DAY : durationMs / 2;
  const minSpan = durationMs >= DAY ? 6 * HOUR : 30 * 60 * 1000;
  const from = samples.find((s) => s[0] >= nowMs - span);
  if (!from) return null;
  if (!sched) return nowMs - from[0] < minSpan ? null : Math.max(0, pct - from[1]) / (nowMs - from[0]);
  const active = spanMs(from[0], nowMs, sched);
  if (active < minSpan) return null;
  return splitIncrease(samples, from[0], nowMs, pct, sched).active / active;
}

/**
 * Przyrost % od `fromMs` do teraz rozdzielony na godziny pracy i resztę. Przyrost między dwoma
 * odczytami dzielimy proporcjonalnie do tego, ile czasu między nimi przypada na godziny pracy.
 */
function splitIncrease(samples, fromMs, nowMs, pct, sched) {
  const pts = samples.filter((s) => s[0] >= fromMs && s[0] <= nowMs);
  const last = pts[pts.length - 1];
  if (last && pct > last[1]) pts.push([nowMs, pct]);
  let active = 0;
  let other = 0;
  for (let i = 1; i < pts.length; i++) {
    const [t0, p0] = pts[i - 1];
    const [t1, p1] = pts[i];
    const d = Math.max(0, p1 - p0);
    if (!d) continue;
    const share = t1 > t0 ? spanMs(t0, t1, sched) / (t1 - t0) : 1;
    active += d * share;
    other += d * (1 - share);
  }
  return { active, other };
}

function shortDuration(ms) {
  const h = Math.round(ms / HOUR);
  if (h >= 24) return `${Math.floor(h / 24)}d${h % 24 ? (h % 24) + 'h' : ''}`;
  return `${Math.max(1, h)}h`;
}

// --- podpowiedzi -----------------------------------------------------------------

function explainMiss(cause, T) {
  const c = String(cause || '').toLowerCase();
  if (/model|effort|thinking/.test(c)) return T.miss.model;
  if (/ttl|expir|idle|timeout/.test(c)) return T.miss.ttl;
  if (/tool|mcp/.test(c)) return T.miss.tools;
  if (/system|claude\.?md|memory|style|setting/.test(c)) return T.miss.system;
  if (/compact/.test(c)) return T.miss.compact;
  return cause;
}

/**
 * Jedna, najważniejsza podpowiedź — albo null. `input` ma kształt wejścia statusline
 * (`prompt_cache`, `context_window`); `lang` nadpisuje język z env (wtyczka Orca).
 */
function pickTip({ input, nowMs, weekly, lang }) {
  const T = TEXTS[lang] || TEXTS[LANG];
  const pc = input.prompt_cache || {};
  const cw = input.context_window || {};
  const ctxTokens = pc.recache_tokens_if_cold || cw.total_input_tokens || 0;

  if (weekly && weekly.status === 'over') return { kind: 'limit', color: 'red', text: T.tipLimit };

  if (pc.caching_observed) {
    const left = pc.expires_at ? pc.expires_at * 1000 - nowMs : null;
    if ((pc.warm === false || (left != null && left <= 0)) && ctxTokens >= 50_000) {
      return { kind: 'cold', color: 'yellow', text: T.tipCold(fmtTokens(ctxTokens)) };
    }
    if (left != null && left > 0 && left < 5 * 60 * 1000 && ctxTokens >= 100_000) {
      return { kind: 'expiring', color: 'yellow', text: T.tipExpiring(`${Math.ceil(left / 60000)}m`, fmtTokens(ctxTokens)) };
    }
    const missAt = pc.last_miss_at ? (pc.last_miss_at > 1e12 ? pc.last_miss_at : pc.last_miss_at * 1000) : null;
    if (pc.last_miss_cause && missAt && nowMs - missAt < 10 * 60 * 1000) {
      return { kind: 'miss', color: 'yellow', text: T.tipMiss(explainMiss(pc.last_miss_cause, T)) };
    }
  }

  if (ctxTokens >= 400_000 || (cw.used_percentage || 0) >= 60) {
    return { kind: 'bigctx', color: 'yellow', text: T.tipBigCtx(fmtTokens(ctxTokens)) };
  }
  if (weekly && weekly.status === 'roomy' && weekly.headroom >= 2) return { kind: 'roomy', color: 'green', text: T.tipRoomy };
  return null;
}

module.exports = {
  DATA_DIR,
  LOG_FILE,
  T,
  TEXTS,
  LANG,
  parseActiveSchedule,
  fmtWhen,
  shortDuration,
  round1,
  fmtTokens,
  loadContextWindows,
  rememberContextWindow,
  loadHistory,
  saveHistory,
  recordSample,
  forecastWindow,
  pickTip,
};
