# Antigravity Usage & Speed Monitor

[简体中文](README.zh-CN.md) · [Latest Release](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest) · [Download ZIP](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip)

A local telemetry plugin and UI mod for Google Antigravity (Desktop, IDE, and the `agy` CLI). It tracks live token speed, time-to-first-token, context window breakdown, 5-hour/weekly quotas, and historical usage, and bundles an adapted port of the [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) theme and workbench UI.

Everything runs on plain Node.js ESM with zero external npm dependencies.

![Antigravity 2.0 with Obsidian Prism Home Studio and the Usage Monitor sidebar](assets/preview.png)

## Why this fork exists

This started as a fork of [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) with two goals: strip out anything that modifies the host OS or intercepts traffic behind your back, and merge in the Obsidian Prism UI.

Specifically, compared to upstream, this repo disables or removes:

- No shortcut, `.desktop`, registry, or `argv.json` patching, and no UAC elevation relaunches. If you want the titlebar/composer overlay or Prism UI, start Antigravity with `--remote-debugging-port=0` yourself (`app.asar` is never touched either).
- No credential scraping or account switching (`account-credentials.ps1`, Windows Credential Manager / DPAPI access, and binary secret scanning are gone, and multi-account switching is disabled).
- No local CloudCode MITM proxy, Windows proxy registry lookups, or `SetCloudCodeURL` RPC redirection.
- No silent startup network fetches or background auto-updates. Update checks default to `off`, and manual release ZIP updates verify `.sha256` checksums and reject Zip Slip paths or symlinks.
- No automatic edits to `~/.gemini/antigravity-cli/settings.json` (`enableCliStatusLine` defaults to `false`).

## Install

Clone the repo straight into your Antigravity plugins folder. Keep the folder named `usage-monitor`. There is no `npm install` step.

**macOS / Linux:**

```bash
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

**Windows (PowerShell):**

```powershell
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git "$env:USERPROFILE\.gemini\config\plugins\usage-monitor"
```

If you'd rather not use git, grab [`usage-monitor.zip`](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip) from the latest release and extract it into `~/.gemini/config/plugins/` so that `plugin.json` lands at `~/.gemini/config/plugins/usage-monitor/plugin.json`.

To update later, run `git -C ~/.gemini/config/plugins/usage-monitor pull --ff-only origin main` (or the equivalent PowerShell path). On SSH Remote setups, update the plugin on both your local machine and the remote Linux host, then restart Antigravity or toggle the plugin off and back on under **Customizations → Installed**.

Settings and cached history live outside the plugin folder (`~/.gemini/antigravity/sidecar_data/usage-monitor/`), so updating won't wipe your data.

## Ways to run it

### 1. Sidebar only (no launch flags)

Enable `usage-monitor` under **Customizations → Installed** and open the **Usage Monitor** pane in the right sidebar. This works without any launch flags or CDP injection, and leaves the rest of the Antigravity UI stock.

### 2. Titlebar/composer capsule + Obsidian Prism UI

Because this fork won't patch your OS shortcuts or `app.asar`, Antigravity needs to be started with remote debugging enabled on a local ephemeral port so the plugin can attach its overlay in memory:

```bash
antigravity --remote-debugging-port=0
```

With **Mount Mode** set to **Dual-mount** (default) or **Composer**, you get the status capsule in the titlebar/composer: hover for a quick live summary, click to open the panel popover (or toggle the sidebar from the topbar), and right-click to force a refresh.

### 3. `agy` CLI status line

If you use the Antigravity CLI (`agy`), the terminal status bar is opt-in. Turn it on via `/statusline` inside `agy`, from the plugin's Settings tab, or from your shell:

```bash
# Add the statusLine hook to ~/.gemini/antigravity-cli/settings.json
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --install --preset balanced --style pill

# Print a one-off JSON snapshot instead
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --json

# Remove it cleanly
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --uninstall
```

Useful flags for `cli-statusline.mjs`: `--preset compact|balanced|full`, `--style pill|bar|compact`, `--slots <list|auto>`, `--multi` / `--no-multi`, `--anomaly` / `--no-anomaly`, `--lang zh-CN|en-US|auto`, and `--no-color`.

### 4. Standalone web UI (headless / SSH)

You can run the full 4-tab UI directly in a browser without Antigravity Desktop running:

```bash
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/standalone.mjs --port 8787
```

It binds to `127.0.0.1` by default, so over SSH you can just forward the port (`ssh -L 8787:127.0.0.1:8787 user@host`) and open `http://localhost:8787`. If you bind to `0.0.0.0` or any non-loopback address with `--host`, the server refuses to start unless you pass `--token <secret>` (or set `USAGE_MONITOR_STANDALONE_TOKEN`).

When `agy` isn't running, the standalone server falls back to reading `~/.gemini/antigravity-cli` (`conversation_summaries.db`, `conversations/*.db`, `annotations/*.pbtxt`, and `transcript.jsonl`) and reconnects to the Language Server automatically once `agy` starts. You can also have `agy` bring it up automatically by setting `USAGE_MONITOR_STANDALONE_PORT=8787` or `"standalonePort": 8787` in your settings file.

## What's in the panel

The panel has four tabs (`Live`, `Usage`, `Steps`, `Settings`). You can switch tabs with keys `1` through `4`, hit `R` to refresh, or press `/` to jump to the session picker.

In **Live**, you get output speed (`tok/s`), time-to-first-token (`TTFT`), session averages, cache hit rate, estimated USD cost, and active tasks. Steps from subagents and Native Swarm workers are merged into the same timeline unless you filter down to a single agent. The context breakdown splits the latest request across assistant replies, tool results, user messages, subagent notifications, checkpoints, system prompts, system tools, MCP tools, skills, and user rules. Quota cards underneath track 5-hour and weekly pools across `Gemini`, `Gemini 4 Argon`, `Gemini 4 Carbon`, and `Claude & GPT`, with reset timers, an in-flight lease reservation segment, and a per-model burn-rate popover (`?`).

**Usage** rolls up token totals, uncached input vs. cache-read savings, thinking vs. reply tokens, and model, project, and session breakdowns across `Today`, `24h`, `7d`, `14d`, `30d`, `All`, or custom ranges. Spans over 90 days switch to a daily calendar heatmap. You can export multi-sheet `.xlsx` workbooks or Markdown summaries straight to `~/Downloads`.

**Steps** shows per-step and per-model tables (including LOESS throughput and TTFT fit curves), sortable columns, search and anomaly/compaction/slow-TTFT filter chips, hover timing breakdowns, and customizable token columns (such as `Ctx / Think / Reply`, `In / Out / Cache`, or format strings like `context:new:cache`).

**Settings** covers language (`en-US` / `zh-CN`), capsule slot order, popover width, model name formatting, per-model context limit overrides, JSON settings export/import, a cross-client session migrator (`agy` ↔ Desktop/IDE ↔ Legacy `.db`), and Obsidian Prism appearance options.

### Obsidian Prism UI

When running with the CDP overlay enabled, you also get the adapted Obsidian Prism workbench layer:

- Four themes (`Obsidian Dark`, `Warm Charcoal`, `Daylight Crystal`, `Warm Alabaster`), five accent colors, corner radius presets, custom code font and ligature options, and three animation presets (`Full Optical`, `Deep Focus`, `Silent Eco`). Continuous effects pause when the window is hidden.
- A Home Studio card on the Antigravity home screen showing overview stats, model breakdown, and 5-hour/weekly quota pace (`Healthy`, `Tight`, `Low`). On SSH Remote windows, it pulls the remote Linux sidecar's full history back to your local Home Studio rather than only showing local stats.
- A reasoning effort slider inside the model selector with per-model memory, collapsible long code blocks with sticky headers, a Prompt Outline jump rail (`Alt+Up` / `Alt+Down` between user prompts), and an Omni local file viewer.
- Custom wallpapers and pixel mascots are off by default and don't load anything unless you enable them.

## Screenshots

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

## Good to know

- Estimated USD figures come from the public per-1M token rates in [`pricing-catalog.json`](pricing-catalog.json) and are reference-only; they do not reflect subscription quota drain. Models without a price entry show `N/A` cost while still counting toward token totals.
- Automatic compaction steps without an explicit model field infer one from neighboring steps in the same conversation. They appear in the Steps table, but are excluded from session speed and TTFT averages so they don't skew generation stats.
- Because the local MITM proxy is disabled, use the `AGY_CLI_AUTO_COMPACT_OVERRIDE` environment variable if you want to override the `agy` CLI auto-compact limit.

## Development

Requires Node.js (22.5+ recommended for built-in `node:sqlite`) and nothing else.

```text
.
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # MCP server entry
├── pricing-catalog.json         # Reference per-1M token rates and context windows
└── sidecars/panel/
    ├── main.mjs                 # Sidecar entry and local HTTP server
    ├── mcp-entry.mjs            # Stdio MCP server
    ├── bridge-daemon.mjs        # CDP / loopback bridge
    ├── standalone.mjs           # Standalone web UI CLI
    ├── cli-statusline.mjs       # agy CLI statusLine renderer
    ├── src/                     # Frontend SPA (zero-dep reactive DOM + Shadow DOM)
    ├── backend/                 # Scanners, SQLite readers, quota pools, exporters
    ├── prism/                   # Adapted Obsidian Prism UI and workbench scripts
    ├── shared/                  # Constants, formatters, settings normalization
    ├── scripts/                 # Bundler, workbench dev server, test harness, ZIP packer
    └── test/                    # node --test suite
```

All build and test commands run from `sidecars/panel/`:

```bash
cd sidecars/panel

npm run build          # Rebuild app.js, styles.css, and cache-busted index.html after editing src/
npm test               # Run node --test test/*.test.mjs
npm run standalone -- --port 8787
npm run workbench      # Local workbench dev server
npm run dev:audit      # Interactive dev audit harness
npm run pack:release   # Build dist/usage-monitor.zip
```

If you change anything under `sidecars/panel/src/`, run `npm run build` and `npm test` before opening a PR.

## License & Credits

Licensed under [`GPL-3.0-only`](LICENSE). Full copyright, copyleft, and third-party license details are in [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

- Telemetry engine forked from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor).
- UI, motion, Home Studio, effort slider, Omni viewer, wallpaper, and mascot modules adapted from **Obsidian Prism** by [`RMvdesi`](https://github.com/RMvdesi/obsidian-prism) (`Copyright (C) 2026 RMvdesi`, `GPL-3.0-only`).
- Incorporates MIT-licensed code and assets from [`0DNANCY/agy-claude-style`](https://github.com/0DNANCY/agy-claude-style), [`LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider`](https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider), and [`wp3171216237/dsh-TUI`](https://github.com/wp3171216237/dsh-TUI), along with design credits noted in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

This is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Google LLC. "Google" and "Antigravity" are trademarks of Google LLC used here only to describe compatibility.
