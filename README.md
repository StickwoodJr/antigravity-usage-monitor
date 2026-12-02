# Antigravity Usage & Speed Monitor

Local usage monitor and UI mod for Google Antigravity (Desktop, IDE, and the `agy` CLI). Forked from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) with [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) merged in and the host-patching, proxy, and credential-scraping code stripped out.

Runs on plain Node.js ESM with no npm dependencies.

![Antigravity with Obsidian Prism Home Studio and the Usage Monitor sidebar](assets/preview.gif)

## Install

Requires `node` on your `PATH` (Node 22.5+ is recommended for built-in `node:sqlite` and `WebSocket`, which are used for CLI `.db` reading, session migration, and CDP).

Clone straight into your Antigravity plugins folder and keep the directory named `usage-monitor`. There is no `npm install` or build step.

macOS / Linux:

```bash
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

Windows (PowerShell):

```powershell
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git "$env:USERPROFILE\.gemini\config\plugins\usage-monitor"
```

If you'd rather skip git, download [`usage-monitor.zip`](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip) from the [latest release](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest) and extract it into `~/.gemini/config/plugins/` so `plugin.json` lands at `~/.gemini/config/plugins/usage-monitor/plugin.json`.

To update later:

```bash
git -C ~/.gemini/config/plugins/usage-monitor pull --ff-only origin main
```

On SSH Remote setups, pull on both your local machine and the remote host, then restart Antigravity (or toggle the plugin off and back on under Customizations > Installed). Settings and cached history live outside the repo in `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/` (or `~/.gemini/antigravity-cli/sidecar_data/usage-monitor/panel/data/` on headless CLI-only hosts), so updates and reinstalls won't wipe them.

## Usage

### Sidebar (Antigravity Desktop)

Enable `usage-monitor` under Customizations > Installed and open the Usage Monitor pane on the right. No launch flags needed, and the rest of the UI stays stock.

### Overlay capsule, IDE mode, and Obsidian Prism

This fork never patches OS shortcuts or `app.asar`, so if you want the titlebar/composer capsule, inline chat turn summaries, per-model context overrides, or the Obsidian Prism UI, start Antigravity with remote debugging enabled:

- Linux / PATH: `antigravity --remote-debugging-port=0`
- macOS: `open -a Antigravity --args --remote-debugging-port=0`
- Windows: add `--remote-debugging-port=0` to your shortcut or run it from PowerShell

An explicit port like `--remote-debugging-port=9222` works too (it discovers ports via `DevToolsActivePort` and falls back to `9222`).

With Panel Mount Mode set to Dual Mount (default) or Composer Mount, a status capsule attaches to the titlebar or composer. Hover for a quick summary, click to open the popover (or toggle the sidebar from the topbar), and right-click to refresh.

Note on Antigravity IDE: IDE disables UI sidecars by default, so there is no right-hand sidebar pane. Instead, `mcp_config.json` registers a zero-tool MCP server (`usage-monitor-host`, zero context token overhead) that just keeps `bridge-daemon.mjs` running so the CDP capsule works in IDE too.

### `agy` CLI status line

Off by default so nothing modifies your CLI config unless you ask for it. Turn it on from the plugin's Settings tab, from `/statusline` inside `agy`, or from your shell:

```bash
# Enable in plugin settings and add the statusLine hook to ~/.gemini/antigravity-cli/settings.json
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --install --preset balanced --style pill

# Print a one-off JSON snapshot
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --json

# Remove the hook
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --uninstall
```

Flags: `--preset compact|balanced|full`, `--style pill|bar|compact`, `--slots <list|auto>`, `--multi` / `--no-multi`, `--anomaly` / `--no-anomaly`, `--lang en-US|zh-CN|auto`, `--no-color`.

### Standalone web UI (headless / SSH)

You can run the full 4-tab panel in a browser without Antigravity Desktop open:

```bash
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/standalone.mjs --port 8787
```

It binds to `127.0.0.1` by default. Over SSH, forward the port (`ssh -L 8787:127.0.0.1:8787 user@host`) and open `http://localhost:8787`. Binding to `0.0.0.0` or any non-loopback `--host` requires `--token <secret>` (or `USAGE_MONITOR_STANDALONE_TOKEN`), otherwise it won't start.

If `agy` isn't running, the server reads local SQLite databases and transcripts under `~/.gemini/antigravity-cli` and connects back to the Language Server once `agy` starts. To have the background daemon start this server automatically whenever the plugin host is running, set `USAGE_MONITOR_STANDALONE_PORT=8787` or add `"standalonePort": 8787` (`1024`-`65535`) to the plugin's `settings.json`.

## The panel

Shortcuts: `1`-`4` switch tabs, `R` refreshes, `/` opens the session picker.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/context.png" alt="Live tab with context breakdown and quota pools" />
      <br />
      <b>Live</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/analytics.png" alt="Usage tab with token stats and heatmap" />
      <br />
      <b>Usage</b>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/subagents.png" alt="Steps tab with per-step timing and tokens" />
      <br />
      <b>Steps</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/settings.png" alt="Settings tab and Obsidian Prism options" />
      <br />
      <b>Settings</b>
    </td>
  </tr>
</table>

- **Live**: speed (`tok/s`), TTFT, cache hit rate, estimated cost, active tasks (subagent and swarm steps merge into the same timeline unless filtered), context window breakdown, and 5-hour/weekly quota bars with reset timers, burn rate (`?`), and quota reservation estimates (separating temporary leases from actual burn). Live cards and hover popover sections can be reordered or toggled in Settings.
- **Usage**: token totals, cache vs. uncached input, thinking vs. reply splits, and breakdowns by model, project, session, or strategy across preset or custom date ranges (spans past 90 days switch to a calendar heatmap). You can also flip the trend chart to Efficiency to see your score, turns per 1% of 5-hour quota, and waste breakdown (cache breaks, context drag, aborts/errors) across models, thinking levels, and thread styles. Exports `.xlsx` or Markdown reports to `~/Downloads` (or `<data-dir>/exports/` if `~/Downloads` doesn't exist).
- **Steps**: sortable per-step and per-model tables with throughput/TTFT curves, search, filters for anomalies, compaction, and slow TTFT, and customizable token columns.
- **Settings**: language (English/Chinese), accent color, font scale, capsule slots, popover width, custom weekly budgets, and model naming. Also includes manual pricing catalog sync, JSON backup/import, a session migrator (`agy`, Desktop/IDE, legacy `.db`), opt-in per-model context window overrides (requires CDP; separate Main and Swarm toggles), and Obsidian Prism controls.

USD figures are rough estimates based on public per-1M token rates in [`pricing-catalog.json`](pricing-catalog.json) and don't reflect subscription quota drain. Models without a rate show `N/A` cost while still counting toward token totals.

### Chat overlays and Obsidian Prism UI

With remote debugging enabled, you also get inline chat turn summary cards under replies (collapsible per-turn breakdowns for Orchestrator/Implementor and Swarm/subagent runs) and the ported Obsidian Prism UI.

Obsidian Prism adds dark and light themes, accent colors, font/ligature options, smooth caret, stream choreography, and a WebGL2 ripple background that pauses when the window is hidden. On the start screen it adds the Home Studio overview, which pulls remote history over SSH Remote instead of only counting local sessions. Inside conversations you get a reasoning effort slider in the model picker, collapsible long code blocks, and a prompt outline with step folding (`Alt+Up` / `Alt+Down`). Omni turns bare URLs and local paths in chat into clickable/right-click links that open in Antigravity's side pane (previewing images, SVG, PDF, audio/video, HTML, CSV/TSV/JSONL, fonts, and Mermaid diagrams), plus Reveal in Folder and Insert as `@Mention`. Wallpapers and pixel mascots are included too, both off by default. Prism settings live in the Usage Monitor Settings tab as well as in Antigravity's own Settings dialog.

## Changes from upstream

Compared to [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor):

- No shortcut, `.desktop`, registry, or `argv.json` patching, no UAC relaunches, and no edits to `app.asar`. Pass `--remote-debugging-port=0` yourself if you want CDP features.
- No credential scraping or account switching (`account-credentials.ps1`, Windows Credential Manager / DPAPI access, binary secret scanning, and multi-account switching are removed).
- No local CloudCode MITM proxy, Windows proxy registry lookups, or `SetCloudCodeURL` RPC redirection. To override the `agy` CLI auto-compact threshold, set `AGY_CLI_AUTO_COMPACT_OVERRIDE` in your environment instead.
- No background startup fetches or silent auto-updates. Update checks default to `off`, and manual ZIP updates verify `.sha256` digests and block Zip Slip paths and symlinks.
- `~/.gemini/antigravity-cli/settings.json` isn't touched unless you explicitly enable the CLI status line (`enableCliStatusLine` defaults to `false`).

## Development

All source code is under `sidecars/panel/`: `src/` is the frontend, `backend/` handles scanners/SQLite/quotas/exports, `prism/` has the Obsidian Prism scripts, and `test/` has the `node --test` suite.

```bash
cd sidecars/panel

npm run build          # rebuild app.js, styles.css, index.html after editing src/
npm test               # node --test test/*.test.mjs
npm run standalone -- --port 8787
npm run workbench      # local workbench dev server
npm run dev:audit      # interactive audit harness
npm run perf:collect   # collect perf telemetry snapshots
npm run pack:release   # build dist/usage-monitor.zip
```

If you edit anything under `sidecars/panel/src/`, run `npm run build` and `npm test` before opening a PR.

## License and credits

Licensed under [`GPL-3.0-only`](LICENSE). Full copyright and attribution details are in [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

- Telemetry engine forked from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor).
- UI, motion, Home Studio, effort slider, Omni viewer, wallpaper, and mascot modules adapted from [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) by `RMvdesi` (`Copyright (C) 2026 RMvdesi`, `GPL-3.0-only`).
- Includes MIT-licensed code and assets from [`0DNANCY/agy-claude-style`](https://github.com/0DNANCY/agy-claude-style), [`LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider`](https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider), and [`wp3171216237/dsh-TUI`](https://github.com/wp3171216237/dsh-TUI), along with design credits in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

Independent open-source project, not affiliated with or endorsed by Google LLC. "Google" and "Antigravity" are trademarks of Google LLC used here only to describe compatibility.
