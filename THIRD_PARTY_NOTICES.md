# Third-Party Open Source Notices & Upstream Credits

> **Non-Affiliation & Trademark Disclaimer**
>
> **Antigravity Usage & Speed Monitor and Obsidian Prism are independent open-source projects and are not affiliated with or endorsed by Google LLC.**
> "Antigravity" and "Google" are trademarks or product names of Google LLC, referenced solely for descriptive compatibility purposes.

---

## 0. Primary Upstream Attribution (`Obsidian Prism`, `GPL-3.0-only`)

This repository incorporates and adapts the Optical UI, motion engine, workbench enhancements, effort slider, Home Studio dashboard UI, Omni native browser/file viewer, local wallpaper channel, pixel mascot rig, Composer Drafts (`Ch25`), zero-dep CSS Nesting flattener (`css-flatten.cjs`), 3-channel WebGL2 dither, and opt-in Host Performance Accelerator (`Ch26`) from Obsidian Prism (`v1.0.9`–`v1.1.0-beta.6`), alongside selected telemetry features, compatibility fixes, and SSD-wear/rendering optimizations from `yuhuan-dev/antigravity-usage-monitor` (`v1.5.5`–`v1.6.4` and targeted fix branches):

- **Project**: Obsidian Prism (黑曜棱镜)
- **Author**: `RMvdesi`
- **Repository**: <https://github.com/RMvdesi/obsidian-prism>
- **Copyright**: `Copyright (C) 2026 RMvdesi`
- **License**: GNU General Public License v3.0 (`GPL-3.0-only`)

All ported and adapted files carry modification headers noting the adaptation date (`2026-11-26`, `2026-12-09` for `v1.5.5`–`v1.6.2` / Obsidian Prism `v1.0.9` merges, and `2026-12-17` for `v1.6.3`–`v1.6.4` / fix-branch & Obsidian Prism `v1.1.0-beta.6` compatibility and efficiency ports) for `antigravity-usage-monitor`, and the combined work remains licensed under **`GPL-3.0-only`** with full attribution preserved in [`LICENSE`](./LICENSE), [`NOTICE`](./NOTICE), [`README.md`](./README.md), and the Settings UI.

### Key Ported Upstream Compatibility & Efficiency Commits (`2026-12-17`)
- **`yuhuan-dev/antigravity-usage-monitor`** (`v1.5.5`–`v1.6.4` + fix branches): `48dde0a`, `69bb9dd`, `796c683`, `2daf568`, `4383b6a`, `12a3b5a`, `5036c19`, `eefef4f`, `9ce1c17`, `e8ea59c`, `cfa5d23`, `a5f9068`, `2e9f2ca`, `6533ac7`, `ebef0d8`, `33a044a`, `2adab3e`, `fae1db0`, `da74411`, `7b4120b`, `900adf0`, `9184412`.
- **`RMvdesi/obsidian-prism`** (`v1.0.9`–`v1.1.0-beta.6`): `e384d5b3`, `d4bf5923`, `4eaf27f2`, `89b4beaf`, `2de8a56d`, `716cf90` (selected bugfixes and `Ch26` / observer-scoping optimizations only; excluded features remain omitted).

---

## 1. Absorbed Upstream Open-Source Projects (MIT License — GPL-3.0 Compatible)

The adapted Obsidian Prism modules incorporate or build upon the following MIT-licensed open-source projects, whose original copyright notices and permission statements are preserved in full below:

### 1.1 `0DNANCY/agy-claude-style`
- **Repository**: <https://github.com/0DNANCY/agy-claude-style>
- **Copyright**: `Copyright (c) 2026 0DNANCY`
- **Original License**: MIT License
- **Scope**: Optical UI theme foundation, 4-tier spring choreography base, WebGL2 horizon glow & character matrix ripple field, pixel mascot rig foundation, and zero-dependency bundle compiler patterns.

### 1.2 `LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider`
- **Repository**: <https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider>
- **Copyright**: `Copyright (c) 2026 月上寒 (LLYSH-HANNARI)`
- **Original License**: MIT License (compatible with `GPL-3.0-only`)
- **Scope**: Interactive reasoning effort slider inside the model selector menu (`sidecars/panel/prism/effort-slider/`), enhanced with smart coexistence yielding and MutationObserver throttling.

### 1.3 `wp3171216237/dsh-TUI` (`assets/deepy`)
- **Repository**: <https://github.com/wp3171216237/dsh-TUI>
- **Copyright**: `Copyright (c) 2026 chimney (@wp3171216237)`
- **Original License**: MIT License (compatible with `GPL-3.0-only`)
- **Scope**: Visual silhouette, cobalt-blue + white-belly palette, and water-spout animation concept of the **Deepy** DeepSeek pixel whale mascot adapted inside `dual-mascot-rig.js`.

---

## 2. Upstream Design Inspiration & Concept Credits

- **`Nwflower/dsh-claude-style`** (<https://github.com/Nwflower/dsh-claude-style>) — Studio-style minimalist typography, clean composer framing, and warm editorial surface aesthetics.
- **`Microqian2th/dsh-codex-effort-slider`** (<https://github.com/Microqian2th/dsh-codex-effort-slider>) — Starfield energy track, hysteresis detent snapping, and damped motion curves for reasoning effort controls.
- **`mobius/dsh-performance-slider`** (<https://github.com/mobius/dsh-performance-slider>) — Interactive performance tier slider concepts and visual feedback patterns.
- **`claudenoshujin/claude-web`** (by `lulu`, <https://github.com/claudenoshujin/claude-web>) — Mascot pile & micro-ecology interaction inspiration (clean-room independent implementation).

---

## 3. Preserved Upstream MIT License Text

```text
MIT License

Copyright (c) 2026 0DNANCY (agy-claude-style)
Copyright (c) 2026 月上寒 / LLYSH-HANNARI (antigravity-Codex-Claude-effort-slider)
Copyright (c) 2026 chimney / @wp3171216237 (dsh-TUI / Deepy mascot reference)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
