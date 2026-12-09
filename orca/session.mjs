// Kontekst i cache najnowszej sesji Claude w danym katalogu (worktree) — z transkryptów Claude Code
// (`<config>/projects/<katalog>/<sesja>.jsonl`). Działa dla sesji z terminala i z czatu Orki.
// Podpowiedź wybiera ten sam `advisor.pickTip` co statusline.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const advisor = require('../src/advisor.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// Sesja bez ruchu dłużej niż tyle nie jest już „otwarta” — element znika z paska.
const STALE_MS = 12 * HOUR;
const TOOLTIP_MAX = 256;
// Czytamy koniec transkryptu; gdy nie ma w nim odpowiedzi modelu, sięgamy głębiej.
const TAIL_STEPS = [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];

const TEXT = {
  pl: {
    ctx: (tok, pct) => (pct == null ? `kontekst ${tok}` : `kontekst ${tok} (${pct}%)`),
    cacheLeft: (left) => `cache ${left}`,
    cacheCold: 'cache zimny',
    ctxOf: (tok, max, pct) => `Kontekst ${tok} z ${max} (${pct}%)`,
    ctxOnly: (tok) => `Kontekst ${tok}`,
    expires: (at, left) => `Cache wygaśnie ${at} (za ${left})`,
    expired: (at) => `Cache wygasł ${at}`,
  },
  en: {
    ctx: (tok, pct) => (pct == null ? `context ${tok}` : `context ${tok} (${pct}%)`),
    cacheLeft: (left) => `cache ${left}`,
    cacheCold: 'cache cold',
    ctxOf: (tok, max, pct) => `Context ${tok} of ${max} (${pct}%)`,
    ctxOnly: (tok) => `Context ${tok}`,
    expires: (at, left) => `Cache expires ${at} (in ${left})`,
    expired: (at) => `Cache expired ${at}`,
  },
};

/** Katalog transkryptów dla ścieżki — Claude Code zamienia każdy znak spoza [A-Za-z0-9] na `-`. */
export function transcriptDir(cwd, configDir) {
  const base = configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}

/** Najświeższy transkrypt sesji głównej (pliki `*.jsonl` w katalogu; subagenci są w podkatalogach). */
export function latestTranscript(dir) {
  let best = null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
    const file = path.join(dir, e.name);
    try {
      const { mtimeMs, size } = fs.statSync(file);
      if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs, size };
    } catch {}
  }
  return best;
}

function readTail(file, size, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // Pierwsza linia może być ucięta w połowie — pomijamy ją, chyba że czytamy od początku.
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function contextOf(usage) {
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}

/**
 * Stan sesji z transkryptu: kontekst ostatniej odpowiedzi modelu, czas życia cache,
 * a gdy ostatnia odpowiedź zbudowała cache od nowa — prawdopodobna przyczyna.
 */
export function readSession({ file, size }) {
  for (const bytes of TAIL_STEPS) {
    const lines = readTail(file, size, bytes).split('\n');
    const turns = [];
    let compactedAfter = -1;
    for (const line of lines) {
      if (!line) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'system' && j.subtype === 'compact_boundary') compactedAfter = turns.length;
      if (j.type !== 'assistant' || j.isSidechain || !j.message || !j.message.usage) continue;
      turns.push({
        at: Date.parse(j.timestamp),
        usage: j.message.usage,
        model: j.message.model || j.requestedModel || '',
        ttl: j.promptCacheRequested,
        effort: j.effort,
        compacted: compactedAfter === turns.length,
      });
    }
    const last = turns[turns.length - 1];
    if (!last) {
      if (bytes >= size) return null;
      continue;
    }
    const prev = turns[turns.length - 2];
    const u = last.usage;
    const cc = u.cache_creation || {};
    const ttlMs = last.ttl === '1h' || cc.ephemeral_1h_input_tokens > 0 ? HOUR : 5 * MIN;
    const ctxTokens = contextOf(u);
    // Utrata cache: poprzednio duży kontekst, teraz prawie nic z niego nie przeczytane z cache.
    let missCause = null;
    if (prev && contextOf(prev.usage) >= 20_000 && (u.cache_read_input_tokens || 0) < contextOf(prev.usage) * 0.5) {
      if (last.compacted) missCause = 'compact';
      else if (last.at - prev.at > ttlMs) missCause = 'ttl';
      else if (prev.model !== last.model || prev.effort !== last.effort) missCause = 'model';
      else missCause = 'system';
    }
    return {
      sessionId: path.basename(file, '.jsonl'),
      model: last.model,
      ctxTokens,
      lastAt: last.at,
      ttlMs,
      cacheObserved: (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) > 0,
      missCause,
    };
  }
  return null;
}

function fmtLeft(ms) {
  if (ms < HOUR) return `${Math.max(1, Math.ceil(ms / MIN))}m`;
  return advisor.shortDuration(ms);
}

function fmtClock(ms, lang) {
  return new Date(ms).toLocaleTimeString(lang === 'pl' ? 'pl-PL' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
}

function clip(s, max) {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

const RANK = { neutral: 0, success: 1, warning: 2, danger: 3 };
const TIP_TONE = { green: 'success', yellow: 'warning', red: 'danger' };

/**
 * Element paska dla worktree: kontekst, odliczanie cache i podpowiedź w dymku.
 * `weekly` — prognoza limitu tygodniowego (podpowiedź „zwolnij”, gdy limit skończy się przed resetem).
 * @returns {{ visible: boolean, text?: string, tone?: string, icon?: string, tooltip?: string }}
 */
export function buildSessionStatus({ state, label, lang, contextWindow, weekly, nowMs = Date.now() }) {
  if (!state || nowMs - state.lastAt > STALE_MS) return { visible: false };
  const t = TEXT[lang] || TEXT.en;
  const windows = advisor.loadContextWindows();
  const max = contextWindow > 0 ? contextWindow : windows[String(state.model).replace(/\[1m\]$/i, '')] || null;
  const pct = max ? Math.round((state.ctxTokens * 100) / max) : null;
  const tok = advisor.fmtTokens(state.ctxTokens);
  const expiresAt = state.lastAt + state.ttlMs;
  const left = expiresAt - nowMs;
  const warm = left > 0;

  // Ten sam próg co 🧠 w statusline: zielony < 50%, żółty < 80%, czerwony od 80%.
  let tone = pct == null ? 'neutral' : pct >= 80 ? 'danger' : pct >= 50 ? 'warning' : 'success';
  const tip = advisor.pickTip({
    input: {
      prompt_cache: {
        caching_observed: state.cacheObserved,
        warm,
        expires_at: expiresAt / 1000,
        recache_tokens_if_cold: state.ctxTokens,
        last_miss_cause: state.missCause,
        last_miss_at: state.missCause ? state.lastAt : null,
      },
      context_window: { total_input_tokens: state.ctxTokens, used_percentage: pct ?? 0 },
    },
    nowMs,
    weekly,
    lang,
  });
  // Podpowiedź ostrzegawcza (cache zaraz wygaśnie, limit) podnosi kolor — zielona go nie obniża.
  const tipTone = tip && TIP_TONE[tip.color];
  if (tipTone && tipTone !== 'success' && RANK[tipTone] > RANK[tone]) tone = tipTone;

  const text = `${t.ctx(tok, pct)} · ${warm ? t.cacheLeft(fmtLeft(left)) : t.cacheCold}`;
  const lines = [
    label,
    pct != null ? t.ctxOf(tok, advisor.fmtTokens(max), pct) : t.ctxOnly(tok),
    warm ? t.expires(fmtClock(expiresAt, lang), fmtLeft(left)) : t.expired(fmtClock(expiresAt, lang)),
  ].filter(Boolean);
  // Podpowiedź na początku — dymek ma 256 znaków, a ona jest najważniejsza.
  const tooltip = tip ? `${tip.text} | ${lines.join(' | ')}` : lines.join(' | ');
  return {
    visible: true,
    text,
    tone,
    icon: tone === 'danger' ? 'error' : tone === 'warning' ? 'warning' : 'layers',
    tooltip: clip(tooltip, TOOLTIP_MAX),
  };
}
