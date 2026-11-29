<div align="center">

<img src="assets/logo.svg" alt="Antigravity Usage & Speed Monitor Logo" width="84" />

# Antigravity Usage & Speed Monitor

**Security-hardened local usage, speed, context, and quota monitor + Obsidian Prism optical UI suite** for Google Antigravity 2.0, Antigravity IDE, and Antigravity CLI — with **zero external npm dependencies**.

[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-3b82f6?style=flat-square)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10b981?style=flat-square)](#architecture--local-development)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=flat-square)](#client-support)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.5%20recommended-339933?style=flat-square)](#architecture--local-development)

English · [简体中文](README.zh-CN.md)

[Security](#security-hardening) · [Features](#core-telemetry-features) · [Obsidian Prism](#obsidian-prism-optical-ui-suite) · [Screenshots](#screenshots) · [Clients](#client-support) · [Install](#installation--updating) · [Usage](#usage) · [Development](#architecture--local-development) · [Attribution](#attribution--license)

<br />

<img src="assets/preview.png" alt="Antigravity 2.0 Chat Homepage with Obsidian Prism Home Studio and Usage Monitor Sidebar" width="100%" />

<br />

[Latest Release](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest) · [Download ZIP (`usage-monitor.zip`)](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip)

</div>

---

## What This Fork Combines

`StickwoodJr/antigravity-usage-monitor` brings three pillars together in one self-contained Antigravity plugin:

- **Full-Stack Local Telemetry**: Live `tok/s` & `TTFT`, 10-category context inspection, multi-pool quota & burn-rate tracking, multi-agent / Native Swarm timeline attribution, historical heatmaps, native `.xlsx` / Markdown exports, and SSH Remote full-history synchronization across Desktop, IDE, and CLI.
- **Obsidian Prism Optical UI Suite**: Unified workbench styling (`4` optical themes, `5` accent tones, damped spring motion, Home Studio dashboard, cut-crystal Orchestrator Reasoning Effort Slider, Prompt Outline rail, and zero-byte opt-in Wallpaper & Pixel Mascot modules).
- **Hardened Security Posture**: Strips out OS shortcut/registry/launcher patching, credential store harvesting, local CloudCode MITM proxying, and unverified background auto-updates—keeping host mutations opt-in and verification strict.

---

## Security Hardening

This repository is a security-hardened fork of [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor). It keeps the full telemetry engine, sidebar webview, standalone web server, and overlay mount modes (`dual`, `composer`, `sidebar`) intact while disabling intrusive host mutations:

| Area | Upstream Behavior | This Hardened Fork |
| :--- | :--- | :--- |
| **OS Shortcuts, Registry & `argv.json`** | Auto-provisioned `.lnk` / `.desktop` shortcuts, `HKCU\Run` & `HKCU\Software\Classes` registry entries, `~/.antigravity-ide/argv.json` writes, and `-Verb RunAs` / WMI UAC relaunches | Removed `windows-shortcut-provision.ps1` and disabled all automatic shortcut, registry, `argv.json`, and UAC relaunch mutations. Launch Antigravity manually with `--remote-debugging-port=0` when using overlay mount modes. |
| **OAuth & Credential Vault** | Accessed Windows Credential Manager (`CredReadW`) / DPAPI vaults and scanned PE binaries for OAuth secrets | Removed `account-credentials.ps1`, credential vault access, and PE binary secret extraction. Multi-account credential switching is hard-disabled (`disabled_in_hardened_fork`). |
| **Network & CloudCode Traffic** | Spawned a local CloudCode MITM proxy, queried Windows proxy registry keys, and invoked `SetCloudCodeURL` RPC redirection | Hard-disabled the local CloudCode MITM proxy, proxy registry lookups, and `SetCloudCodeURL` redirection. |
| **Updates & Supply Chain** | Supported silent startup GitHub fetches, background `auto` updates, and unverified `codeload.github.com` branch-ZIP fallback | Removed silent startup fetches, `codeload` fallback, and background `auto` updates (`pluginUpdateMode` defaults to `off`). Manual release ZIP updates require a matching `.sha256` checksum and pass pure-Node PKZIP Zip Slip (`..` / absolute paths) and symlink checks. |
| **CLI Configuration** | Installed / enabled CLI `statusLine` automatically | `enableCliStatusLine` defaults to `false`, so `~/.gemini/antigravity-cli/settings.json` is never modified unless you explicitly opt in. |

> [!TIP]
> **Safe Operating Modes**
> - **Sidebar Only mode**: Runs inside Antigravity with zero launch flags and zero host mutations.
> - **Standalone Web Server**: Run `node sidecars/panel/standalone.mjs --port 8787` (binds to `127.0.0.1` by default) and open `http://localhost:8787`.
> - **Topbar / Dual / Composer Capsule & Obsidian Prism**: Close Antigravity and launch it manually with `--remote-debugging-port=0` so the local CDP bridge injects in memory without touching `app.asar`, OS shortcuts, or registry keys.

---

## Core Telemetry Features

### Live Monitoring & Multi-Agent Tracking
- **Customizable Metric Matrix**: Tracks output speed (`tok/s`), time-to-first-token (`TTFT`), session average speed, step & cumulative USD cost, cache hit rate, tightest remaining quota, and session tokens. Choose and reorder 4 active cards (out of 9 options) and drag-reorder overview sections.
- **Main Agent, Subagents & Native Swarm**: Merges main agent, spawned subagents, and Native Swarm worker steps chronologically (or filters to a single agent), renders optional turn rails, and expands running tasks inline.

### 10-Category Context Window Breakdown
- Inspects the latest request token allocation across **assistant replies, tool results, user messages, subagent notifications, checkpoints, system prompts, system tools, MCP tools, skills, and user rules**.
- Switch live between the main agent and spawned subagents, configure per-model context limits in **Preferences → Other → Model Context Settings**, or override CLI limits via `AGY_CLI_AUTO_COMPACT_OVERRIDE` (without any CloudCode MITM proxy).

### Quota Pools, Lease Reservation & Burn-Rate
- Tracks **5-hour and weekly quota pools**, reset countdowns, and cycle consumption across `Gemini`, `Gemini 4 Argon`, `Gemini 4 Carbon`, and `Claude & GPT` (plus Ultra `5x / 20x` tier badges).
- Renders an in-flight **lease reservation segment**, provides an account-isolated per-model burn-rate & equivalent full-pool cost popover (`?`), and retains cached quota state with a stale notice during upstream hiccups.

### Historical Analytics & Calendar Heatmap
- Explore usage across **`Today`**, **`24h`**, **`7d`**, **`14d`**, **`30d`**, **`All`**, or custom date/time windows.
- Breaks down **uncached input vs. cache-read savings**, **thinking vs. reply tokens**, **Model / Project (Workspace) / Session** rankings, client attribution (`Desktop App` / `IDE` / `CLI`), smooth hourly/daily trend curves (automatically switching to a GitHub-style daily calendar heatmap for spans `>90` days), and monthly stacked bars with pointer-following popovers.

### Call Details & Diagnostics
- Switch between **By Step** and **By Model** (featuring multi-model LOESS throughput & TTFT fit curves).
- Sort any column (`2–14` configurable columns), inspect hover TTFT/duration stage tooltips, spot highlighted compaction steps with diagnostic tooltips, filter with live search + **9 anomaly/compaction/low-cache/slow-TTFT chips**, and customize token display with DSL patterns such as `context:in:cache`.

### Exports, Backups & Cross-Client Migration
- **One-Click Reports**: Exports localized multi-sheet Excel (`.xlsx`) workbooks and Markdown summaries for Usage Statistics and Call Details to `~/Downloads` with an in-app reveal toast, plus portable JSON preference export/import.
- **Cross-Client Session Migrator**: Opt-in tool under **Preferences → Other** to move or clone conversations between `Antigravity CLI` ↔ `Desktop App / IDE` and `Legacy IDE (.db)` with isolated UUID rewriting to prevent mirror collisions or double billing.

### SSH Remote & Headless Linux Sync
- **Per-Endpoint Isolation**: Isolates trajectory caches, steps, and quota state per remote window (`endpointId`) across multiple SSH Remote sessions.
- **Full Remote Home Studio Bridging**: Automatically fetches complete remote-host rollups from the Linux sidecar back to your local desktop Home Studio via a 3-tier bridge (anchored CDP sidecar target → main-window `postMessage` bridge into `sidecar-iframe` / `plugin://` frames → unanchored CDP fallback with a 15-minute endpoint cache), avoiding desktop-local subsets.

---

## Obsidian Prism Optical UI Suite

Unifies the sidecar panel and Antigravity workbench under **Obsidian Prism** (`v1.0.8-beta.3`, `GPL-3.0-only` by [`@RMvdesi`](https://github.com/RMvdesi/obsidian-prism)):

- **4 Optical Themes & 5 Accent Tones**: Switch between `Obsidian Dark`, `Warm Charcoal`, `Daylight Crystal`, and `Warm Alabaster`, paired with `Follow Host`, `Cobalt`, `Iris`, `Amber`, or `Mono` accents, 3 corner radii scales, custom code fonts & ligatures, and 3 ambient/motion scene presets (`Full Optical`, `Deep Focus`, `Silent Eco`).
- **Motion, Optics & Zero-FPS Idle Discipline**: Hardware-accelerated damped springs, restrained Home → Conversation liftoff choreography, cursor-reactive Prism rim glow, 5-step ink streaming, 3-state `0fps` edge aura, toggleable WebGL2 ripple, and toggleable smooth caret — pausing continuous animations when hidden without freezing embedded view entrances.
- **Home Studio Dashboard & Quota Pace**: Embeds an **Overview / Models / Quotas** Studio card on the Antigravity home screen backed by `prism-home-adapter.mjs`, displaying 5-hour & weekly depletion pace badges (`Healthy` / `Tight` / `Low`), remote-host status badges, and a quick `Open Usage Monitor` launcher.
- **Workbench Controls & Reasoning Effort Slider**: Interactive titlebar/composer capsule (hover for live telemetry HUD, click for the 4-tab popover or sidebar toggle, plus Swarm launcher button, right-click to refresh), cut-crystal Orchestrator **Reasoning Effort Slider** with per-model memory, sticky code headers & manual folding (`>= 48` lines), **Prompt Outline** navigation rail (`Alt+Up` / `Alt+Down` & Fold Steps), 24-variable cross-origin sidecar theme sync, and Omni local file viewer.
- **Zero-Byte Opt-In Modules**: **Custom Wallpapers Beta** and **Interactive Pixel Mascots** are off by default and emit `0` bytes into host channels unless enabled.

---

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/context.png" alt="Live Overview and Quotas" />
      <br />
      <b>Live Overview</b>
      <br />
      <sub>Live TPS, TTFT, 10-category context breakdown, 5h/weekly quota pools with reservation &amp; pace badges, and active tasks</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/analytics.png" alt="Usage Statistics and Heatmap" />
      <br />
      <b>Usage Statistics</b>
      <br />
      <sub>Token totals, cache-read savings, daily calendar heatmap, and Model / Project / Session breakdowns</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/subagents.png" alt="Call Details (Steps)" />
      <br />
      <b>Call Details (Steps)</b>
      <br />
      <sub>Sortable per-step throughput, TTFT, <code>Ctx / Think / Reply</code> tokens, duration, cache hit rate, and estimated cost</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/settings.png" alt="Settings and Obsidian Prism Appearance" />
      <br />
      <b>Settings &amp; Obsidian Prism</b>
      <br />
      <sub>Language, accent color, Modern UI, Obsidian Prism optical themes, corner radius, and spring physics presets</sub>
    </td>
  </tr>
</table>

---

## Client Support

| Client | Status Capsule / Bar | Panel UI | Offline SQLite &amp; Logs | Context Limit Config | Modifies `app.asar` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Antigravity 2.0 (Desktop)** | Titlebar / Composer (manual CDP flag) | Popover + Right Sidebar | Yes | Read-only catalog (CDP hook disabled by default) | No |
| **Antigravity IDE** | Titlebar / Composer (manual CDP flag) | Capsule Popover | Yes | Read-only catalog (CDP hook disabled by default) | No |
| **Antigravity CLI (`agy`)** | Opt-in Native ANSI `statusLine` | Standalone Web (`--port`) | Yes (`node:sqlite` + `.pbtxt`) | `AGY_CLI_AUTO_COMPACT_OVERRIDE` | No |
| **SSH Remote / Headless Linux** | Per-Endpoint Capsule / ANSI `statusLine` | SSH Overlay + Home Sync / `--token` Web | Yes | Per-Endpoint Env | No |

---

## Installation & Updating

Keep the plugin directory name as `usage-monitor`. **No `npm install` is required.**

### Option 1: Git Clone (Recommended)

```powershell
# Windows (PowerShell)
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git "$env:USERPROFILE\.gemini\config\plugins\usage-monitor"
```

```bash
# macOS / Linux
git clone --filter=blob:none --single-branch https://github.com/StickwoodJr/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

Or paste this directly into Antigravity:

```text
Clone https://github.com/StickwoodJr/antigravity-usage-monitor with --filter=blob:none --single-branch to ~/.gemini/config/plugins/usage-monitor and enable the plugin
```

### Option 2: Release ZIP

Download [`usage-monitor.zip`](https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip) and extract it into `~/.gemini/config/plugins/` so the resulting directory path is `~/.gemini/config/plugins/usage-monitor`.

<details>
<summary>Windows PowerShell command for Release ZIP installation</summary>

```powershell
$pluginsDir = "$env:USERPROFILE\.gemini\config\plugins"
New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
Invoke-WebRequest -Uri "https://github.com/StickwoodJr/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip" -OutFile "$env:TEMP\usage-monitor.zip"
Expand-Archive -Path "$env:TEMP\usage-monitor.zip" -DestinationPath $pluginsDir -Force
```

</details>

### Updating

- **Windows (PowerShell)**:
  ```powershell
  git -C "$env:USERPROFILE\.gemini\config\plugins\usage-monitor" pull --ff-only origin main
  ```
- **macOS / Linux**:
  ```bash
  git -C ~/.gemini/config/plugins/usage-monitor pull --ff-only origin main
  ```
- **SSH Remote setups**: Update the plugin on **both** your local desktop host and the remote Linux host, then restart Antigravity (or toggle the plugin off/on under **Customizations → Installed**) so both the host Prism/bridge scripts and remote sidecar reload cleanly.
- **In-Panel Manual Updates**: Update checks default to `Off`. Under **Preferences → General**, you can switch to `Manual` for SHA-256 + Zip Slip verified release ZIP checks. Settings and trajectory caches live outside the plugin code folder (`~/.gemini/antigravity/sidecar_data/usage-monitor/`), so updates preserve history.

---

## Usage

### 1. Sidebar Mode (Zero Flags)
1. Open **Customizations → Installed** in Antigravity and enable `usage-monitor`.
2. Open the **Usage Monitor** pane in the right auxiliary sidebar (or switch **Mount Mode** to **Sidebar only**). Requires no launch flags.

### 2. Antigravity 2.0 Desktop & IDE (Capsule Overlay + Obsidian Prism)
1. Close Antigravity and launch it with `--remote-debugging-port=0` so `DevToolsActivePort` is exposed locally.
2. Keep **Mount Mode** on **Dual-mount** (default) or **Composer**.
3. Use the capsule: **hover** for live HUD, **click** for the 4-tab popover (or click the topbar capsule / Swarm button to open the sidebar / Swarm UI), and **right-click** to force-refresh.

<details>
<summary>Keyboard Shortcuts (Monitor Panel & Workbench)</summary>

| Key | Scope | Action |
| :--- | :--- | :--- |
| `1` / `2` / `3` / `4` | Usage Monitor Panel | Switch between **Live**, **Usage**, **Steps**, and **Settings** tabs |
| `R` | Usage Monitor Panel | Force refresh telemetry |
| `/` | Usage Monitor Panel | Open and focus the conversation selector search |
| `Alt + Up` / `Alt + Down` | Antigravity Workbench | Jump to previous / next user prompt turn via Prompt Outline |

</details>

### 3. Antigravity CLI (`agy`) `statusLine`
CLI `statusLine` is **opt-in** (`enableCliStatusLine: false` by default). Enable it with `/statusline` inside `agy`, via **Preferences → Structure → Mount & Capsule Bar**, or from the terminal:

```bash
# Install bottom ANSI statusLine into ~/.gemini/antigravity-cli/settings.json
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --install --preset balanced --style pill

# One-shot JSON telemetry snapshot
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --json

# Remove statusLine integration cleanly
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-statusline.mjs --uninstall
```

<details>
<summary>Supported <code>cli-statusline.mjs</code> flags</summary>

- `--preset compact|balanced|full` — Slot density preset
- `--style pill|bar|compact` — 24-bit color pill gauges, transparent bar gauges, or compact text
- `--slots <list|auto>` — Customize 1–6 slots (e.g. `tps,ttft,cache_hit,session_cost,quota_auto,context`)
- `--multi` / `--no-multi` — Toggle active multi-session counter
- `--anomaly` / `--no-anomaly` — Toggle latest step anomaly badge
- `--lang zh-CN|en-US|auto`, `--no-color` — Language and monochrome ANSI output

</details>

### 4. Standalone Web Server (Headless / Remote)

```bash
# 1. Start on the host (binds to 127.0.0.1:8787 by default)
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/standalone.mjs --port 8787

# 2. Forward the port over SSH and open http://localhost:8787
ssh -L 8787:127.0.0.1:8787 user@your-server
```

<details>
<summary>Standalone flags, background auto-start, and non-loopback token authentication</summary>

- **Non-loopback Auth**: Binding `--host 0.0.0.0` or any non-loopback address strictly requires `--token <secret>` (or `USAGE_MONITOR_STANDALONE_TOKEN`); starting exposed without a token is rejected.
- **Auto-start with `agy`**: Set `USAGE_MONITOR_STANDALONE_PORT=8787` or `"standalonePort": 8787` in `~/.gemini/antigravity-cli/sidecar_data/usage-monitor/panel/data/settings.json`.
- **Path & Server Overrides**: Supports `--data-dir`, `--app-data-dir`, `--gemini-dir`, `--ls-addr`, and `--csrf-token`.
- **Offline CLI Fallback**: When `agy` is stopped, the standalone server reads `~/.gemini/antigravity-cli` (`conversation_summaries.db`, `conversations/*.db`, `annotations/*.pbtxt`, and `transcript.jsonl`) and seamlessly upgrades once the Language Server comes back online.

</details>

---

## Configuration & Calculation Notes

<details>
<summary>UI customization: mount modes, popover sizing, capsule slots, token DSL, and model formats</summary>

- **Mount Mode & Popover Width**: Switch between **Dual-mount (Top Bar + Sidebar)**, **Composer**, and **Sidebar only**. Popover width defaults to **Auto Fit** (expands cleanly within window bounds) or a fixed width (`440–1080 px`).
- **Capsule Slots**: Pick 1–5 metric slots and drag-reorder (default: Output Speed, TTFT, Context Usage) plus an optional active-session indicator.
- **Call Details Token DSL & Grading**: Toggle agent badges, turn rails (off by default), and speed color grading (off by default). Choose `Ctx / Think / Reply`, `In / Out / Cache` (with per-item USD tooltips), or custom DSL strings like `context:new:cache` or `in:out:cache`.
- **Model Name Formatting**: Choose **Compact short alias** (`argon-4-high`), **Full raw ID**, or **Trimmed raw ID** (strips `gemini-` / `claude-` / `gpt-` prefixes while preserving `·compact` suffixes).
- **Per-Model Context Limits**: Configure limits per model series or follow host defaults under **Preferences → Other → Model Context Settings**.

</details>

<details>
<summary>Model resolution, compaction inference, cost reference pricing, and data directories</summary>

- **Model Resolution**: Read directly from step usage payloads or matching generator metadata; explicit models are never overwritten. Automatic compaction steps missing a model field infer from adjacent steps in the same conversation (checking prior steps first, preferring same provider), or display as unknown compaction if none exist.
- **USD Reference Pricing**: If a model or price entry is unresolved, step cost stays pending while tokens still roll into totals. Estimated USD figures use public per-million-token pricing in [`pricing-catalog.json`](pricing-catalog.json) for reference only and do **not** reflect subscription quota consumption.
- **Speed & TTFT Averages**: Compaction steps show request TPS in step tables but are excluded from session speed and TTFT averages so averages reflect generation performance accurately.
- **Data Persistence**: Settings and cached trajectory rollups are stored in `~/.gemini/antigravity/sidecar_data/usage-monitor/` (or `sidecars/panel/.data/` in standalone mode).

</details>

---

## Architecture & Local Development

Everything runs on pure **Node.js ESM** (Node.js `22.5+` recommended for built-in `node:sqlite`) and a custom zero-dependency reactive DOM engine (`defineComponent` + `domPatch` with Shadow DOM encapsulation for host overlays).

```text
.
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # MCP server entrypoint configuration
├── pricing-catalog.json         # Reference per-1M token pricing & context limits
└── sidecars/panel/
    ├── main.mjs                 # Sidecar worker supervisor + static UI HTTP server
    ├── mcp-entry.mjs            # Stdio MCP entrypoint
    ├── bridge-daemon.mjs        # Local CDP / loopback HTTP bridge daemon
    ├── standalone.mjs           # Standalone Web UI server
    ├── cli-statusline.mjs       # Antigravity CLI 24-bit ANSI statusLine renderer
    ├── src/                     # Frontend SPA source (components, stores, styles, views)
    ├── backend/                 # Scanners, SQLite/WAL readers, quota pools, CDP bridge, exporters
    ├── prism/                   # Obsidian Prism optical UI, choreography, Home Studio, workbench
    ├── shared/                  # Shared constants, formatting & settings normalization
    ├── scripts/                 # Bundle compiler, dev harness, workbench dev, ZIP packer
    └── test/                    # Node test runner unit & integration suite
```

### Commands

Run inside `sidecars/panel/`:

```bash
cd sidecars/panel

# Rebuild app.js, styles.css, and cache-busted index.html after editing src/
npm run build

# Run full unit & integration test suite (node --test test/*.test.mjs)
npm test

# Start standalone web UI (binds 127.0.0.1:8787 by default)
npm run standalone -- --port 8787

# Local workbench dev server / interactive audit harness / ZIP packager
npm run workbench
npm run dev:audit
npm run pack:release
```

If you modify files under `sidecars/panel/src/`, please rebuild via `npm run build` and ensure `npm test` passes before opening a PR.

---

## Attribution & License

This project is licensed under the **[GNU General Public License v3.0 (`GPL-3.0-only`)](LICENSE)**. See [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for complete copyright, copyleft, and upstream license notices.

- **Telemetry Engine**: Forked and security-hardened from [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor).
- **Obsidian Prism Optical UI Suite**: Ported and adapted from [`RMvdesi/obsidian-prism`](https://github.com/RMvdesi/obsidian-prism) (`Copyright (C) 2026 RMvdesi`, `GPL-3.0-only`).
- **Absorbed MIT Components & Inspirations**: Preserves upstream MIT notices for `0DNANCY/agy-claude-style`, `LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider`, and `wp3171216237/dsh-TUI`, along with design credits documented in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- **Non-Affiliation Disclaimer**: This is an independent open-source project and is **not** affiliated with, endorsed by, or sponsored by Google LLC. "Antigravity" and "Google" are trademarks or product names of Google LLC used solely for descriptive compatibility.
