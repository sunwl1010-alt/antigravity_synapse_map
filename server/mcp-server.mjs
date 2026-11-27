import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BODY_LIMITS, BodyReader, boundedString } from './body-reader.mjs';
import {
  findConversationDir,
  listBrainConversations,
  listConversationArtifacts,
  normalizeWorkspacePath,
  resolveBrainDirs,
  workspaceDisplayTitle,
} from './brain-locator.mjs';
import { GraphStore } from './graph-store.mjs';
import { TranscriptIndexCache } from './transcript-parser.mjs';

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(SERVER_DIR, '..');
const APP_URI = 'ui://synapse-map/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function parseCliArgs(argv) {
  const args = { dataDir: '', brainDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--data-dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token.startsWith('--data-dir=')) {
      args.dataDir = token.slice('--data-dir='.length);
    } else if (token === '--brain-dir' && argv[i + 1]) {
      args.brainDir = argv[++i];
    } else if (token.startsWith('--brain-dir=')) {
      args.brainDir = token.slice('--brain-dir='.length);
    }
  }
  if (!args.dataDir) {
    args.dataDir = process.env.PLUGIN_DATA || process.env.SYNAPSE_DATA_DIR || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'synapse-map');
  }
  if (!args.brainDir && process.env.SYNAPSE_BRAIN_DIR) {
    args.brainDir = process.env.SYNAPSE_BRAIN_DIR;
  }
  return args;
}

const TOOL_DEFINITIONS = [
  {
    name: 'open_synapse_map',
    title: 'Synapse Map',
    description: 'Open the interactive visual conversation map for the active workspace or conversation, showing turn cards, subagent trees, logical branches, tool traces, and artifacts.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation UUID to focus.' },
        workspacePath: { type: 'string', description: 'Optional workspace root path to open.' },
        focusStepIndex: { type: 'integer', description: 'Optional step_index of a specific turn to select.' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Synapse Map' },
          { type: 'global', title: 'Synapse Map' },
        ],
      },
    },
  },
  {
    name: 'synapse_search_sessions',
    title: 'Search Synapse Sessions',
    description: 'Search past Antigravity conversations, turns, subagent relationships, and artifacts across workspaces in plain text.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter across conversation titles, prompts, and answer previews.' },
        workspacePath: { type: 'string', description: 'Optional workspace path filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matching conversations to return (default 15).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'synapse_list_workspaces',
    title: 'List Workspaces',
    description: 'App-only tool: list discovered workspaces and summary counts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'synapse_get_workspace_graph',
    title: 'Get Workspace Graph',
    description: 'App-only tool: fetch lightweight conversation turns, subagent edges, branch edges, artifacts, and etag for a workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        conversationId: { type: 'string' },
        includeArchived: { type: 'boolean' },
        ifNoneMatch: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'synapse_get_turn_bodies',
    title: 'Get Turn Bodies',
    description: 'App-only tool: hydrate full markdown bodies, thinking, and tool arguments/results on demand within strict byte budgets.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        turnStepIndices: { type: 'array', items: { type: 'integer' } },
        cursor: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'synapse_mutate_ui_state',
    title: 'Mutate Synapse UI State',
    description: 'App-only tool: persist dragged card coordinates, collapsed subtrees, archives, workspace overrides, quick phrases, and preferences.',
    inputSchema: {
      type: 'object',
      properties: {
        deferred: { type: 'boolean' },
        resetPositions: { type: 'boolean' },
        cardPositions: { type: 'object' },
        collapsedCardIds: { type: 'array', items: { type: 'string' } },
        archiveConvId: { type: 'string' },
        unarchiveConvId: { type: 'string' },
        manualWorkspace: {
          type: 'object',
          properties: {
            conversationId: { type: 'string' },
            workspacePath: { type: 'string' },
          },
          required: ['conversationId'],
        },
        quickPhrases: { type: 'array', items: { type: 'string' } },
        preferences: { type: 'object' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'synapse_prepare_branch_seed',
    title: 'Prepare Branch Seed',
    description: 'App-only tool: assemble a bounded context-seed prompt from a parent conversation up to anchorStepIndex for starting a branched conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        parentConvId: { type: 'string' },
        anchorStepIndex: { type: 'integer' },
        userPrompt: { type: 'string' },
      },
      required: ['parentConvId', 'anchorStepIndex', 'userPrompt'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'synapse_record_branch',
    title: 'Record Logical Branch',
    description: 'App-only tool: persist a logical branch edge between parentConvId@anchorStepIndex and childConvId.',
    inputSchema: {
      type: 'object',
      properties: {
        parentConvId: { type: 'string' },
        anchorStepIndex: { type: 'integer' },
        childConvId: { type: 'string' },
        promptPreview: { type: 'string' },
      },
      required: ['parentConvId', 'anchorStepIndex', 'childConvId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

/**
 * Core Synapse Map runtime backing MCP tools and testable in-process.
 */
export class SynapseRuntime {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.brainDir = options.brainDir || '';
    this.store = new GraphStore(this.dataDir);
    this.transcriptCache = new TranscriptIndexCache(160);
    this.bodyReader = new BodyReader();
  }

  getBrainDirs() {
    return resolveBrainDirs({ brainDir: this.brainDir, dataDir: this.dataDir });
  }

  async loadHtmlResource() {
    const htmlPath = process.env.SYNAPSE_APP_HTML || join(PLUGIN_ROOT, 'dist', 'synapse-app.html');
    return readFile(htmlPath, 'utf8');
  }

  async buildCatalog() {
    const brainDirs = this.getBrainDirs();
    const [entries, state, hookIndex] = await Promise.all([
      listBrainConversations(brainDirs),
      this.store.getState(),
      this.store.readHookIndex(),
    ]);

    const parsedList = await Promise.all(
      entries.map(async (entry) => {
        const summary = await this.transcriptCache.get(entry);
        return { entry, summary };
      }),
    );

    const subagentLinksByPair = new Map();
    const subagentLinksByChild = new Map();
    for (const { summary } of parsedList) {
      for (const link of summary.subagentLinks) {
        const info = {
          parentConvId: summary.conversationId,
          parentStepIndex: link.parentStepIndex,
          role: link.role,
          typeName: link.typeName,
        };
        const pairKey = `${summary.conversationId}:${link.childConversationId}`;
        if (!subagentLinksByPair.has(pairKey)) subagentLinksByPair.set(pairKey, info);
        if (!subagentLinksByChild.has(link.childConversationId)) subagentLinksByChild.set(link.childConversationId, info);
      }
    }

    const summaryById = new Map(parsedList.map((item) => [item.entry.conversationId, item.summary]));
    const resolveParentSubagent = (convId, summary) => {
      if (summary?.subagentSenderId) {
        const pairMatch = subagentLinksByPair.get(`${summary.subagentSenderId}:${convId}`);
        if (pairMatch) return pairMatch;
        return {
          parentConvId: summary.subagentSenderId,
          parentStepIndex: null,
          role: '',
          typeName: 'subagent',
        };
      }
      return subagentLinksByChild.get(convId) ?? null;
    };

    const logicalBranchByChild = new Map();
    for (const branch of state.logicalBranches) {
      if (!logicalBranchByChild.has(branch.childConvId)) {
        logicalBranchByChild.set(branch.childConvId, branch);
      }
    }
    const resolveBranchParent = (convId, summary) =>
      logicalBranchByChild.get(convId) ?? summary?.inferredBranchParent ?? null;

    const resolveWorkspace = (convId, summary, visited = new Set()) => {
      if (visited.has(convId)) return '__ungrouped__';
      visited.add(convId);

      const override = state.manualWorkspaceOverrides[convId];
      if (override) return normalizeWorkspacePath(override) || override;

      const hookMeta = hookIndex.byConvId.get(convId);
      const hookWs = hookMeta?.workspacePaths?.[0] || hookMeta?.cwd;
      if (hookWs) return normalizeWorkspacePath(hookWs) || hookWs;

      if (summary?.inferredWorkspace) return summary.inferredWorkspace;

      const parentLink = resolveParentSubagent(convId, summary);
      if (parentLink) {
        const parentSummary = summaryById.get(parentLink.parentConvId);
        const parentWs = resolveWorkspace(parentLink.parentConvId, parentSummary, visited);
        if (parentWs && parentWs !== '__ungrouped__') return parentWs;
      }

      const branchLink = resolveBranchParent(convId, summary);
      if (branchLink) {
        const parentSummary = summaryById.get(branchLink.parentConvId);
        const parentWs = resolveWorkspace(branchLink.parentConvId, parentSummary, visited);
        if (parentWs && parentWs !== '__ungrouped__') return parentWs;
      }
      return '__ungrouped__';
    };

    const conversations = parsedList.map(({ entry, summary }) => {
      const workspacePath = resolveWorkspace(entry.conversationId, summary);
      const hookMeta = hookIndex.byConvId.get(entry.conversationId);
      return {
        entry,
        summary,
        workspacePath,
        hookMeta,
        parentSubagent: resolveParentSubagent(entry.conversationId, summary),
        branchParent: resolveBranchParent(entry.conversationId, summary),
      };
    });

    const branchChildSet = new Set(state.logicalBranches.map((b) => b.childConvId));
    const workspacesMap = new Map();
    for (const item of conversations) {
      const ws = item.workspacePath || '__ungrouped__';
      let bucket = workspacesMap.get(ws);
      if (!bucket) {
        bucket = {
          path: ws,
          title: workspaceDisplayTitle(ws),
          conversationCount: 0,
          subagentCount: 0,
          archivedCount: 0,
          updatedAt: item.summary.lastTimestamp,
        };
        workspacesMap.set(ws, bucket);
      }
      if (state.archivedConvIds.includes(item.entry.conversationId)) {
        bucket.archivedCount += 1;
      } else if (item.parentSubagent || item.branchParent || branchChildSet.has(item.entry.conversationId)) {
        bucket.subagentCount += 1;
      } else {
        bucket.conversationCount += 1;
      }
      if (item.summary.lastTimestamp > bucket.updatedAt) {
        bucket.updatedAt = item.summary.lastTimestamp;
      }
    }

    const workspaces = [...workspacesMap.values()].sort((a, b) => {
      if (a.path === '__ungrouped__' && b.path !== '__ungrouped__') return 1;
      if (b.path === '__ungrouped__' && a.path !== '__ungrouped__') return -1;
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });

    return { brainDirs, state, hookIndex, conversations, workspaces };
  }

  async getWorkspaceGraph(args = {}) {
    const catalog = await this.buildCatalog();
    const { state, hookIndex, conversations, workspaces } = catalog;

    const hostActiveConvId =
      hookIndex.active?.conversationId ||
      (typeof args.conversationId === 'string' && args.conversationId ? args.conversationId : null) ||
      conversations[0]?.entry.conversationId ||
      null;

    let activeConvId = typeof args.conversationId === 'string' && args.conversationId
      ? args.conversationId
      : hostActiveConvId;

    let targetWorkspace = typeof args.workspacePath === 'string' && args.workspacePath
      ? (args.workspacePath === '__ungrouped__' ? '__ungrouped__' : normalizeWorkspacePath(args.workspacePath) || args.workspacePath)
      : null;

    if (!targetWorkspace && activeConvId) {
      const match = conversations.find((c) => c.entry.conversationId === activeConvId);
      if (match) targetWorkspace = match.workspacePath;
    }
    if (!targetWorkspace) {
      targetWorkspace = workspaces[0]?.path ?? '__ungrouped__';
    }

    const includeArchived = args.includeArchived === true;
    const archivedSet = new Set(state.archivedConvIds);

    const wsConversations = conversations.filter((c) => {
      if (c.workspacePath !== targetWorkspace) return false;
      if (!includeArchived && archivedSet.has(c.entry.conversationId)) return false;
      return true;
    });

    // Build deterministic ETag before assembling full node arrays.
    const etagParts = [
      targetWorkspace,
      hostActiveConvId || '',
      String(state.revision),
      String(hookIndex.indexMtimeMs),
      String(includeArchived),
      ...wsConversations.map((c) => `${c.entry.conversationId}:${c.entry.mtimeMs}:${c.entry.size}`),
    ];
    const etag = `${etagParts.length}|${hashQuick(etagParts.join(';'))}`;
    if (args.ifNoneMatch && args.ifNoneMatch === etag) {
      return { unchanged: true, etag };
    }

    const visibleConvIds = new Set(wsConversations.map((c) => c.entry.conversationId));

    const threads = await Promise.all(
      wsConversations.map(async ({ entry, summary, parentSubagent, branchParent: catalogBranchParent }) => {
        const artifacts = await listConversationArtifacts(entry.convDir);
        const branchParent =
          catalogBranchParent ??
          state.logicalBranches.find((b) => b.childConvId === entry.conversationId) ??
          summary.inferredBranchParent ??
          null;

        let parentConvId = null;
        let anchorStepIndex = null;
        let edgeKind = 'sequence';
        let roleLabel = '';

        if (parentSubagent && visibleConvIds.has(parentSubagent.parentConvId)) {
          parentConvId = parentSubagent.parentConvId;
          anchorStepIndex = parentSubagent.parentStepIndex;
          edgeKind = 'subagent';
          roleLabel = parentSubagent.role || parentSubagent.typeName || 'Subagent';
        } else if (summary.subagentSenderId && visibleConvIds.has(summary.subagentSenderId)) {
          parentConvId = summary.subagentSenderId;
          edgeKind = 'subagent';
          roleLabel = 'Subagent';
        } else if (branchParent && visibleConvIds.has(branchParent.parentConvId)) {
          parentConvId = branchParent.parentConvId;
          anchorStepIndex = branchParent.anchorStepIndex;
          edgeKind = 'branch';
        }

        const branchFallback = typeof branchParent?.promptPreview === 'string' ? branchParent.promptPreview.trim() : '';
        let displayTitle =
          summary.title === 'Untitled Conversation' && roleLabel
            ? roleLabel
            : summary.title;
        if (displayTitle.startsWith('[Synapse Branch Context') && branchFallback) {
          displayTitle = branchFallback;
        }

        return {
          conversationId: entry.conversationId,
          title: displayTitle,
          model: summary.model,
          lastTimestamp: summary.lastTimestamp,
          running: summary.running,
          swarmMembersCount: summary.swarmMembersCount,
          parentConvId,
          anchorStepIndex,
          edgeKind,
          roleLabel,
          artifacts: artifacts.slice(0, 8),
          turns: summary.turns,
        };
      }),
    );

    if (activeConvId && !visibleConvIds.has(activeConvId)) {
      activeConvId = threads[0]?.conversationId ?? null;
    }

    return {
      unchanged: false,
      etag,
      workspacePath: targetWorkspace,
      workspaceTitle: workspaceDisplayTitle(targetWorkspace),
      activeConversationId: activeConvId,
      hostActiveConversationId: hostActiveConvId,
      workspaces,
      threads,
      uiState: {
        cardPositions: state.cardPositions,
        collapsedCardIds: state.collapsedCardIds,
        archivedConvIds: state.archivedConvIds,
        quickPhrases: state.quickPhrases,
        preferences: state.preferences,
      },
    };
  }

  async openSynapseMap(args = {}) {
    const graph = await this.getWorkspaceGraph(args);
    const focusStepIndex = Number.isSafeInteger(args.focusStepIndex) ? args.focusStepIndex : null;

    const lines = [
      `Synapse Map — Workspace: ${graph.workspaceTitle} (${graph.workspacePath})`,
      `Active conversation: ${graph.activeConversationId ?? 'none'} | Conversations in view: ${graph.threads.length}`,
      '',
    ];
    for (const thread of graph.threads.slice(0, 10)) {
      const relation = thread.parentConvId ? ` <-[${thread.edgeKind}] ${thread.parentConvId}@step_${thread.anchorStepIndex}` : '';
      lines.push(`- [${thread.conversationId.slice(0, 8)}] ${thread.title} (${thread.turns.length} turns)${relation}`);
    }
    if (graph.threads.length > 10) {
      lines.push(`... and ${graph.threads.length - 10} more conversations.`);
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        ...graph,
        focusStepIndex,
      },
    };
  }

  async searchSessions(args = {}) {
    const catalog = await this.buildCatalog();
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const wsFilter = typeof args.workspacePath === 'string' && args.workspacePath.trim()
      ? normalizeWorkspacePath(args.workspacePath)
      : '';
    const limit = Math.max(1, Math.min(50, Number.isSafeInteger(args.limit) ? args.limit : 15));

    const hits = [];
    for (const item of catalog.conversations) {
      if (wsFilter && item.workspacePath !== wsFilter) continue;
      if (catalog.state.archivedConvIds.includes(item.entry.conversationId)) continue;

      const matchingTurns = query
        ? item.summary.turns.filter(
            (t) => t.question.toLowerCase().includes(query) || t.answer.toLowerCase().includes(query),
          )
        : item.summary.turns.slice(-2);

      const titleMatch = query ? item.summary.title.toLowerCase().includes(query) : true;
      if (!titleMatch && matchingTurns.length === 0) continue;

      hits.push({
        conversationId: item.entry.conversationId,
        workspacePath: item.workspacePath,
        workspaceTitle: workspaceDisplayTitle(item.workspacePath),
        title: item.summary.title,
        turnCount: item.summary.turnCount,
        lastTimestamp: item.summary.lastTimestamp,
        subagents: item.summary.subagentLinks.map((s) => ({
          childConversationId: s.childConversationId,
          role: s.role || s.typeName,
        })),
        matchedTurns: matchingTurns.slice(0, 3).map((t) => ({
          stepIndex: t.stepIndex,
          turnIndex: t.turnIndex,
          question: t.question,
          answerPreview: t.answer,
        })),
      });
      if (hits.length >= limit) break;
    }

    const summaryLines = hits.length === 0
      ? ['No matching conversations found.']
      : hits.map((h) => `- [${h.conversationId}] (${h.workspaceTitle}) ${h.title} — ${h.turnCount} turns, updated ${h.lastTimestamp}`);

    return {
      content: [{ type: 'text', text: summaryLines.join('\n') }],
      structuredContent: { total: hits.length, hits },
    };
  }

  async getTurnBodies(args = {}) {
    const convId = String(args.conversationId ?? '');
    const convEntry = await findConversationDir(this.getBrainDirs(), convId);
    if (!convEntry) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Conversation not found: ${convId}` }],
      };
    }
    const summary = await this.transcriptCache.get(convEntry);
    const page = await this.bodyReader.readTurns({
      convEntry,
      summary,
      turnStepIndices: Array.isArray(args.turnStepIndices) ? args.turnStepIndices : null,
      cursor: Number.isSafeInteger(args.cursor) ? args.cursor : 0,
      limit: Number.isSafeInteger(args.limit) ? args.limit : BODY_LIMITS.pageMessages,
    });
    return {
      content: [{ type: 'text', text: `Loaded ${Object.keys(page.turns).length} turn bodies.` }],
      structuredContent: page,
    };
  }

  async prepareBranchSeed(args = {}) {
    const parentConvId = String(args.parentConvId ?? '');
    const anchorStepIndex = Number(args.anchorStepIndex);
    const userPrompt = String(args.userPrompt ?? '').trim();
    if (!parentConvId || !Number.isSafeInteger(anchorStepIndex) || !userPrompt) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'parentConvId, anchorStepIndex, and userPrompt are required.' }],
      };
    }

    const convEntry = await findConversationDir(this.getBrainDirs(), parentConvId);
    if (!convEntry) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Parent conversation not found: ${parentConvId}` }],
      };
    }

    const summary = await this.transcriptCache.get(convEntry);
    const seedTurns = summary.turns.filter((t) => t.stepIndex <= anchorStepIndex);
    const anchorTurn = seedTurns.at(-1) ?? null;
    const prevTurns = anchorTurn ? seedTurns.slice(-3, -1) : [];

    const contextSections = [];
    if (seedTurns.length > prevTurns.length + (anchorTurn ? 1 : 0)) {
      const omitted = seedTurns.length - prevTurns.length - (anchorTurn ? 1 : 0);
      contextSections.push(`(Earlier turns 1..${omitted} in parent conversation ${parentConvId} omitted.)`);
    }
    if (prevTurns.length > 0) {
      const brief = (txt, limit = 140) => boundedString(String(txt ?? '').replace(/\s+/g, ' ').trim(), limit).text;
      contextSections.push('**Prior turns (brief):**');
      for (const prev of prevTurns) {
        const pq = brief(prev.question, 140);
        const pa = brief(prev.answer, 140);
        contextSections.push(`- Turn ${prev.turnIndex + 1}: ${pq}${pa ? ` -> ${pa}` : ''}`);
      }
    }

    if (anchorTurn) {
      const bodyPage = await this.bodyReader.readTurns({
        convEntry,
        summary,
        turnStepIndices: [anchorTurn.stepIndex],
        cursor: 0,
        limit: 2,
      });
      const full = bodyPage.turns[String(anchorTurn.stepIndex)];
      const q = boundedString(full?.question || anchorTurn.question, 800).text;
      const a = boundedString(full?.answer || anchorTurn.answer, 1600).text;
      contextSections.push(`### Anchor Turn ${anchorTurn.turnIndex + 1} (step ${anchorTurn.stepIndex})\n**User:** ${q}\n**Assistant:** ${a || '(no text answer)'}`);
    } else {
      contextSections.push('(No prior text turns captured yet.)');
    }

    const composedPrompt = [
      `[Synapse Branch Context — Branched from conversation \`${parentConvId}\` at Turn step \`${anchorStepIndex}\`]`,
      '',
      ...contextSections,
      '',
      '---',
      '',
      `**New Branch Request:**\n${userPrompt}`,
    ].join('\n');

    return {
      content: [{ type: 'text', text: composedPrompt }],
      structuredContent: {
        parentConvId,
        anchorStepIndex,
        composedPrompt,
        turnsIncluded: (anchorTurn ? 1 : 0) + prevTurns.length,
      },
    };
  }

  async callTool(name, args = {}) {
    switch (name) {
      case 'open_synapse_map':
        return this.openSynapseMap(args);
      case 'synapse_search_sessions':
        return this.searchSessions(args);
      case 'synapse_list_workspaces': {
        const catalog = await this.buildCatalog();
        return {
          content: [{ type: 'text', text: `${catalog.workspaces.length} workspaces.` }],
          structuredContent: { workspaces: catalog.workspaces },
        };
      }
      case 'synapse_get_workspace_graph': {
        const graph = await this.getWorkspaceGraph(args);
        return {
          content: [{ type: 'text', text: graph.unchanged ? 'Unchanged' : `Graph loaded (${graph.threads.length} threads).` }],
          structuredContent: graph,
        };
      }
      case 'synapse_get_turn_bodies':
        return this.getTurnBodies(args);
      case 'synapse_mutate_ui_state': {
        const state = await this.store.applyUiMutation(args);
        return {
          content: [{ type: 'text', text: `State updated (rev ${state.revision}).` }],
          structuredContent: { revision: state.revision, uiState: state },
        };
      }
      case 'synapse_prepare_branch_seed':
        return this.prepareBranchSeed(args);
      case 'synapse_record_branch': {
        const state = await this.store.recordBranch(args);
        return {
          content: [{ type: 'text', text: 'Branch recorded.' }],
          structuredContent: { revision: state.revision, logicalBranches: state.logicalBranches },
        };
      }
      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        };
    }
  }
}

function hashQuick(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/**
 * Run MCP JSON-RPC 2.0 loop over stdio. Never logs anything non-JSON to stdout.
 */
export async function runStdioServer(argv = process.argv.slice(2)) {
  const { dataDir, brainDir } = parseCliArgs(argv);
  const runtime = new SynapseRuntime({ dataDir, brainDir });

  const writeMsg = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const sendResult = (id, result) => {
    if (id === undefined || id === null) return;
    writeMsg({ jsonrpc: '2.0', id, result });
  };

  const sendError = (id, code, message, data) => {
    if (id === undefined || id === null) return;
    writeMsg({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const handleRequest = async (req) => {
    const { id, method, params } = req;
    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return sendResult(id, {
          protocolVersion,
          capabilities: {
            resources: { listChanged: false },
            tools: { listChanged: false },
          },
          serverInfo: { name: 'synapse-map', version: '0.1.0' },
        });
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        return sendResult(id, {});
      }

      if (method === 'resources/list') {
        return sendResult(id, {
          resources: [
            {
              uri: APP_URI,
              name: 'Synapse Map App',
              description: 'Interactive non-linear conversation canvas for Antigravity.',
              mimeType: APP_MIME_TYPE,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== APP_URI) {
          return sendError(id, -32002, `Resource not found: ${uri}`);
        }
        const html = await runtime.loadHtmlResource();
        return sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
      }

      if (method === 'tools/list') {
        return sendResult(id, { tools: TOOL_DEFINITIONS });
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        const result = await runtime.callTool(toolName, toolArgs);
        return sendResult(id, result);
      }

      return sendError(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      process.stderr.write(`[synapse-map] RPC error on ${method}: ${error?.stack || error}\n`);
      return sendError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      continue;
    }
    // Dispatch concurrently (bound body reads internally by BodyReader semaphore)
    void handleRequest(parsed);
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[synapse-map] fatal: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
