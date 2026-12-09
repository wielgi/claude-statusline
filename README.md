# @wielgi/claude-statusline

Rich statusline for [Claude Code](https://www.anthropic.com/claude-code) with:

- 🤖 model + Claude Code version + effort-level badge (+ ⚡fast when fast mode is on)
- 🧠 context window usage
- 📅 rate limit bars with burn-rate projection — exactly the windows Claude Code reports
  in `rate_limits` (today: weekly; ⏰ 5h is shown again automatically if it comes back)
- 🔮 forecast for each limit: % at reset or when it runs out, today's usage vs. daily budget,
  plus "room for more agents" / "slow down" hints
- 💾 prompt-cache time left before it expires (❄ cache cold when it has)
- 💡 one tip at a time: cache about to expire / expired, why the cache was lost, large context,
  limit running out early
- 📈 `claude-statusline chart` — HTML chart of logged usage (week over week + daily bars)
- 🌳 worktree / 🌿 git branch with `+N -M` diff stats
- 🐋 [Orca plugin](#orca-plugin) — the same weekly forecast in Orca's status bar, plus a sidebar panel
  with every Claude session's context and cache expiry

Reads official `rate_limits`, `context_window`, `effort` and `prompt_cache` data from Claude Code's
input JSON — no manual token-budget calibration needed. Limits Claude Code doesn't report are not shown.

## Install

```bash
pnpm add -g @wielgi/claude-statusline
claude-statusline init
```

Then open a new Claude Code session (or run `/reload`).

`init` writes this into `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "claude-statusline"
  }
}
```

## Forecast and chart

The weekly percentage comes from Anthropic's servers, so it is the same in every terminal and
already includes usage from all your sessions and machines. Every running statusline logs a
reading (every 5 min or when the % changes) to `~/.claude/statusline/limits.csv` — shared by all
terminals and worktrees on the machine; the statusline shows the freshest percentage seen by any of them. The forecast uses the last 24 h of those readings (falls back to the
average since the window started), so it reflects the current pace across all terminals.

By default the weekly forecast runs on wall-clock time: six hours of work in the morning are
projected through nights and weekends, which overstates the burn. Set your working hours
(`CLAUDE_STATUSLINE_ACTIVE_HOURS`, `CLAUDE_STATUSLINE_ACTIVE_DAYS`) and both the pace and the time
left until reset are counted in working hours only. The forecast assumes you use Claude only then:
usage outside working hours reduces what is left, but does not raise the pace — it cannot be predicted.

```bash
claude-statusline chart            # writes ~/.claude/statusline/chart.html and opens it
```

## Orca plugin

The same forecast in [Orca](https://github.com/stablyai/orca)'s status bar — e.g.
`60% → ~87% (3.2% of 22%)`: weekly usage, forecast at reset and today's usage vs. daily budget, green /
yellow / red as above (warning / error icon when yellow / red). Hover for the reset time, the current
warning threshold, working hours and the source of the reading. Pressing it refreshes.

Left of it, a second item follows the focused worktree: `context 309k (31%) · cache 48m` — context size of the
newest Claude session there (terminal or Orca chat, read from its transcript in `~/.claude/projects`)
and time until its prompt cache expires (`cache cold` once it has). The tooltip starts with one tip on
saving tokens, the same as the statusline's 💡 line: cache about to expire / expired, why the cache was
lost, large context, limit running out early. Green / yellow / red by context (< 50% / < 80% / more),
raised to yellow when a tip warns. Hidden when the worktree has no session from the last 12 hours.
The context %, like the statusline's, needs the model's window size: the terminal statusline records
it in `~/.claude/statusline/context-windows.json` the first time it sees the model (or set it in the
plugin's settings); until then only tokens are shown.

The **Claude sessions** panel in the right sidebar lists the sessions of every worktree with a model
reply in the last 12 hours, in the order of Orca's Projects panel (Root first, then by last activity).
Each card: session title, context % and bar, tokens, model, time of the last reply, when the cache
expires (`cache 48m · until 13:27`, yellow in the last 5 minutes, `cache cold` after) and, when there is a
reason, a short tip (`/compact or /clear`, `/compact or a new session`, `send now — cache expiring`).
Click a card to go to the terminal running that session, or — for a session in Orca's chat — to its
worktree. Orca's own chat-title calls are left out.

```bash
orca plugin install wielgi/claude-statusline        # prints what it asks for and the --approve command
orca plugin dev load /path/to/claude-statusline     # or from a local clone, while developing
```

The plugin runs its own Node code (Orca's `trusted-worker`), so Orca asks you to approve it. It asks to
read your workspaces and which agent runs in which terminal (`workspace:read`, `agent:read`), and to
switch worktrees and focus terminals from the panel (`workspace:write`, which in Orca also covers
renaming workspaces and running its commands — the plugin only switches). It does not read terminal
output. Settings →
Plugins → Claude limit forecast: working hours (`8-16`), working days (`1-5`), safety margin, language,
context item on / off, context window size,
refresh interval, Claude config folder.

The repository root is the plugin (`orca-plugin.json`, worker in `orca/`); it is not part of the npm
package. Every few minutes the worker reads the weekly limit and logs it to the same
`~/.claude/statusline` history, so the pace counts work from terminals and Orca together. When the API
doesn't answer it shows the last logged reading.

### Where the usage comes from

`GET https://api.anthropic.com/api/oauth/usage` with header `anthropic-beta: oauth-2025-04-20`, using the
access token Claude Code keeps in `~/.claude/.credentials.json` (or `CLAUDE_CONFIG_DIR`). This is the
endpoint Claude Code and Orca use for their own usage displays.

- **Not a documented public API.** Its shape or access may change without notice; the plugin then
  falls back to the last reading the statusline logged, and shows why in the tooltip.
- **Asked sparingly.** At most once a minute (every few minutes on schedule); after `429 Too Many
  Requests` it waits `Retry-After`, at least 10 minutes, and shows the last reading meanwhile.
- **Read-only.** The plugin never refreshes the token: a refresh issues a new token pair and would log
  Claude Code out. When the token has expired it waits until Claude Code refreshes it.
- **The token stays local.** It is sent only to `api.anthropic.com`; nothing else leaves your machine.

Orca limits plugin status bar items: the tooltip is one line (max 256 characters), and plugin items
always sit in the right-hand group of the status bar.

## Releasing

Every push to `main` publishes to npm (`.github/workflows/publish.yml`). If the version in
`package.json` is not on npm yet, it is published as is — bump it yourself for a minor or major
release. Otherwise the workflow bumps the patch version, publishes, then commits the bump and tags it.
It keeps the version in `orca-plugin.json` in step, and the same `vX.Y.Z` tag is the Orca plugin
release (`orca plugin install` takes the newest version tag).
Auth is npm trusted publishing (OIDC), configured once on npmjs.com for this repository and workflow.

## Uninstall

```bash
claude-statusline uninstall
pnpm remove -g @wielgi/claude-statusline
```

## Output

```
🤖 Opus 5.5 v2.1.333 (high) | 🧠 31% 311k | 💾 52m
📅 wk ██████░░░░░░ 51% resets 2d22h → ~87% at reset · today 9% of 16%
🌳 my-repo | 🌿 feat/new-thing +42 -7
💡 Cache expires in 3m — finish the thread now; after a break ~311k tokens are re-read.
```

### Colors

- **Context** (🧠): green <50%, yellow 50-80%, red ≥80%
- **Limits**: from the forecast — green = enough headroom, yellow = forecast closer to 100% than the safety margin (20 points right after reset, shrinking to 2 near it), red = runs out before reset
- **Effort badge**:
  - `(low)` amber, `(medium)` green, `(high)` blue, `(xhigh)` purple, `(max)` animated rainbow

## Configuration (optional env in `settings.json` → `env`)

Most users don't need any of these — Claude Code ships accurate
`rate_limits` and `context_window` in the statusline input. The token-based
estimate (from local transcripts) is used only when the input has no
`rate_limits` at all and you opt in with `CLAUDE_STATUSLINE_ESTIMATE=1`.

| Variable | Default | Effect |
|----------|---------|--------|
| `CLAUDE_STATUSLINE_MARGIN` | `20` | Warning (yellow) when the forecast at reset gets within this many points of 100% right after reset; the margin shrinks linearly to 2 at the start of the last day (last 1/7 of the window): yellow from 80% just after reset, ~83% a day later, ~90% mid-week, 98% on the last day. |
| `CLAUDE_STATUSLINE_TIPS` | on | `0` = hide the 💡 tip line. |
| `CLAUDE_STATUSLINE_LANG` | system | `pl` / `en`. |
| `CLAUDE_STATUSLINE_ACTIVE_HOURS` | off (24/7) | Working hours for the weekly forecast, local time, e.g. `8-16` or `8:30-17`. |
| `CLAUDE_STATUSLINE_ACTIVE_DAYS` | `1-7` | Working days with `ACTIVE_HOURS` (1 = Mon … 7 = Sun), e.g. `1-5` or `1-5,7`. |
| `CLAUDE_STATUSLINE_DIR` | `~/.claude/statusline` | Where the readings log and chart are written. |
| `CLAUDE_STATUSLINE_ESTIMATE` | off | `1` = estimate 5h / weekly usage from transcripts when Claude Code sends no `rate_limits`. |
| `CLAUDE_WEEKLY_ACTIVE_FACTOR` | `0.857` (6/7) | Projection multiplier for weekly burn-rate. Lower = assume less active time. `0.36` ≈ 10h × 6 days of real coding. |
| `CLAUDE_5H_BUDGET_TOKENS` | `190_000_000` | Fallback 5h budget when `rate_limits` isn't in the input. |
| `CLAUDE_WEEKLY_BUDGET_TOKENS` | `1_000_000_000` | Fallback weekly budget. |
| `CLAUDE_5H_RESET_OFFSET_MINUTES` | `0` | Shift fallback 5h reset time. |
| `CLAUDE_WEEKLY_RESET` | `Fri 07:00` | Fallback weekly reset (local time, `Day HH:MM`). |
| `CLAUDE_CACHE_READ_WEIGHT` | `1` | Weight for cache-read tokens in fallback counter (0.1 = Anthropic's billing weight). |

Numeric values accept underscores as thousands separators: `"250_000_000"`.

## How the effort badge works

`/effort` in Claude Code only sets the session — it's not persisted to
`settings.json`. The statusline scans the current transcript (`input.transcript_path`)
for the latest `Set effort level to X` marker written by the `/effort` command
and falls back to `settings.effortLevel` if no session override is found.

## License

MIT © wielgi
