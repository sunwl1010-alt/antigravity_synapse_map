# Antigravity Synapse Map (`antigravity_synapse_map`)

> 专为 **Google Antigravity** 打造的零外部依赖可视化非线性对话图谱与分支工作区插件，基于 **MCP Apps（`ui://`）**、本地 `stdio` MCP 工具与轻量生命周期 Hook 构建。

受 [`liangmianya/dsh-synapse`](https://github.com/liangmianya/dsh-synapse) 启发，**Synapse Map** 将 Antigravity 本地的对话日志（`transcript.jsonl` / `transcript_full.jsonl`）实时投影为交互式节点画布，**完全不改动**模型提示词、工具 Schema 或 KV-cache 前缀，让你在复杂工程会话中一眼看清主线、子代理和探索分支的完整脉络。

---

## 核心特性

### 1. 轮次级可视化卡片 & 竖向默认排版
- 将每轮 `<USER_REQUEST>` 提问、最终回答、Token 统计、可折叠的 `thinking` 思考过程、成对的工具调用轨迹与生成产物（Artifacts）聚合为一张结构清晰的轮次卡片。
- 默认采用**竖向（`↕ 竖向`）**自上而下排布，子代理与子分支向右分叉延伸；工具栏和设置页均支持一键切换为**横向（`↔ 横向`）**排版。

### 2. 原生子代理 DAG & 上下文种子分支
- **自动识别子代理树**：自动解析 `invoke_subagent` 派发关系（含多层子代理与未命名复核子代理），用虚线连接并在顶部收敛为紧凑的折叠下拉菜单（`⑂ 分支/子代理 (N) ▸`），避免海量卡片/标签遮挡主画布。
- **任意节点开分支（`⑂ 分支追问`）**：基于任意历史轮次发起上下文种子分支（底层调用 Antigravity `target: "new"` 扩展能力在新后台对话启动），将父子拓扑边持久化到 `${PLUGIN_DATA}/graph-state.json`，并能从 `transcript_full.jsonl` 自动恢复被截断的分支标题。

### 3. 专为侧边栏（`aux_pane`）打磨的交互体验
- **开屏即读**：进入 `Aux` 侧边栏模式时自动收起左侧对话列表，并将镜头以原生 `100%` 清晰比例聚焦到当前对话的最新轮次卡片（窄窗下温和自适应缩放）。
- **双击卡片动态展开 + 挂载引用胶囊**：在 `Aux` 模式下双击任意轮次卡片，卡片会按实际正文高度自动展开并同步重排下游卡片位置（无需拖拽内部小滚动条），同时自动复制定位关键词并将该轮上下文挂载到 Antigravity 输入框的**引用胶囊**（`updateModelContext`）。
- **紧凑底部追问条**：在底部轻量弹出的输入条中可自由切换 **「分支」**（基于所选轮次新开分支）或 **「直发左侧对话」**（直接追问当前正在进行的对话）；点击末尾虚线 `＋ 继续提问` 卡片默认直发当前对话。
- **划词浮动操作条**：在卡片内选中任意正文片段，可直接点击「引用到输入框」、「追问」、「分支」或「复制」。

### 4. Global 全宽工作区视图（`global`）
- 从 Antigravity 左侧 **Plugins → Synapse Map** 打开全宽页面，适合跨对话全局检索、工作区切换、子树单独聚焦（`聚焦` / `取消聚焦`）以及在右侧详情抽屉中逐条查看思考过程与工具入参/出参；在不支持直接发消息的全局视图中，提问操作会自动降级为编辑/带上下文复制。

### 5. 防误触布局锁定 & 高性能虚拟视口
- **默认锁定自动布局**：`allowCardDrag` 默认关闭，点击、双击展开或划词复制时不会不小心把卡片拖歪；后续如需手动微调节点位置，可在 **`☰ 侧边栏 → ⚙ 设置 → 卡片布局锁定`** 中切换为允许拖拽，或点击 **`重置所有拖拽坐标`** 一键恢复整齐排版。
- **大规模画布流畅渲染**：列表索引仅保留轻量摘要，正文与工具详情按可视区域及 `512 KiB` 单响应预算惰性加载；配合 `1024px` 空间哈希（`RegionIndex`）、双级 LOD 裁剪与 `6ms` 分帧挂载，长会话也能保持流畅。
- **防后台抢焦索引 Hook**：通过 `SessionStart` / `PreInvocation` / `PostInvocation` / `Stop` 记录工作区归属（始终返回 `{}`，零上下文注入），并过滤后台子代理或循环任务的重复事件，防止后台会话抢占当前激活焦点。

---

## 架构概览

```text
Antigravity App (v2.34.0+)
 ├── 侧边栏模式 (aux_pane) / 全局页面 (global)
 │     └── dist/synapse-app.html（单文件产物，ui://synapse-map/app.html，基于 @modelcontextprotocol/ext-apps）
 ├── 生命周期 Hooks (hooks.json) ──► scripts/hook-index.mjs ──► ${PLUGIN_DATA}/sessions-index.jsonl
 └── MCP Server (stdio) ──► server/mcp-server.mjs
                              ├── server/transcript-parser.mjs（只读解析 transcript.jsonl 与子代理/分支拓扑）
                              ├── server/body-reader.mjs      （受限字节预算下按需水合 transcript_full.jsonl）
                              └── server/graph-store.mjs      （带跨进程文件锁持久化 ${PLUGIN_DATA}/graph-state.json）
```

---

## 安装方法

> 零外部 npm 依赖，只需系统拥有 **Node.js（`>= 20`）** 或使用 Antigravity 内置运行时（`agy-node` / `"command": "node"`）即可直接运行。

### 方式一：下载 Release 压缩包直接解压（推荐普通用户）
1. 前往仓库的 **GitHub Releases** 页面下载最新压缩包（如 `antigravity_synapse_map-v0.1.0.zip`）。
2. 将压缩包**直接解压**到 Antigravity 全局插件目录，确认第一层目录下就能看到 `plugin.json`：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\synapse-map\plugin.json`
   - **macOS / Linux**：`~/.gemini/config/plugins/synapse-map/plugin.json`
3. 完全重启 Antigravity（或在 Plugins 设置页确认 **Synapse Map** 已启用）即可使用。

### 方式二：克隆仓库并运行一键安装脚本（适合更新与二次修改）
```bash
git clone https://github.com/sunwl1010-alt/antigravity_synapse_map.git
cd antigravity_synapse_map

node scripts/install-local.mjs
# Windows 若未将 Node.js 加入全局 PATH，可直接使用 Antigravity 内置运行时：
agy-node scripts/install-local.mjs
```

### 方式三：使用 Antigravity CLI 安装
```bash
agy plugin install /path/to/antigravity_synapse_map
# 可选严格校验：
agy plugin validate --strict /path/to/antigravity_synapse_map
```

> **提示**：插件内部标识仍保持 `synapse-map`，后续通过 `git pull` 或新版压缩包升级时，用户本机保存在 `~/.gemini/antigravity/plugin_data/synapse-map/` 的偏好设置与分支关系不会丢失。

---

## 快速上手

1. **打开侧边栏视图（Aux 模式）**：点击对话右侧面板顶部 `+` → **Plugins → Synapse Map**，或直接在聊天框输入 `/synapse-map`。按 `Ctrl+Shift+M`（macOS 为 `Cmd+Shift+M`）可放大/还原面板。
2. **打开全局工作区视图（Global 模式）**：从 Antigravity 左侧栏点击 **Plugins → Synapse Map**。
3. **顶部快捷导航**：使用 `⚡ 最新: 第 N 轮` 迅速回到主线最新轮次，或点开 `⑂ 分支/子代理 (N) ▸` 下拉列表精准跳转到任意分支或子代理。
4. **调整排版与设置**：点击工具栏 `↕ 竖向 / ↔ 横向` 切换方向；点击左上角 `☰` 展开侧边栏并打开左下角 **`⚙ 设置`**，可配置滚轮行为、缩放灵敏度、阅读字号、快捷追问短语以及是否解锁卡片拖拽。
5. **纯文本会话检索**：可在对话中直接让 Agent 调用 `synapse_search_sessions` 按关键词检索历史会话与产物。

---

## 本地开发与测试

```bash
# 重新打包单文件 UI（输出到 dist/synapse-app.html）
node scripts/build-ui.mjs

# 校验全量 JS 语法与构建产物一致性
npm run check

# 运行单元测试与 MCP stdio 冒烟测试
npm test
```

*（在未全局安装 `node` 的 Windows 环境中，可将上述命令中的 `node` 替换为 `agy-node`。）*

---

## 开源协议

MIT License — 详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
