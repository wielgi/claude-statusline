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

const T = {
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
}[LANG];

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

function fmtWhen(ms) {
  const d = new Date(ms);
  const locale = LANG === 'pl' ? 'pl-PL' : 'en-GB';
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

/** Zapas (punkty %) wymagany przy danej części okna do resetu: 20 × część, min. 2. */
function safetyMargin(leftFraction) {
  const max = envNumber('CLAUDE_STATUSLINE_MARGIN', 20);
  return Math.max(2, max * Math.min(1, Math.max(0, leftFraction)));
}

function envNumber(name, def) {
  const n = parseFloat(String(process.env[name] ?? '').replace(/_/g, ''));
  return Number.isFinite(n) ? n : def;
}

/**
 * @returns {{ color: 'red'|'yellow'|'green'|null, text: string, status: string, headroom: number|null }}
 */
function forecastWindow({ pct, resetsAtMs, durationMs, nowMs, samples }) {
  const left = resetsAtMs - nowMs;
  const elapsed = durationMs - left;
  const minElapsed = durationMs >= DAY ? 12 * HOUR : 30 * 60 * 1000;
  if (!durationMs || left <= 0) return { color: null, text: '', status: 'none', headroom: null };
  if (elapsed < minElapsed || pct <= 0) return { color: null, text: T.early, status: 'early', headroom: null };

  // Tempo: z historii odczytów wszystkich terminali (ostatnie 24 h, min. 6 h danych),
  // inaczej średnia od początku okna. Czas zegarowy — z nocami i przerwami, tak jak będzie dalej.
  const rate = recentRate(samples, nowMs, pct, durationMs) ?? pct / elapsed;
  const projected = pct + rate * left;
  const parts = [];
  let color;
  let status;
  const allowed = (100 - pct) / left;
  const headroom = rate > 0 ? allowed / rate : null;

  if (projected > 100) {
    const exhaustAt = nowMs + (100 - pct) / rate;
    parts.push(T.runsOut(fmtWhen(exhaustAt), shortDuration(resetsAtMs - exhaustAt)));
    parts.push(T.slow);
    color = 'red';
    status = 'over';
  } else {
    // Wymagany zapas maleje z czasem do resetu: błąd szacunku tempa mnoży się przez pozostały czas,
    // więc 90% prognozy tuż po resecie to większe ryzyko niż te same 90% dzień przed resetem.
    const margin = safetyMargin(left / durationMs);
    parts.push(T.atReset(Math.round(projected)));
    if (projected > 100 - margin) { parts.push(T.tight); status = 'tight'; }
    else if (headroom >= 1.5) { parts.push(T.roomy); status = 'roomy'; }
    else status = 'ok';
    color = status === 'tight' ? 'yellow' : 'green';
  }

  // Dzisiejsze zużycie wobec budżetu na dzień (pozostały limit z początku dnia / dni do resetu).
  if (durationMs >= DAY && samples && samples.length) {
    const dayStart = Math.max(startOfToday(nowMs), resetsAtMs - durationMs);
    // Punkt odniesienia: ostatni odczyt sprzed północy; okno zaczęte dziś liczy od zera.
    // Bez takiego odczytu nie wiemy, ile zużyto dziś — nie zgadujemy.
    const beforeToday = [...samples].reverse().find((s) => s[0] < dayStart);
    const windowStartedToday = resetsAtMs - durationMs >= startOfToday(nowMs);
    const base = beforeToday ? beforeToday[1] : windowStartedToday ? 0 : null;
    if (base != null) {
      const daysLeft = Math.max(1, (resetsAtMs - dayStart) / DAY);
      const budget = (100 - base) / daysLeft;
      parts.push(T.today(round1(Math.max(0, pct - base)), round1(budget)));
    }
  }

  return { color, text: parts.join(' · '), status, headroom, projected, exhaustAt: projected > 100 ? nowMs + (100 - pct) / rate : null };
}

/** Tempo (% / ms) z odczytów z ostatnich 24 h; null, gdy historia krótsza niż 6 h. */
function recentRate(samples, nowMs, pct, durationMs) {
  if (!samples || !samples.length) return null;
  const span = durationMs >= DAY ? DAY : durationMs / 2;
  const minSpan = durationMs >= DAY ? 6 * HOUR : 30 * 60 * 1000;
  const from = samples.find((s) => s[0] >= nowMs - span);
  if (!from || nowMs - from[0] < minSpan) return null;
  return Math.max(0, pct - from[1]) / (nowMs - from[0]);
}

function shortDuration(ms) {
  const h = Math.round(ms / HOUR);
  if (h >= 24) return `${Math.floor(h / 24)}d${h % 24 ? (h % 24) + 'h' : ''}`;
  return `${Math.max(1, h)}h`;
}

// --- podpowiedzi -----------------------------------------------------------------

function explainMiss(cause) {
  const c = String(cause || '').toLowerCase();
  if (/model|effort|thinking/.test(c)) return T.miss.model;
  if (/ttl|expir|idle|timeout/.test(c)) return T.miss.ttl;
  if (/tool|mcp/.test(c)) return T.miss.tools;
  if (/system|claude\.?md|memory|style|setting/.test(c)) return T.miss.system;
  if (/compact/.test(c)) return T.miss.compact;
  return cause;
}

/** Jedna, najważniejsza podpowiedź — albo pusty string. */
function pickTip({ input, nowMs, weekly }) {
  const pc = input.prompt_cache || {};
  const cw = input.context_window || {};
  const ctxTokens = pc.recache_tokens_if_cold || cw.total_input_tokens || 0;

  if (weekly && weekly.status === 'over') return { color: 'red', text: T.tipLimit };

  if (pc.caching_observed) {
    const left = pc.expires_at ? pc.expires_at * 1000 - nowMs : null;
    if ((pc.warm === false || (left != null && left <= 0)) && ctxTokens >= 50_000) {
      return { color: 'yellow', text: T.tipCold(fmtTokens(ctxTokens)) };
    }
    if (left != null && left > 0 && left < 5 * 60 * 1000 && ctxTokens >= 100_000) {
      return { color: 'yellow', text: T.tipExpiring(`${Math.ceil(left / 60000)}m`, fmtTokens(ctxTokens)) };
    }
    const missAt = pc.last_miss_at ? (pc.last_miss_at > 1e12 ? pc.last_miss_at : pc.last_miss_at * 1000) : null;
    if (pc.last_miss_cause && missAt && nowMs - missAt < 10 * 60 * 1000) {
      return { color: 'yellow', text: T.tipMiss(explainMiss(pc.last_miss_cause)) };
    }
  }

  if (ctxTokens >= 400_000 || (cw.used_percentage || 0) >= 60) {
    return { color: 'yellow', text: T.tipBigCtx(fmtTokens(ctxTokens)) };
  }
  if (weekly && weekly.status === 'roomy' && weekly.headroom >= 2) return { color: 'green', text: T.tipRoomy };
  return null;
}

module.exports = {
  DATA_DIR,
  LOG_FILE,
  T,
  LANG,
  fmtTokens,
  loadHistory,
  saveHistory,
  recordSample,
  forecastWindow,
  pickTip,
};
