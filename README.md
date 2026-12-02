# Antigravity Usage & Speed Monitor

[Latest release](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest) · [Download ZIP](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip)

A local usage monitor and UI mod for Google Antigravity (Desktop, IDE, and the `agy` CLI). It tracks live generation speed, time-to-first-token, context breakdown, 5-hour/weekly quotas, and historical token usage, and bundles an adapted port of [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism).

Runs on plain Node.js ESM with no npm dependencies.

![Antigravity 2.0 with Obsidian Prism Home Studio and the Usage Monitor sidebar](assets/preview.gif)

## Install

Clone straight into your Antigravity plugins directory. Keep the target folder named `usage-monitor` — there is no build or `npm install` step.

**macOS / Linux**

```bash
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

**Windows (PowerShell)**

```powershell
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git "$env:USERPROFILE\.gemini\config\plugins\usage-monitor"
```

**Manual ZIP**

Download [`usage-monitor.zip`](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip) and extract it into `~/.gemini/config/plugins/` so `plugin.json` ends up at `~/.gemini/config/plugins/usage-monitor/plugin.json`.

**Updating**

```bash
git -C ~/.gemini/config/plugins/usage-monitor pull --ff-only origin main
```

On SSH Remote setups, update the plugin on both your local machine and the remote host, then restart Antigravity (or toggle the plugin off and on under **Customizations → Installed**). Settings and cached history live outside the repo in `~/.gemini/antigravity/sidecar_data/usage-monitor/`, so pulls and reinstalls won't erase them.

## Usage

### Sidebar only

Enable `usage-monitor` under **Customizations → Installed** and open the **Usage Monitor** pane on the right. No launch flags required; the rest of the Antigravity UI stays stock.

### Titlebar / composer capsule and Obsidian Prism UI

Because this fork refuses to patch OS shortcuts or modify `app.asar`, start Antigravity with a local ephemeral remote-debugging port if you want the in-memory overlay and Prism UI:

```bash
antigravity --remote-debugging-port=0
```

With **Mount Mode** on **Dual-mount** (default) or **Composer**, the status capsule attaches to the titlebar/composer. Hover for a live summary, click to open the popover (or toggle the sidebar from the topbar), and right-click to force a refresh.

### `agy` CLI status line

The terminal status bar is off by default. Enable it from `/statusline` inside `agy`, from the plugin's Settings tab, or directly from your shell:

```bash
# Install the statusLine hook into ~/.gemini/antigravity-cli/settings.json
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --install --preset balanced --style pill

# Print a one-off JSON snapshot
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --json

# Remove the hook
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --uninstall
```

Common flags: `--preset compact|balanced|full`, `--style pill|bar|compact`, `--slots <list|auto>`, `--multi` / `--no-multi`, `--anomaly` / `--no-anomaly`, `--lang en-US|zh-CN|auto`, `--no-color`.

### Standalone web UI (headless / SSH)

You can run the full 4-tab UI in any browser without Antigravity Desktop open:

```bash
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/standalone.mjs --port 8787
```

It listens on `127.0.0.1` by default, so over SSH you can forward it (`ssh -L 8787:127.0.0.1:8787 user@host`) and open `http://localhost:8787`. Binding to `0.0.0.0` or any non-loopback `--host` requires `--token <secret>` (or `USAGE_MONITOR_STANDALONE_TOKEN`); otherwise the server refuses to start.

If `agy` isn't running, the standalone server reads local SQLite/transcript data from `~/.gemini/antigravity-cli` (`conversation_summaries.db`, `conversations/*.db`, `annotations/*.pbtxt`, `transcript.jsonl`) and hooks back into the Language Server automatically once `agy` starts. To have `agy` launch it automatically, set `USAGE_MONITOR_STANDALONE_PORT=8787` or add `"standalonePort": 8787` to your settings.

## What's inside

Switch between tabs with `1`–`4`, hit `R` to refresh, or press `/` to jump to the session picker.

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

- **Live:** Output speed (`tok/s`), TTFT, session averages, cache hit rate, estimated USD cost, and active tasks. Subagent and Native Swarm steps merge into the same timeline unless you filter to one agent. Below that is a per-bucket breakdown of the current context window (tool results, assistant replies, subagents, checkpoints, system prompt/tools, MCP tools, skills, user input/rules) and 5-hour/weekly quota bars across Gemini, Gemini 4 Argon/Carbon, and Claude & GPT pools with reset timers and a burn-rate popover (`?`).
- **Usage:** Token totals, uncached input vs. cache reads, thinking vs. reply tokens, and breakdowns by model, project, and session across `Today`, `24h`, `7d`, `14d`, `30d`, `All`, or custom date ranges (spans over 90 days switch to a daily calendar heatmap). Exports multi-sheet `.xlsx` files or Markdown reports to `~/Downloads`.
- **Steps:** Sortable per-step and per-model tables with LOESS throughput/TTFT curves, search, anomaly/compaction/slow-TTFT filter chips, hover timing details, and configurable token columns (`Ctx / Think / Reply`, `In / Out / Cache`, or custom format strings like `context:new:cache`).
- **Settings:** Capsule slot layout, popover width, model display names, per-model context limit overrides, JSON settings import/export, a session migrator (`agy` ↔ Desktop/IDE ↔ Legacy `.db`), and Obsidian Prism controls.

### Obsidian Prism workbench layer

Available whenever Antigravity is started with `--remote-debugging-port=0`:

- **Themes & motion:** Four themes (`Obsidian Dark`, `Warm Charcoal`, `Daylight Crystal`, `Warm Alabaster`), five accents, radius presets, custom code font/ligature settings, the interactive WebGL2 ripple background, and three animation presets (`Full Optical`, `Deep Focus`, `Silent Eco`). Effects pause automatically when the window is hidden.
- **Home Studio:** Overview stats, model breakdown, and 5-hour/weekly quota pace (`Healthy`, `Tight`, `Low`) right on the home screen. Over SSH Remote, it pulls the remote Linux sidecar's full history into your local Home Studio instead of only counting local sessions.
- **Editor & navigation tools:** Per-model reasoning effort slider in the model picker, collapsible long code blocks with sticky headers, a Prompt Outline rail (`Alt+Up` / `Alt+Down` between prompts), and an Omni local file viewer. Wallpapers and pixel mascots stay disabled until you turn them on.

## Differences from upstream

This is a hardened fork of [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) with the Obsidian Prism UI merged in. Compared to upstream, the following behaviors were removed or disabled:

- **Host files and launch shortcuts stay untouched:** Shortcut, `.desktop`, registry, and `argv.json` patching and UAC relaunches are removed, and `app.asar` is never modified. Enabling CDP is up to you via `--remote-debugging-port=0`.
- **Credential scraping and account switching are removed:** `account-credentials.ps1`, Windows Credential Manager / DPAPI access, binary secret scanning, and multi-account switching are stripped out.
- **Local MITM proxy is removed:** The CloudCode proxy, Windows proxy registry lookups, and `SetCloudCodeURL` RPC redirection are gone.
- **Updates are strictly manual:** Background startup fetches and silent auto-updates are disabled (`off` by default). Manual ZIP updates verify `.sha256` digests and block Zip Slip paths and symlinks.
- **CLI config edits are opt-in:** `enableCliStatusLine` defaults to `false`, so `~/.gemini/antigravity-cli/settings.json` isn't edited unless you explicitly enable it.

## Notes

- USD estimates come from public per-1M token rates in [`pricing-catalog.json`](pricing-catalog.json) and are rough reference numbers — they don't reflect subscription quota drain. Models missing a rate show `N/A` cost while still counting toward token totals.
- Automatic compaction steps without a model field inherit one from adjacent steps in the same conversation. They appear in **Steps**, but are left out of session speed and TTFT averages so they don't skew generation stats.
- With the local MITM proxy removed, set `AGY_CLI_AUTO_COMPACT_OVERRIDE` in your environment if you want to override the `agy` CLI auto-compact threshold.

## Development

Needs Node.js (22.5+ recommended for built-in `node:sqlite`) and nothing else.

```text
.
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # Stdio MCP server config
├── pricing-catalog.json         # Reference per-1M token rates & context limits
└── sidecars/panel/
    ├── main.mjs                 # Sidecar entry & local HTTP server
    ├── mcp-entry.mjs            # Stdio MCP server
    ├── bridge-daemon.mjs        # CDP / loopback bridge
    ├── standalone.mjs           # Standalone web UI CLI
    ├── cli-statusline.mjs       # agy CLI statusLine renderer
    ├── src/                     # Frontend SPA (zero-dep reactive DOM + Shadow DOM)
    ├── backend/                 # Scanners, SQLite readers, quota pools, exporters
    ├── prism/                   # Adapted Obsidian Prism UI & workbench scripts
    ├── shared/                  # Constants, formatters, settings normalization
    ├── scripts/                 # Bundler, workbench dev server, test harness, ZIP packer
    └── test/                    # node --test suite
```

Run build and test commands from `sidecars/panel/`:

```bash
cd sidecars/panel

npm run build          # Rebuild app.js, styles.css, and index.html after editing src/
npm test               # Run node --test test/*.test.mjs
npm run standalone -- --port 8787
npm run workbench      # Local workbench dev server
npm run dev:audit      # Interactive dev audit harness
npm run pack:release   # Package dist/usage-monitor.zip
```

Run `npm run build` and `npm test` before opening a PR if you touch anything under `sidecars/panel/src/`.

## License & Credits

Licensed under [`GPL-3.0-only`](LICENSE). See [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full copyright and attribution details.

- Telemetry engine forked from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor).
- UI, motion, Home Studio, effort slider, Omni viewer, wallpaper, and mascot modules adapted from **Obsidian Prism** by [`RMvdesi`](https://github.com/RMvdesi/obsidian-prism) (`Copyright (C) 2026 RMvdesi`, `GPL-3.0-only`).
- Includes MIT-licensed code and assets from [`0DNANCY/agy-claude-style`](https://github.com/0DNANCY/agy-claude-style), [`LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider`](https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider), and [`wp3171216237/dsh-TUI`](https://github.com/wp3171216237/dsh-TUI), along with design credits listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

Independent open-source project; not affiliated with, endorsed by, or sponsored by Google LLC. "Google" and "Antigravity" are trademarks of Google LLC used here only to describe compatibility.
