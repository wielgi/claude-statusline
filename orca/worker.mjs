// Wtyczka Orca: dwa elementy paska stanu.
// - `weekly`: tygodniowy limit Claude z prognozą na dzień resetu (co kilka minut z API).
// - `session`: kontekst i cache najnowszej sesji Claude w aktywnym worktree, z podpowiedzią,
//   jak oszczędzać tokeny (co 30 s z transkryptu, od razu po zmianie worktree).
// Worker działa, dopóki wtyczka jest włączona (ma elementy paska stanu).

import { fetchUsage, buildStatus, langOf } from './limit.mjs';
import { transcriptDir, latestTranscript, readSession, buildSessionStatus } from './session.mjs';

const SESSION_EVERY_MS = 30_000;
// API zużycia odpowiada 429 przy częstych zapytaniach (pyta je też sama Orca): najwyżej raz na minutę,
// a po 429 przerwa — `Retry-After`, nie krócej niż 10 min. Pomiędzy wtyczka używa ostatniego odczytu.
const API_MIN_GAP_MS = 60_000;
const API_BACKOFF_MS = 10 * 60_000;
const timers = { weekly: null, session: null };

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  let running = null;
  let forecast = null; // ostatnia prognoza limitu — do podpowiedzi przy sesji
  let focused = null; // workspace.readContext aktywnego worktree
  const paths = new Map(); // workspaceId → ścieżka
  let cached = null; // { file, mtimeMs, state } — transkrypt czytamy tylko po zmianie
  let lastUsage = null; // ostatnia udana odpowiedź API
  let lastResult = null; // ostatnia odpowiedź API, także nieudana
  let lastApiAt = 0;
  let blockedUntil = 0;

  async function usageNow(settings, nowMs) {
    if (lastResult && (nowMs < blockedUntil || nowMs - lastApiAt < API_MIN_GAP_MS)) return lastResult;
    lastApiAt = nowMs;
    const usage = await fetchUsage({ configDir: String(settings.configDir || '').trim() || undefined, nowMs });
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

  // --- sesja w aktywnym worktree ------------------------------------------------------

  async function pathOf(context) {
    if (!context) return null;
    const key = context.workspaceId || `${context.displayName}|${context.branch}`;
    if (paths.has(key)) return paths.get(key);
    const { workspaces } = await orca.host.call('workspace.list');
    const row =
      workspaces.find((w) => context.workspaceId && w.id === context.workspaceId) ||
      workspaces.find((w) => w.name === context.displayName && (w.branch || '') === (context.branch || ''));
    const p = row ? row.path : null;
    paths.set(key, p);
    return p;
  }

  async function refreshSession() {
    schedule('session', refreshSession, SESSION_EVERY_MS);
    const settings = await settingsNow();
    const hide = () => orca.host.call('statusBar.update', { id: 'session', visible: false });
    if (settings.showSession === false) return hide();
    const cwd = await pathOf(focused);
    if (!cwd) return hide();
    const latest = latestTranscript(transcriptDir(cwd, String(settings.configDir || '').trim() || undefined));
    if (!latest) return hide();
    if (!cached || cached.file !== latest.file || cached.mtimeMs !== latest.mtimeMs) {
      cached = { file: latest.file, mtimeMs: latest.mtimeMs, state: readSession(latest) };
    }
    const status = buildSessionStatus({
      state: cached.state,
      label: focused.displayName,
      lang: langOf(settings.language),
      contextWindow: Number(settings.contextWindow) || 0,
      weekly: forecast,
    });
    if (!status.visible) return hide();
    return orca.host.call('statusBar.update', { id: 'session', ...status });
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
  orca.settings.onDidChange(() => {
    refreshWeekly().catch(fail('weekly'));
    refreshSession().catch(fail('session'));
  });
  // Pierwsze zdarzenie przychodzi od razu z bieżącym worktree.
  orca.events.on('workspace.changed', ({ context }) => {
    focused = context;
    refreshSession().catch(fail('session'));
  });
  orca.events.on('workspace.created', () => paths.clear());
  orca.events.on('workspace.removed', () => paths.clear());

  refreshWeekly().catch(fail('weekly'));
}

export function deactivate() {
  for (const k of Object.keys(timers)) {
    if (timers[k]) clearTimeout(timers[k]);
    timers[k] = null;
  }
}
