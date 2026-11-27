---
name: synapse-map
description: >-
  Open the interactive Synapse Map canvas to explore conversation turns, subagent
  trees, tool call traces, and workspace session history, or search sessions in
  text mode. Use when the user asks to view a conversation map, session graph,
  branching workspace, or invokes /synapse-map.
---

# Synapse Map

Use the `synapse-map_synapse` MCP tools to visualize and navigate Antigravity conversations as a non-linear node canvas:

1. **Interactive Canvas (`open_synapse_map`)**:
   - Call `open_synapse_map` (from server `synapse-map_synapse`) when the user asks to open the conversation map, inspect subagent/branch topology, or runs `/synapse-map`.
   - Pass `{}` (empty arguments) to focus the most recent active conversation/workspace, or pass `conversationId`, `workspacePath`, or `focusStepIndex` when targeting a specific session or turn.
   - In Antigravity App, calling `open_synapse_map` opens or updates the interactive **Synapse Map** side panel (`aux_pane`). Users can also open the full-width **Global** view from **Plugins** in the left sidebar.

2. **Text / CLI Search (`synapse_search_sessions`)**:
   - In CLI or non-UI environments (or when the user asks to search across past conversations without opening a graph), call `synapse_search_sessions` with `query` and/or `workspacePath` to return structured turns, subagent links, and artifact paths.
