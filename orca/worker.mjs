// Wtyczka Orca: tygodniowy limit Claude z prognozą na dzień resetu w pasku stanu.
// Worker działa, dopóki wtyczka jest włączona (ma element paska stanu), i odświeża go co kilka minut.

import { fetchUsage, buildStatus } from './limit.mjs';

const ITEM = 'weekly';
let timer = null;

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  let running = null;

  // Równoległe wywołania (klik w pasek w trakcie odświeżania) dostają ten sam przebieg.
  async function refresh() {
    if (running) return running;
    running = (async () => {
      const settings = await orca.settings.get().catch(() => ({}));
      const nowMs = Date.now();
      // Następny przebieg planujemy od razu — błąd w tym nie może zatrzymać odświeżania.
      schedule(Math.max(2, Number(settings.pollMinutes) || 5) * 60_000);
      const usage = await fetchUsage({ configDir: String(settings.configDir || '').trim() || undefined, nowMs });
      if (!usage.ok) orca.log(`usage API: ${usage.reason}`);
      const status = buildStatus({ usage, settings, nowMs });
      await orca.host.call('statusBar.update', {
        id: ITEM,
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

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => refresh().catch((e) => orca.log(`refresh failed: ${e && e.message}`)), ms);
  }

  orca.commands.register('refresh', async () => {
    const status = await refresh();
    return `${status.text}\n\n${status.tooltip}`;
  });
  orca.settings.onDidChange(() => {
    refresh().catch((e) => orca.log(`refresh failed: ${e && e.message}`));
  });

  refresh().catch((e) => orca.log(`refresh failed: ${e && e.message}`));
}

export function deactivate() {
  if (timer) clearTimeout(timer);
  timer = null;
}
