# Antigravity Synapse Map (`antigravity_synapse_map`)

> A visual, non-linear conversation workspace and branching map plugin for **Google Antigravity**, built with zero external runtime dependencies on **MCP Apps (`ui://`)**, local `stdio` MCP tools, and lightweight lifecycle hooks.
>
> 专为 **Google Antigravity** 打造的零外部依赖可视化非线性对话图谱与分支工作区插件。

Inspired by [`liangmianya/dsh-synapse`](https://github.com/liangmianya/dsh-synapse), **Synapse Map** projects Antigravity's local conversation logs (`transcript.jsonl` / `transcript_full.jsonl`) into an interactive canvas without altering model prompts, tool schemas, or KV-cache prefixes.

---

## Key Features / 核心特性

- **Turn-Level Visual Cards & Vertical-Default Layout**
  - Groups each `<USER_REQUEST>`, final assistant answer, token usage, collapsible `thinking`, sequentially paired tool traces, and artifacts into one clean Turn card.
  - Defaults to **vertical** (`↕ 竖向`) top-to-bottom progression with subagents and branches forking to the right, and supports switching to **horizontal** (`↔ 横向`) in the toolbar or Settings.
- **Native Subagent DAG + Context-Seeded Branching**
  - Automatically links `invoke_subagent` calls (including multi-level trees and unnamed reviewer subagents) with dashed edges and collapses them cleanly into a top header dropdown (`⑂ 分支/子代理 (N) ▸`) so long sessions stay uncluttered.
  - Supports **context-seeded branching** from any Turn card via Antigravity's `target: "new"` extension (`⑂ 分支追问`) while persisting parent-child topology in `${PLUGIN_DATA}/graph-state.json` and recovering truncated branch titles cleanly.
- **Tailored Side Panel (`aux_pane`) Experience**
  - Opens alongside the live conversation (`Ctrl+Shift+M` / `Cmd+Shift+M` to maximize) with the sidebar collapsed by default, focusing directly on the latest Turn card at crisp `100%` readable scale.
  - **Double-click any Turn card** in Aux mode to toggle dynamic content-height expansion (no internal scrollbar needed for reading) and automatically copy a locate keyword + attach that Turn as a **Context Pill** (`updateModelContext`).
  - **Compact bottom composer dock** supports both **Branch (`分支`)** from any card and **Direct Continue (`直发左侧对话`)** on the active conversation (triggered cleanly from the trailing `＋ 继续提问` card or mode toggle).
  - **Text selection floating bar** lets you quote snippets directly into Antigravity's input box, follow up, branch, or copy.
- **Full-Width Global Workspace Explorer (`global`)**
  - Open **Plugins → Synapse Map** in the left sidebar for cross-conversation search, subtree focusing, full Inspector drawer details, and copy / copy-with-context prompts.
- **Accidental-Drag Layout Protection**
  - Automatic card layout is **locked by default** (`allowCardDrag: false`) so clicking, double-clicking, or selecting text never pulls cards out of alignment. Manual card dragging can be turned on or off anytime in **`⚙ 设置 → 卡片布局锁定`**, alongside **`重置所有拖拽坐标`**.
- **High-Scale Canvas Performance & Safe Background Indexing**
  - Summaries (~280 chars) power the graph index; full Markdown bodies, thinking traces, and tool payloads hydrate lazily from `transcript_full.jsonl` within a strict `512 KiB` response cap.
  - `1024px` spatial hash (`RegionIndex`), dual-LOD viewport culling, `6ms` time-sliced DOM mounting, and byte-budgeted LRU caches.
  - Background-safe hooks (`SessionStart` / `PreInvocation` / `PostInvocation` / `Stop`, returning `{}` with zero prompt injection) group conversations by workspace without letting background subagents/loops steal active focus.

---

## Architecture / 架构概览

```text
Antigravity App (v2.34.0+)
 ├── Side Panel (aux_pane) / Global View (global)
 │     └── dist/synapse-app.html (ui://synapse-map/app.html via @modelcontextprotocol/ext-apps)
 ├── Hooks (hooks.json) ──► scripts/hook-index.mjs ──► ${PLUGIN_DATA}/sessions-index.jsonl
 └── MCP Client (stdio) ──► server/mcp-server.mjs
                              ├── server/transcript-parser.mjs (read-only transcript.jsonl + Subagent/Branch DAG)
                              ├── server/body-reader.mjs       (bounded on-demand transcript_full.jsonl)
                              └── server/graph-store.mjs       (atomic locked ${PLUGIN_DATA}/graph-state.json)
```

---

## Installation / 安装方法

*(Requires Node.js `>= 20` or Antigravity's bundled `agy-node` / `"command": "node"` runtime — zero `npm install` needed.)*

### Option 1: Install from Release ZIP (Fastest for End Users / 压缩包一键解压)

1. Download the release archive (`antigravity_synapse_map-v*.zip`) from **GitHub Releases**.
2. Extract it into Antigravity's global plugins directory so that `plugin.json` is directly inside `plugins/synapse-map/`:
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\synapse-map\plugin.json`
   - **macOS / Linux**: `~/.gemini/config/plugins/synapse-map/plugin.json`
3. Restart Antigravity (or enable **Synapse Map** in Plugins settings).

### Option 2: Clone & Run Local Installer Script (从源码安装)

```bash
git clone https://github.com/sunwl1010-alt/antigravity_synapse_map.git
cd antigravity_synapse_map

node scripts/install-local.mjs
# On Windows without global Node.js on PATH:
agy-node scripts/install-local.mjs
```

### Option 3: Antigravity CLI

```bash
agy plugin install /path/to/antigravity_synapse_map
# Optional strict validation:
agy plugin validate --strict /path/to/antigravity_synapse_map
```

> **Note**: Plugin ID remains `synapse-map` inside Antigravity so your local plugin data under `~/.gemini/antigravity/plugin_data/synapse-map/` persists cleanly across updates.

---

## Usage / 快速上手

1. **Side Panel (`aux_pane`)**: Click `+` in the right side panel → **Plugins → Synapse Map**, or type `/synapse-map` in chat. Press `Ctrl+Shift+M` (`Cmd+Shift+M` on macOS) to toggle maximized canvas view.
2. **Global Workspace View (`global`)**: Open **Plugins → Synapse Map** from the left navigation sidebar.
3. **Top Ribbon**: Use `⚡ 最新: 第 N 轮` to jump back to the latest turn, or click `⑂ 分支/子代理 (N) ▸` to jump directly to any spawned subagent or branch.
4. **CLI / Text Search**: Ask the agent to search past sessions via `synapse_search_sessions`.

---

## Development & Testing / 开发与测试

```bash
# Rebuild single-file UI bundle (dist/synapse-app.html)
node scripts/build-ui.mjs

# Verify bundle freshness and JS syntax across all modules
npm run check

# Run unit tests + MCP stdio smoke tests
npm test
```

*(On Windows without global `node` on `PATH`, substitute `agy-node` for `node`.)*

---

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
