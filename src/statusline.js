'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const advisor = require('./advisor');

const FIVE_H = 5 * 60 * 60 * 1000;
const SEVEN_D = 7 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const CACHE_TTL = 20_000;
const CACHE_FILE = path.join(os.tmpdir(), 'claude-statusline-cache.json');

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function envInt(name, defaultValue) {
  const raw = process.env[name];
  if (raw == null || raw === '') return defaultValue;
  const n = parseInt(String(raw).replace(/_/g, ''), 10);
  return Number.isFinite(n) ? n : defaultValue;
}

function envFloat(name, defaultValue) {
  const raw = process.env[name];
  if (raw == null || raw === '') return defaultValue;
  const n = parseFloat(String(raw).replace(/_/g, ''));
  return Number.isFinite(n) ? n : defaultValue;
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
  });
}

function getCacheCreate(usage) {
  const c = usage.cache_creation_input_tokens;
  if (typeof c === 'number') return c;
  if (c && typeof c === 'object') {
    return Object.values(c).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0);
  }
  return 0;
}

function tokensFromUsage(u) {
  const cacheReadWeight = envFloat('CLAUDE_CACHE_READ_WEIGHT', 1);
  return (
    (u.input_tokens || 0) +
    (u.cache_read_input_tokens || 0) * cacheReadWeight +
    getCacheCreate(u) +
    (u.output_tokens || 0)
  );
}

function findLastUsage(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const CHUNK = 64 * 1024;
    let buf = '';
    let pos = size;
    while (pos > 0) {
      const n = Math.min(CHUNK, pos);
      pos -= n;
      const b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, pos);
      buf = b.toString('utf8') + buf;
      const lines = buf.split('\n');
      for (let i = lines.length - 1; i >= 1; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const o = JSON.parse(line);
          if (o.message && o.message.usage) return o.message.usage;
        } catch {}
      }
      buf = lines[0];
      if (pos === 0) {
        try {
          const o = JSON.parse(buf);
          if (o.message && o.message.usage) return o.message.usage;
        } catch {}
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

function nextWeeklyReset(now) {
  const spec = process.env.CLAUDE_WEEKLY_RESET || 'Fri 07:00';
  const m = spec.match(/^(\w{3})\s+(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const days = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const targetDay = days[m[1].toLowerCase()];
  if (targetDay === undefined) return null;
  const next = new Date(now);
  next.setHours(parseInt(m[2], 10), parseInt(m[3], 10), 0, 0);
  let ahead = (targetDay - next.getDay() + 7) % 7;
  if (ahead === 0 && next.getTime() <= now.getTime()) ahead = 7;
  next.setDate(next.getDate() + ahead);
  return next.getTime();
}

function collectStats() {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return null;

  const now = Date.now();
  const weeklyReset = nextWeeklyReset(new Date(now));
  const weekStart = (weeklyReset || now) - SEVEN_D;
  const lookback = Math.min(weekStart, now - 2 * FIVE_H) - 60_000;

  const fiveHEntries = [];
  let weeklyTokens = 0;

  let projDirs;
  try { projDirs = fs.readdirSync(projectsDir); } catch { return null; }

  for (const projName of projDirs) {
    const projPath = path.join(projectsDir, projName);
    let st;
    try { st = fs.statSync(projPath); } catch { continue; }
    if (!st.isDirectory()) continue;

    let files;
    try { files = fs.readdirSync(projPath); } catch { continue; }

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const fp = path.join(projPath, file);
      let fst;
      try { fst = fs.statSync(fp); } catch { continue; }
      if (fst.mtimeMs < lookback) continue;

      let content;
      try { content = fs.readFileSync(fp, 'utf8'); } catch { continue; }

      for (const line of content.split('\n')) {
        if (!line) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (!o.timestamp) continue;
        const ts = Date.parse(o.timestamp);
        if (!Number.isFinite(ts) || ts < lookback) continue;
        const u = o.message && o.message.usage ? o.message.usage : null;
        const t = u ? tokensFromUsage(u) : 0;
        if (ts >= weekStart) weeklyTokens += t;
        if (ts >= now - 2 * FIVE_H) fiveHEntries.push([ts, t]);
      }
    }
  }

  fiveHEntries.sort((a, b) => a[0] - b[0]);
  let fiveH = null;
  if (fiveHEntries.length > 0) {
    let winStart = null;
    for (const [ts] of fiveHEntries) {
      if (winStart === null || ts - winStart >= FIVE_H) winStart = ts;
    }
    if (winStart !== null && now - winStart < FIVE_H) {
      const winEnd = winStart + FIVE_H;
      let tokens = 0;
      for (const [ts, t] of fiveHEntries) {
        if (ts >= winStart && ts < winEnd) tokens += t;
      }
      fiveH = { winStart, winEnd, tokens };
    }
  }

  return { now, fiveH, weekly: { tokens: weeklyTokens, resetAt: weeklyReset } };
}

function getStatsCached() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (Date.now() - c.cachedAt < CACHE_TTL) return c.stats;
  } catch {}
  const stats = collectStats();
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify({ cachedAt: Date.now(), stats })); } catch {}
  return stats;
}

function fmtDuration(ms) {
  if (ms <= 0) return 'now';
  const total = Math.floor(ms / 60000);
  const days = Math.floor(total / (60 * 24));
  if (days > 0) {
    const h = Math.floor((total - days * 60 * 24) / 60);
    return h > 0 ? `${days}d${h}h` : `${days}d`;
  }
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function colorForCtx(pct) {
  if (pct >= 80) return ANSI.red;
  if (pct >= 50) return ANSI.yellow;
  return ANSI.green;
}

function burnColor(tokens, budget, elapsedMs, remainingMs, opts) {
  const o = opts || {};
  const activeFactor = o.activeFactor != null ? o.activeFactor : 1;
  const minElapsedMs = o.minElapsedMs || 0;
  const redMarginMs = o.redMarginMs != null ? o.redMarginMs : 60 * 60 * 1000;
  const orangeMarginMs = o.orangeMarginMs != null ? o.orangeMarginMs : 30 * 60 * 1000;
  if (tokens <= 0 || elapsedMs < minElapsedMs || remainingMs <= 0 || tokens >= budget) return null;
  const rate = tokens / elapsedMs;
  const projectedAdditional = rate * remainingMs * activeFactor;
  if (tokens + projectedAdditional <= budget) return null;
  const msToExhaust = (budget - tokens) / (rate * activeFactor);
  const marginMs = remainingMs - msToExhaust;
  if (marginMs >= redMarginMs) return ANSI.red;
  if (marginMs >= orangeMarginMs) return ANSI.yellow;
  return null;
}

function bar(pct, width = 12) {
  const filled = Math.min(width, Math.max(0, Math.round((pct * width) / 100)));
  return '\u2588'.repeat(filled) + '\u2591'.repeat(width - filled);
}

function getGitInfo(cwd) {
  if (!cwd) return null;
  const cacheFile = path.join(
    os.tmpdir(),
    'claude-statusline-git-' + Buffer.from(cwd).toString('hex').slice(0, 40) + '.json'
  );
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (Date.now() - c.cachedAt < 5000 && c.cwd === cwd) return c.info;
  } catch {}
  let info = null;
  try {
    const opts = { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 };
    const branch = execSync('git branch --show-current', opts).toString().trim();
    let added = 0, removed = 0;
    try {
      const s = execSync('git diff --shortstat HEAD', opts).toString();
      const a = s.match(/(\d+) insertion/);
      const r = s.match(/(\d+) deletion/);
      if (a) added = parseInt(a[1], 10);
      if (r) removed = parseInt(r[1], 10);
    } catch {}
    let worktreeName = '';
    try {
      const topLevel = execSync('git rev-parse --show-toplevel', opts).toString().trim();
      worktreeName = path.basename(topLevel);
    } catch {}
    info = { branch, added, removed, worktreeName };
  } catch {}
  try { fs.writeFileSync(cacheFile, JSON.stringify({ cachedAt: Date.now(), cwd, info })); } catch {}
  return info;
}

function readEffortLevel(transcriptPath) {
  const sessionEffort = readSessionEffort(transcriptPath);
  if (sessionEffort) return sessionEffort;
  try {
    const settings = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')
    );
    return settings.effortLevel || null;
  } catch {
    return null;
  }
}

function readSessionEffort(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const CHUNK = 64 * 1024;
      let buf = '';
      let pos = size;
      while (pos > 0) {
        const n = Math.min(CHUNK, pos);
        pos -= n;
        const b = Buffer.alloc(n);
        fs.readSync(fd, b, 0, n, pos);
        buf = b.toString('utf8') + buf;
        const lines = buf.split('\n');
        for (let i = lines.length - 1; i >= 1; i--) {
          const line = lines[i].trim();
          if (!line || !line.includes('Set effort level')) continue;
          try {
            const o = JSON.parse(line);
            const text = extractText(o && o.message && o.message.content);
            const m = text.match(/Set effort level to (\w+)/i);
            if (m) return m[1].toLowerCase();
          } catch {}
        }
        buf = lines[0];
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return null;
}

function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c && (c.text || c.content || ''))).join('');
  }
  return '';
}

function effortBadge(effort) {
  if (!effort) return '';
  const reset = ANSI.reset;
  if (effort === 'max') {
    const rainbow = [196, 208, 220, 46, 51, 21, 201];
    const text = '(max)';
    const shift = Math.floor(Date.now() / 200) % rainbow.length;
    let out = ' ';
    for (let i = 0; i < text.length; i++) {
      const c = rainbow[(i + shift) % rainbow.length];
      out += `\x1b[38;5;${c}m${text[i]}${reset}`;
    }
    return out;
  }
  const colors = {
    low: '\x1b[38;5;214m',
    medium: '\x1b[38;5;76m',
    high: '\x1b[38;5;69m',
    xhigh: '\x1b[38;5;141m',
  };
  const c = colors[effort] || ANSI.cyan;
  return ` ${c}(${effort})${reset}`;
}

// Okna limitów, które Claude Code może przysłać w `rate_limits`. Nieznane klucze też są
// pokazywane (etykieta z nazwy klucza), żeby nowy limit pojawił się bez wydania pakietu.
const LIMIT_WINDOWS = {
  five_hour: { icon: '⏰', label: '5h', durationMs: FIVE_H },
  seven_day: { icon: '\u{1F4C5}', label: 'wk', durationMs: SEVEN_D },
  seven_day_opus: { icon: '\u{1F4C5}', label: 'wk opus', durationMs: SEVEN_D },
  seven_day_sonnet: { icon: '\u{1F4C5}', label: 'wk sonnet', durationMs: SEVEN_D },
};

function windowSpec(key) {
  if (LIMIT_WINDOWS[key]) return LIMIT_WINDOWS[key];
  const durationMs = /five_hour/.test(key) ? FIVE_H : /seven_day/.test(key) ? SEVEN_D : null;
  return { icon: '⏳', label: key.replace(/_/g, ' '), durationMs };
}

function limitSegment(spec, pct, tokensOrPct, budget, elapsed, left) {
  const { reset, dim, green } = ANSI;
  const weekly = spec.durationMs === SEVEN_D;
  const c =
    (spec.durationMs
      ? burnColor(tokensOrPct, budget, elapsed, left, weekly
          ? {
              activeFactor: envFloat('CLAUDE_WEEKLY_ACTIVE_FACTOR', 6 / 7),
              minElapsedMs: DAY,
              redMarginMs: DAY,
              orangeMarginMs: 8 * 60 * 60 * 1000,
            }
          : { activeFactor: 1, minElapsedMs: 30 * 60 * 1000 })
      : null) || green;
  const resets = left != null ? ` ${dim}resets ${fmtDuration(left)}${reset}` : '';
  return `${c}${spec.icon} ${spec.label} ${bar(pct)} ${pct}%${reset}${resets}`;
}

const COLOR = { red: ANSI.red, yellow: ANSI.yellow, green: ANSI.green };

/** Zwraca segmenty limitów; `forecasts` zbiera prognozy (klucz okna → wynik) dla podpowiedzi. */
function renderRateLimits(rateLimits, nowMs, forecasts = {}, meta = {}) {
  const parts = [];
  if (rateLimits && typeof rateLimits === 'object') {
    // Claude Code podaje limity sam — pokazujemy dokładnie te, które przysłał (5h zniknął z planów).
    const windows = Object.entries(rateLimits)
      .filter(([, w]) => w && typeof w.used_percentage === 'number')
      .map(([key, w]) => ({ key, spec: windowSpec(key), w }))
      .sort((a, b) => (a.spec.durationMs || Infinity) - (b.spec.durationMs || Infinity));
    const history = advisor.loadHistory();
    for (const { key, spec, w } of windows) {
      let pct = Math.min(999, Math.round(w.used_percentage));
      const resetsAtMs = w.resets_at ? w.resets_at * 1000 : null;
      const left = resetsAtMs != null ? resetsAtMs - nowMs : null;
      if (resetsAtMs == null || !spec.durationMs) {
        parts.push(limitSegment(spec, pct, pct, 100, 0, left));
        continue;
      }
      const samples = advisor.recordSample(history, key, resetsAtMs, spec.durationMs, nowMs, w.used_percentage, meta);
      // Ten terminal mógł dawno nie pytać API — najświeższy procent bywa w odczytach innych terminali.
      const freshest = samples.reduce((m, s) => Math.max(m, s[1]), w.used_percentage);
      pct = Math.min(999, Math.round(freshest));
      const fc = advisor.forecastWindow({ pct: freshest, resetsAtMs, durationMs: spec.durationMs, nowMs, samples });
      forecasts[key] = fc;
      const c = COLOR[fc.color] || ANSI.green;
      const { reset, dim } = ANSI;
      const tail = fc.text ? ` ${dim}→${reset} ${fc.color ? c : dim}${fc.text}${reset}` : '';
      parts.push(
        `${c}${spec.icon} ${spec.label} ${bar(pct)} ${pct}%${reset} ${dim}${advisor.T.resets} ${fmtDuration(left)}${reset}${tail}`
      );
    }
    advisor.saveHistory(history);
    return parts;
  }

  // Brak `rate_limits` (starszy Claude Code, logowanie kluczem API): szacunek z transkryptów,
  // tylko na życzenie — przy obecnych planach budżety tokenów to zgadywanie.
  if (process.env.CLAUDE_STATUSLINE_ESTIMATE !== '1') return parts;
  const stats = getStatsCached();
  if (!stats) return parts;
  if (stats.fiveH) {
    const offsetMin = envInt('CLAUDE_5H_RESET_OFFSET_MINUTES', 0);
    const left = stats.fiveH.winEnd - stats.now + offsetMin * 60_000;
    const budget = envInt('CLAUDE_5H_BUDGET_TOKENS', 190_000_000);
    const pct = Math.min(999, Math.round((stats.fiveH.tokens * 100) / budget));
    parts.push(limitSegment(LIMIT_WINDOWS.five_hour, pct, stats.fiveH.tokens, budget, stats.now - stats.fiveH.winStart, left));
  }
  if (stats.weekly && stats.weekly.resetAt) {
    const left = stats.weekly.resetAt - stats.now;
    const budget = envInt('CLAUDE_WEEKLY_BUDGET_TOKENS', 1_000_000_000);
    const pct = Math.min(999, Math.round((stats.weekly.tokens * 100) / budget));
    parts.push(limitSegment(LIMIT_WINDOWS.seven_day, pct, stats.weekly.tokens, budget, SEVEN_D - left, left));
  }
  return parts;
}

// Cache promptu: ile zostało do wygaśnięcia (po nim kolejna wiadomość płaci pełny kontekst).
function renderPromptCache(pc, nowMs) {
  if (!pc || !pc.caching_observed) return '';
  const { reset, dim, yellow } = ANSI;
  if (pc.warm === false) return `${yellow}❄ ${advisor.T.cacheCold}${reset}`;
  if (!pc.expires_at) return '';
  const left = pc.expires_at * 1000 - nowMs;
  if (left <= 0) return `${yellow}❄ ${advisor.T.cacheCold}${reset}`;
  const c = left < 5 * 60 * 1000 ? yellow : dim;
  return `${c}\u{1F4BE} ${fmtDuration(left)}${reset}`;
}

async function render() {
  let input = {};
  try { input = JSON.parse(await readStdin()); } catch {}

  const transcript = input.transcript_path || '';
  const modelName = (input.model && input.model.display_name) || '';
  const modelId = (input.model && input.model.id) || '';
  const ccVersion = input.version || '';
  const cwd = (input.workspace && input.workspace.current_dir) || input.cwd || '';

  let ctxMax = 200_000;
  if (input.context_window && input.context_window.context_window_size > 0) {
    ctxMax = input.context_window.context_window_size;
    advisor.rememberContextWindow(modelId, ctxMax);
  } else if (/\[?1m\]?/i.test(modelId) || /1M/.test(modelName)) {
    ctxMax = 1_000_000;
  }

  const { reset, dim, green } = ANSI;

  let ctxPart = `${dim}\u{1F9E0} -${reset}`;
  if (input.context_window && typeof input.context_window.used_percentage === 'number') {
    const pct = Math.min(999, Math.round(input.context_window.used_percentage));
    const tok = input.context_window.total_input_tokens;
    const tokPart = tok ? ` ${dim}${advisor.fmtTokens(tok)}${reset}` : '';
    ctxPart = `${colorForCtx(pct)}\u{1F9E0} ${pct}%${reset}${tokPart}`;
  } else {
    const usage = findLastUsage(transcript);
    if (usage) {
      const tokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + getCacheCreate(usage);
      const pct = Math.min(999, Math.round((tokens * 100) / ctxMax));
      ctxPart = `${colorForCtx(pct)}\u{1F9E0} ${pct}%${reset}`;
    }
  }

  const nowMs = Date.now();
  const forecasts = {};
  const limitParts = renderRateLimits(input.rate_limits, nowMs, forecasts, {
    sessionId: input.session_id,
    model: modelId,
    contextTokens: input.context_window && input.context_window.total_input_tokens,
  });

  const sep = ` ${dim}|${reset} `;
  const line1Parts = [];
  if (modelName) {
    const cleanName = modelName.replace(/\s*\(1M context\)\s*/i, '').trim();
    const effort = (input.effort && input.effort.level) || readEffortLevel(transcript);
    const versionPart = ccVersion ? ` ${dim}v${ccVersion}${reset}` : '';
    const fast = input.fast_mode === true ? ` ${ANSI.yellow}\u26A1fast${reset}` : '';
    line1Parts.push(`\u{1F916} ${cleanName}${versionPart}${effortBadge(effort)}${fast}`);
  }
  line1Parts.push(ctxPart);
  const cachePart = renderPromptCache(input.prompt_cache, nowMs);
  if (cachePart) line1Parts.push(cachePart);

  const git = getGitInfo(cwd);
  const line2Parts = [];
  const worktreeLabel = (git && git.worktreeName) || (cwd ? path.basename(cwd.replace(/\\/g, '/')) : '');
  if (worktreeLabel) line2Parts.push(`\u{1F333} ${worktreeLabel}`);
  if (git && git.branch) {
    let diff = '';
    if (git.added > 0) diff += ` ${ANSI.green}+${git.added}${reset}`;
    if (git.removed > 0) diff += ` ${ANSI.red}-${git.removed}${reset}`;
    line2Parts.push(`\u{1F33F} ${git.branch}${diff}`);
  }

  const lines = [line1Parts.join(sep)];
  if (limitParts.length) lines.push(limitParts.join(sep));
  if (line2Parts.length) lines.push(line2Parts.join(sep));

  if (process.env.CLAUDE_STATUSLINE_TIPS !== '0') {
    const weekly = forecasts.seven_day || Object.values(forecasts).find((f) => f.status !== 'none');
    const tip = advisor.pickTip({ input, nowMs, weekly });
    if (tip) lines.push(`${COLOR[tip.color] || dim}\u{1F4A1} ${tip.text}${reset}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

module.exports = { render };
