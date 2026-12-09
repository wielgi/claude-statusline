// Wtyczka Orca: dwa elementy paska stanu i panel boczny.
// - `weekly`: tygodniowy limit Claude z prognozą na dzień resetu (co kilka minut z API).
// - `session`: kontekst i cache najnowszej sesji Claude w aktywnym worktree, z podpowiedzią,
//   jak oszczędzać tokeny (co 30 s z transkryptu, od razu po zmianie worktree).
// - panel `sessions`: wszystkie sesje z ostatnich 12 h ze wszystkich worktree — kontekst,
//   kiedy wygaśnie cache i podpowiedź; panel pyta o listę sam (`sessions.list`).
// Worker działa, dopóki wtyczka jest włączona (ma elementy paska stanu).

import { fetchUsage, buildStatus, langOf } from './limit.mjs';
import { transcriptDir, listSessions, buildSessionStatus, describeSession, fmtClock } from './session.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const advisor = require('../src/advisor.js');

const SESSION_EVERY_MS = 30_000;
// API zużycia odpowiada 429 przy częstych zapytaniach (pyta je też sama Orca): najwyżej raz na minutę,
// a po 429 przerwa — `Retry-After`, nie krócej niż 10 min. Pomiędzy wtyczka używa ostatniego odczytu.
const API_MIN_GAP_MS = 60_000;
const API_BACKOFF_MS = 10 * 60_000;
// Lista worktree zmienia się rzadko — panel odświeża ją najwyżej co minutę (i po created/removed).
const WORKSPACES_TTL_MS = 60_000;
const timers = { weekly: null, session: null };

const PANEL_TEXT = {
  pl: {
    title: 'Sesje Claude',
    empty: 'Brak sesji z ostatnich 12 godzin',
    emptyHint: 'Panel pokazuje sesje Claude Code z worktree otwartych w Orce.',
    current: 'aktywny',
    refresh: 'Odśwież',
    cacheWarm: (at, left) => `cache ${left} · do ${at}`,
    cacheCold: () => 'cache zimny',
    untitled: 'sesja bez tytułu',
    tip: {
      limit: 'zwolnij — limit przed resetem',
      cold: '/compact albo nowa sesja',
      expiring: 'wyślij teraz — cache wygasa',
      miss: 'cache zbudowany od nowa',
      bigctx: '/compact albo /clear',
    },
  },
  en: {
    title: 'Claude sessions',
    empty: 'No sessions in the last 12 hours',
    emptyHint: 'The panel lists Claude Code sessions from worktrees open in Orca.',
    current: 'active',
    refresh: 'Refresh',
    cacheWarm: (at, left) => `cache ${left} · until ${at}`,
    cacheCold: () => 'cache cold',
    untitled: 'untitled session',
    tip: {
      limit: 'slow down — limit before reset',
      cold: '/compact or a new session',
      expiring: 'send now — cache expiring',
      miss: 'cache rebuilt from scratch',
      bigctx: '/compact or /clear',
    },
  },
};

/** `claude-opus-5-5[1m]` → `Opus 5.5`. */
function modelLabel(id) {
  const m = String(id || '').replace(/\[1m\]$/i, '').replace(/^claude-/, '').match(/^([a-z]+)-(\d+)(?:-(\d{1,2}))?/);
  if (!m) return String(id || '');
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

const samePath = (a, b) => String(a || '').replace(/\\/g, '/').toLowerCase() === String(b || '').replace(/\\/g, '/').toLowerCase();

/**
 * Kolejność jak w panelu Projects: projekty w kolejności Orki, w projekcie najpierw główny katalog
 * repozytorium (Root, przypięty), dalej worktree od ostatniej aktywności.
 */
function sidebarOrder(rows, projects) {
  const projectRank = new Map(projects.map((p, i) => [p.id, i]));
  const isRoot = (w) => projects.some((p) => p.id === w.projectId && samePath(p.path, w.path));
  const activity = (w) => (w.status && w.status.lastActivityAt) || 0;
  return rows
    .map((w, i) => ({ w, i }))
    .sort(
      (a, b) =>
        (projectRank.get(a.w.projectId) ?? 1e9) - (projectRank.get(b.w.projectId) ?? 1e9) ||
        Number(isRoot(b.w)) - Number(isRoot(a.w)) ||
        activity(b.w) - activity(a.w) ||
        a.i - b.i
    )
    .map(({ w }) => w);
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  let running = null;
  let forecast = null; // ostatnia prognoza limitu — do podpowiedzi przy sesji
  let focused = null; // workspace.readContext aktywnego worktree
  let workspaces = null; // { at, rows } — workspace.list
  const transcripts = new Map(); // plik → { mtimeMs, state }; czytamy tylko zmienione
  let lastUsage = null; // ostatnia udana odpowiedź API
  let lastResult = null; // ostatnia odpowiedź API, także nieudana
  let lastApiAt = 0;
  let blockedUntil = 0;

  async function usageNow(settings, nowMs) {
    if (lastResult && (nowMs < blockedUntil || nowMs - lastApiAt < API_MIN_GAP_MS)) return lastResult;
    lastApiAt = nowMs;
    const usage = await fetchUsage({ configDir: configDirOf(settings), nowMs });
    if (usage.ok) {
      lastUsage = lastResult = usage;
      return usage;
    }
    orca.log(`usage API: ${usage.reason}`);
    if (usage.reason === 'http-429') blockedUntil = nowMs + Math.max(API_BACKOFF_MS, usage.retryAfterMs || 0);
    // Świeży odczyt sprzed chwili jest lepszy niż zapis w historii.
    lastResult = lastUsage && nowMs - lastUsage.fetchedAt < 30 * 60_000 ? lastUsage : usage;
    return lastResult;
  }

  const fail = (what) => (e) => orca.log(`${what} failed: ${e && e.message}`);
  const settingsNow = () => orca.settings.get().catch(() => ({}));
  const configDirOf = (settings) => String(settings.configDir || '').trim() || undefined;

  // --- limit tygodniowy ---------------------------------------------------------------

  // Równoległe wywołania (klik w pasek w trakcie odświeżania) dostają ten sam przebieg.
  async function refreshWeekly() {
    if (running) return running;
    running = (async () => {
      const settings = await settingsNow();
      const nowMs = Date.now();
      // Następny przebieg planujemy od razu — błąd w tym nie może zatrzymać odświeżania.
      schedule('weekly', refreshWeekly, Math.max(2, Number(settings.pollMinutes) || 5) * 60_000);
      const usage = await usageNow(settings, nowMs);
      const status = buildStatus({ usage, settings, nowMs });
      forecast = status.forecast || null;
      await orca.host.call('statusBar.update', {
        id: 'weekly',
        text: status.text,
        tone: status.tone,
        icon: status.icon,
        tooltip: status.tooltip,
        visible: true,
      });
      return status;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  // --- worktree i ich sesje -----------------------------------------------------------

  async function workspaceRows() {
    const nowMs = Date.now();
    if (!workspaces || nowMs - workspaces.at > WORKSPACES_TTL_MS) {
      const { workspaces: rows } = await orca.host.call('workspace.list', { includeStatus: true });
      const { projects } = await orca.host.call('project.list').catch(() => ({ projects: [] }));
      workspaces = { at: nowMs, rows: sidebarOrder(rows, projects) };
    }
    return workspaces.rows;
  }

  // `workspace.changed` podaje id, które nie zawsze jest id z `workspace.list` — wtedy nazwa i gałąź.
  function isFocused(row) {
    if (!focused) return false;
    if (focused.workspaceId && row.id === focused.workspaceId) return true;
    return row.name === focused.displayName && (row.branch || '') === (focused.branch || '');
  }

  async function focusedRow() {
    if (!focused) return null;
    const rows = await workspaceRows();
    return rows.find((w) => focused.workspaceId && w.id === focused.workspaceId) || rows.find(isFocused) || null;
  }

  function sessionsIn(cwd, settings, nowMs) {
    if (transcripts.size > 500) transcripts.clear();
    return listSessions(transcriptDir(cwd, configDirOf(settings)), { nowMs, cache: transcripts });
  }

  // --- element paska: sesja w aktywnym worktree ---------------------------------------

  async function refreshSession() {
    schedule('session', refreshSession, SESSION_EVERY_MS);
    const settings = await settingsNow();
    const hide = () => orca.host.call('statusBar.update', { id: 'session', visible: false });
    if (settings.showSession === false) return hide();
    const row = await focusedRow();
    if (!row) return hide();
    const [latest] = sessionsIn(row.path, settings, Date.now());
    const status = buildSessionStatus({
      state: latest,
      label: focused.displayName,
      lang: langOf(settings.language),
      contextWindow: Number(settings.contextWindow) || 0,
      weekly: forecast,
    });
    if (!status.visible) return hide();
    return orca.host.call('statusBar.update', { id: 'session', ...status });
  }

  // --- panel: wszystkie sesje -----------------------------------------------------------

  async function sessionsPanel() {
    const settings = await settingsNow();
    const lang = langOf(settings.language);
    const t = PANEL_TEXT[lang] || PANEL_TEXT.en;
    const nowMs = Date.now();
    const opts = {
      lang,
      contextWindow: Number(settings.contextWindow) || 0,
      weekly: forecast,
      windows: advisor.loadContextWindows(),
      nowMs,
    };
    const seen = new Set();
    const groups = [];
    for (const row of await workspaceRows()) {
      if (!row.path || seen.has(row.path) || (row.hostId && row.hostId !== 'local')) continue;
      seen.add(row.path);
      const sessions = sessionsIn(row.path, settings, nowMs).map((s) => {
        const d = describeSession(s, opts);
        return {
          key: s.sessionId,
          title: s.title || t.untitled,
          model: modelLabel(s.model),
          lastAt: s.lastAt,
          pct: d.pct,
          badge: d.pct != null ? `${d.pct}%` : d.tok,
          ctxTone: d.ctxTone,
          tokens: d.tok,
          ctxText: d.text.ctx,
          // Skrót porady (pełna jest w dymku paska); zielone „możesz dołożyć” pomijamy.
          tip: d.tip && t.tip[d.tip.kind] ? { text: t.tip[d.tip.kind], tone: d.tip.tone } : null,
          cacheText: d.warm ? t.cacheWarm(fmtClock(d.expiresAt, lang), d.left) : t.cacheCold(),
          // Ostatnie 5 minut cache na żółto — wtedy warto dokończyć albo wysłać coś krótkiego.
          cacheTone: d.warm ? (d.expiresAt - nowMs < 5 * 60_000 ? 'warning' : 'success') : 'neutral',
        };
      });
      if (!sessions.length) continue;
      // Sesje otwarte w terminalach Orki: przycisk w panelu przenosi do ich terminala (sesje z czatu Orki
      // terminala nie mają — wtedy do worktree).
      const terminals = await liveTerminals(row.id);
      for (const s of sessions) s.terminalId = terminals.get(s.key) || null;
      groups.push({
        workspaceId: row.id,
        name: row.name,
        branch: row.branch && row.branch !== row.name ? row.branch : null,
        project: row.project || null,
        current: isFocused(row),
        lastAt: sessions[0].lastAt,
        sessions,
      });
    }
    return { lang, labels: { title: t.title, empty: t.empty, emptyHint: t.emptyHint, current: t.current, refresh: t.refresh }, updatedAt: nowMs, groups };
  }

  /** sessionId → terminalId agentów działających w worktree (pusto, gdy Orca nie poda). */
  async function liveTerminals(workspaceId) {
    const out = new Map();
    try {
      const { agents } = await orca.host.call('agents.list', { workspaceId });
      for (const a of agents) if (a.sessionId && a.terminalId) out.set(a.sessionId, a.terminalId);
    } catch (e) {
      orca.log(`agents.list ${workspaceId}: ${e && (e.code || '')} ${e && e.message}`);
    }
    return out;
  }

  function schedule(which, fn, ms) {
    if (timers[which]) clearTimeout(timers[which]);
    timers[which] = setTimeout(() => fn().catch(fail(which)), ms);
  }

  // --- podpięcie ----------------------------------------------------------------------

  orca.commands.register('refresh', async () => {
    const status = await refreshWeekly();
    await refreshSession().catch(fail('session'));
    return `${status.text}\n\n${status.tooltip}`;
  });
  orca.panels.handle('sessions.list', () => sessionsPanel());
  // Terminal sesji, a gdy sesja nie działa w żadnym terminalu — sam worktree.
  orca.panels.handle('sessions.focus', async (input) => {
    const str = (v) => (typeof v === 'string' ? v : '');
    const terminalId = str(input && input.terminalId);
    const workspaceId = str(input && input.workspaceId);
    if (terminalId) {
      const { focused: ok } = await orca.host.call('terminal.focus', { terminalId });
      if (ok) return { ok: true };
    }
    if (!workspaceId) return { ok: false };
    await orca.host.call('workspace.open', { workspaceId });
    return { ok: true };
  });
  orca.settings.onDidChange(() => {
    refreshWeekly().catch(fail('weekly'));
    refreshSession().catch(fail('session'));
  });
  // Pierwsze zdarzenie przychodzi od razu z bieżącym worktree.
  orca.events.on('workspace.changed', ({ context }) => {
    focused = context;
    refreshSession().catch(fail('session'));
  });
  orca.events.on('workspace.created', () => { workspaces = null; });
  orca.events.on('workspace.removed', () => { workspaces = null; });

  refreshWeekly().catch(fail('weekly'));
}

export function deactivate() {
  for (const k of Object.keys(timers)) {
    if (timers[k]) clearTimeout(timers[k]);
    timers[k] = null;
  }
}
