import {
  App,
  McpUiOpenLinkResultSchema,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from './vendor/ext-apps.mjs';
import { BodyCache, BodyLoader, RegionIndex } from './cache.mjs';
import {
  CARD_GAP_X,
  CARD_GAP_Y,
  CARD_HEIGHT,
  CARD_WIDTH,
  CONTINUE_CARD_HEIGHT,
  CONTINUE_CARD_WIDTH,
  buildConversationCards,
  computeContinuePlaceholders,
  computeGraphView,
  computeInitialCameraTarget,
  computeMinimapLayout,
  computeReadableCardZoom,
  connectorPath,
  conversationSubtreeIds,
  extractLocateKeyword,
  groupThreadsByRoot,
  resolveAskMode,
  rootConversationId,
} from './graph.mjs';
import { escapeHtml, renderMarkdown } from './markdown.mjs';
import { morphChildren, patchElementHtml } from './morph.mjs';

const ZOOM_MIN = 0.22;
const ZOOM_MAX = 1.9;
const OVERVIEW_ZOOM = 0.38;
const REGION_MARGIN = 360;
const REGION_PREFETCH_MARGIN = 900;
const REGION_TICK_MS = 90;
const MAP_DETAIL_CARDS = 80;
const MAP_OVERVIEW_CARDS = 320;
const MAP_FACE_TEXT = 2000;
const POLL_INTERVAL_MS = 3000;
const ZOOM_SPEED_FACTORS = Object.freeze({ slow: 0.6, standard: 1, fast: 1.6 });

const appRoot = document.querySelector('#app');

const state = {
  connected: false,
  canSendMessage: false,
  canUpdateContext: false,
  workspaces: [],
  workspacePath: '',
  workspaceTitle: '',
  activeConversationId: null,
  hostActiveConversationId: null,
  focusedConvId: null,
  viewScope: 'conversation', // 'conversation' | 'workspace'
  expandedGroups: new Set(),
  threads: [],
  etag: '',
  includeArchived: false,
  searchQuery: '',
  sidebarCollapsed: false,
  sidebarUserToggled: false,
  ribbonExpanded: false,
  selectedCardId: null,
  selectedContinueId: null,
  inspectorCardId: null,
  expandedCardIds: new Set(),
  cardHeights: new Map(),
  settingsOpen: false,
  error: '',
  toast: '',
  zoom: 0.92,
  camera: { x: 48, y: 48 },
  cameraInitialized: false,
  pendingInitialFocus: false,
  pendingFocusCardId: null,
  userInteractedCamera: false,
  draggingCardId: null,
  panning: false,
  continuePlaceholders: [],
  auxComposer: null, // null | { cardId, mode: 'continue' | 'branch', text: '', sending: false, fromContinue: false }
  inspectorComposer: {
    cardId: null,
    modeOverride: null, // 'continue' | 'branch' | null
    text: '',
    sending: false,
    openedFromContinue: false,
  },
  uiState: {
    cardPositions: {},
    collapsedCardIds: [],
    archivedConvIds: [],
    quickPhrases: ['展开说明', '举例', '通俗易懂', '对比解释'],
    preferences: {
      zoomSpeed: 'standard',
      wheelBehavior: 'pan',
      sendShortcut: 'modifier-enter',
      readingSize: 'standard',
      layoutDirection: 'vertical',
      allowCardDrag: false,
    },
  },
  cards: [],
  cardsById: new Map(),
  graphView: { cards: [], childrenByParent: new Map(), childCounts: new Map(), descendantCounts: new Map() },
  regionIndex: new RegionIndex(1024, CARD_WIDTH, CARD_HEIGHT),
  graphRevision: 0,
  mountedCardIds: new Set(),
};

const mcpApp = new App({ name: 'Synapse Map', version: '0.1.0' }, {}, { autoResize: false });

const bodyCache = new BodyCache();
const bodyLoader = new BodyLoader({
  cache: bodyCache,
  request: async (params) => {
    const res = await mcpApp.callServerTool({
      name: 'synapse_get_turn_bodies',
      arguments: params,
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || 'Failed to load turn bodies');
    }
    return res?.structuredContent ?? {};
  },
  onUpdate: (entries) => {
    for (const entry of entries) {
      const id = `${entry.conversationId}:turn:${entry.stepIndex}`;
      regionDirtyCards.add(id);
    }
    if (state.inspectorCardId) {
      const inspected = state.cardsById.get(state.inspectorCardId);
      if (inspected && entries.some((e) => e.conversationId === inspected.conversationId && e.stepIndex === inspected.stepIndex)) {
        renderInspector();
      }
    }
    syncCanvasViewport({ immediate: true });
  },
});

let toastTimer = 0;
let savePositionsTimer = 0;
let pendingPositions = {};
let regionTimer = 0;
let regionWorkTimer = 0;
let regionGeneration = 0;
let regionView = null;
const regionElements = new Map();
const regionDirtyCards = new Set();
let pollTimer = 0;
let pollInFlight = false;
let selectionData = null;
let selectionBarTimer = 0;
let heightRelayoutScheduled = false;

function scheduleHeightRelayout() {
  if (heightRelayoutScheduled) return;
  heightRelayoutScheduled = true;
  window.requestAnimationFrame(() => {
    heightRelayoutScheduled = false;
    rebuildGraph({ preserveCamera: true });
  });
}

function showToast(msg) {
  state.toast = msg;
  window.clearTimeout(toastTimer);
  renderStatusPill();
  toastTimer = window.setTimeout(() => {
    state.toast = '';
    renderStatusPill();
  }, 2600);
}

function setError(err) {
  state.error = err instanceof Error ? err.message : String(err || '');
  renderErrorBanner();
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

const isCardDragAllowed = () => Boolean(state.uiState.preferences?.allowCardDrag);

function applyReadingClass() {
  document.body.classList.remove('reading-compact', 'reading-standard', 'reading-relaxed');
  const mode = state.uiState.preferences?.readingSize || 'standard';
  document.body.classList.add(`reading-${mode}`);
  document.body.classList.toggle('card-drag-enabled', isCardDragAllowed());
}

function turnRevision(card) {
  return [
    card.stepIndex,
    card.answerLength,
    card.processCount,
    card.status,
    card.process.map((p) => `${p.name}:${p.status}`).join(','),
  ].join('|');
}

function hydratedCard(card) {
  const cached = bodyCache.get(card.conversationId, card.stepIndex, turnRevision(card));
  if (!cached) return card;
  return {
    ...card,
    question: cached.question || card.question,
    answer: cached.answer || card.answer,
    thinking: cached.thinking || card.thinkingPreview || '',
    process: Array.isArray(cached.process) ? cached.process : card.process,
    processTruncated: Boolean(cached.processTruncated),
    omittedProcess: cached.omittedProcess ?? 0,
    hydrated: true,
  };
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatTokens(tokens) {
  if (!tokens) return '';
  const total = (tokens.input || 0) + (tokens.output || 0);
  if (total <= 0) return '';
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k tok` : `${total} tok`;
}

const layoutDirection = () =>
  state.uiState.preferences?.layoutDirection === 'horizontal' ? 'horizontal' : 'vertical';

const isAuxMode = () => Boolean(state.canSendMessage);

function refreshContinuePlaceholders() {
  state.continuePlaceholders = computeContinuePlaceholders(state.cards, {
    viewScope: state.viewScope,
    focusedConvId: state.focusedConvId,
    activeConversationId: state.activeConversationId,
    hostActiveConversationId: state.hostActiveConversationId,
    canSendMessage: state.canSendMessage,
    direction: layoutDirection(),
  });
  if (state.selectedContinueId && !state.continuePlaceholders.some((p) => p.id === state.selectedContinueId)) {
    state.selectedContinueId = null;
  }
}

function rebuildGraph({ focusLatest = false, preserveCamera = true } = {}) {
  ensureShellDom();
  const query = state.searchQuery.trim().toLowerCase();
  const direction = layoutDirection();

  let scopedThreads = state.threads;
  if (state.focusedConvId) {
    const allowed = conversationSubtreeIds(state.threads, state.focusedConvId);
    if (allowed) scopedThreads = state.threads.filter((t) => allowed.has(t.conversationId));
  }

  const savedPositions = isCardDragAllowed() ? state.uiState.cardPositions : {};
  let visibleCards = buildConversationCards(scopedThreads, savedPositions, {
    direction,
    cardHeights: state.cardHeights,
  });
  if (query) {
    const matchedConvs = new Set(
      visibleCards
        .filter(
          (c) =>
            c.question.toLowerCase().includes(query) ||
            c.answer.toLowerCase().includes(query) ||
            c.threadTitle.toLowerCase().includes(query),
        )
        .map((c) => c.conversationId),
    );
    visibleCards = visibleCards.filter((c) => matchedConvs.has(c.conversationId));
  }

  const graphView = computeGraphView(visibleCards, state.uiState.collapsedCardIds);
  state.cards = graphView.cards;
  state.cardsById = new Map(graphView.cards.map((c) => [c.id, c]));
  state.graphView = graphView;
  state.graphRevision += 1;

  state.regionIndex = new RegionIndex(1024, CARD_WIDTH, CARD_HEIGHT);
  for (const card of graphView.cards) state.regionIndex.set(card);

  const visibleConvSet = new Set(graphView.cards.map((c) => c.conversationId));
  bodyLoader.retainConversations(visibleConvSet);
  refreshContinuePlaceholders();

  if (!state.cameraInitialized || focusLatest) {
    focusInitialCamera();
    state.cameraInitialized = true;
  } else if (!preserveCamera) {
    fitCanvasCards();
  }

  if (state.inspectorCardId && !state.cardsById.has(state.inspectorCardId)) {
    state.inspectorCardId = null;
  }
  if (state.inspectorComposer.cardId && !state.cardsById.has(state.inspectorComposer.cardId)) {
    state.inspectorComposer.cardId = null;
  }
  if (state.auxComposer?.cardId && !state.cardsById.has(state.auxComposer.cardId)) {
    state.auxComposer = null;
  }

  renderShell();
  syncCanvasViewport({ immediate: true });
}

function focusCardInViewport(card) {
  if (!card) return;
  const vp = document.querySelector('.canvas-viewport');
  const w = vp?.clientWidth || 720;
  const h = vp?.clientHeight || 560;
  const targetH = Math.min(card.height ?? CARD_HEIGHT, 360);
  state.camera = {
    x: Math.round(w * 0.5 - (card.position.x + CARD_WIDTH * 0.5) * state.zoom),
    y: Math.round(h * 0.45 - (card.position.y + targetH * 0.5) * state.zoom),
  };
  applyCanvasTransform();
  syncCanvasViewport({ immediate: true });
}

let pendingFocusRaf = 0;

function focusCardReadable(card, { includeTrailing = false } = {}) {
  if (!card) return;
  const vp = document.querySelector('.canvas-viewport');
  const measured = Boolean(vp && vp.clientWidth >= 100 && vp.clientHeight >= 100);
  const vw = measured ? vp.clientWidth : 720;
  const vh = measured ? vp.clientHeight : 560;
  if (!measured) {
    state.pendingInitialFocus = true;
    if (!pendingFocusRaf && !state.userInteractedCamera) {
      pendingFocusRaf = window.requestAnimationFrame(() => {
        pendingFocusRaf = 0;
        const retryVp = document.querySelector('.canvas-viewport');
        if (
          state.pendingInitialFocus &&
          !state.userInteractedCamera &&
          retryVp &&
          retryVp.clientWidth >= 100 &&
          retryVp.clientHeight >= 100
        ) {
          state.pendingInitialFocus = false;
          focusInitialCamera();
          renderToolbar();
          applyCanvasTransform();
          syncCanvasViewport({ immediate: true });
        }
      });
    }
  } else {
    state.pendingInitialFocus = false;
  }

  const cardW = card.width ?? CARD_WIDTH;
  const cardH = Math.min(card.height ?? CARD_HEIGHT, 420);
  const zoom = computeReadableCardZoom(vw, vh, cardW, cardH);
  state.zoom = zoom;

  const padTop = 96;
  const padBottom = 48;
  const availW = Math.max(200, vw - 72);
  const availH = Math.max(200, vh - padTop - padBottom);
  const trailing = includeTrailing ? state.continuePlaceholders.find((p) => p.anchorCardId === card.id) : null;

  if (layoutDirection() !== 'horizontal') {
    const x = Math.round(vw * 0.5 - (card.position.x + cardW * 0.5) * zoom);
    const groupH = trailing ? (card.height ?? CARD_HEIGHT) + CARD_GAP_Y + (trailing.height ?? CONTINUE_CARD_HEIGHT) : cardH;
    const topScreen =
      trailing && groupH * zoom <= availH
        ? Math.max(padTop + 12, Math.round(padTop + (availH - groupH * zoom) * 0.45))
        : Math.max(padTop + 12, Math.round(padTop + (availH - cardH * zoom) * 0.42));
    const y = Math.round(topScreen - card.position.y * zoom);
    state.camera = { x, y };
  } else {
    const y = Math.round(padTop + (availH - cardH * zoom) * 0.45 - card.position.y * zoom);
    const groupW = trailing ? cardW + CARD_GAP_X + (trailing.width ?? CONTINUE_CARD_WIDTH) : cardW;
    const leftScreen =
      trailing && groupW * zoom <= availW
        ? Math.round((vw - groupW * zoom) * 0.5)
        : Math.round(vw * 0.5 - cardW * 0.5 * zoom);
    const x = Math.round(leftScreen - card.position.x * zoom);
    state.camera = { x, y };
  }
}

function measureFrameBounds(targetCards) {
  const valid = (targetCards ?? []).filter(Boolean);
  if (valid.length === 0) return null;
  const vp = document.querySelector('.canvas-viewport');
  const vw = vp?.clientWidth || 720;
  const vh = vp?.clientHeight || 560;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of valid) {
    minX = Math.min(minX, c.position.x);
    minY = Math.min(minY, c.position.y);
    maxX = Math.max(maxX, c.position.x + (c.width ?? CARD_WIDTH));
    maxY = Math.max(maxY, c.position.y + (c.height ?? CARD_HEIGHT));
  }
  const padX = 56;
  const padTop = 98;
  const padBottom = 64;
  const availW = Math.max(220, vw - padX * 2);
  const availH = Math.max(200, vh - padTop - padBottom);
  const spanX = Math.max(CARD_WIDTH, maxX - minX);
  const spanY = Math.max(CARD_HEIGHT, maxY - minY);
  const rawZoom = Math.min(availW / spanX, availH / spanY);
  return { vw, vh, minX, minY, spanX, spanY, padTop, availH, rawZoom };
}

function frameCardsInViewport(targetCards, { maxZoom = 1.0, minZoom = 0.58 } = {}) {
  const frame = measureFrameBounds(targetCards);
  if (!frame) return;
  state.zoom = Number(Math.min(maxZoom, Math.max(minZoom, frame.rawZoom)).toFixed(2));
  state.camera = {
    x: Math.round((frame.vw - frame.spanX * state.zoom) / 2 - frame.minX * state.zoom),
    y: Math.round(frame.padTop + (frame.availH - frame.spanY * state.zoom) / 2 - frame.minY * state.zoom),
  };
}

function focusInitialCamera() {
  const direction = layoutDirection();
  const target = computeInitialCameraTarget(state.cards, {
    viewScope: state.viewScope,
    focusedConvId: state.focusedConvId,
    activeConversationId: state.activeConversationId,
    direction,
    preferLatest: isAuxMode(),
    focusCardId: state.pendingFocusCardId,
  });
  state.pendingFocusCardId = null;
  if (target.mode === 'empty') {
    state.camera = { x: 48, y: 48 };
    return;
  }
  if (target.mode === 'frame') {
    frameCardsInViewport(target.cards, { maxZoom: 1.0, minZoom: 0.58 });
    return;
  }
  focusCardReadable(target.card, { includeTrailing: true });
}

function fitCanvasCards() {
  if (state.cards.length === 0) return;
  const vp = document.querySelector('.canvas-viewport');
  if (!vp) return;
  const vertical = layoutDirection() !== 'horizontal';
  const defaultPhW = vertical ? CARD_WIDTH : CONTINUE_CARD_WIDTH;
  const defaultPhH = vertical ? CONTINUE_CARD_HEIGHT : CARD_HEIGHT;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of state.cards) {
    minX = Math.min(minX, c.position.x);
    minY = Math.min(minY, c.position.y);
    maxX = Math.max(maxX, c.position.x + CARD_WIDTH);
    maxY = Math.max(maxY, c.position.y + (c.height ?? CARD_HEIGHT));
  }
  for (const p of state.continuePlaceholders) {
    minX = Math.min(minX, p.position.x);
    minY = Math.min(minY, p.position.y);
    maxX = Math.max(maxX, p.position.x + (p.width ?? defaultPhW));
    maxY = Math.max(maxY, p.position.y + (p.height ?? defaultPhH));
  }
  const pad = 48;
  const w = Math.max(200, vp.clientWidth - pad * 2);
  const h = Math.max(200, vp.clientHeight - pad * 2);
  const spanX = Math.max(CARD_WIDTH, maxX - minX);
  const spanY = Math.max(CARD_HEIGHT, maxY - minY);
  const nextZoom = Math.min(1.0, Math.max(ZOOM_MIN, Math.min(w / spanX, h / spanY)));
  state.zoom = Number(nextZoom.toFixed(2));
  state.camera = {
    x: Math.round((vp.clientWidth - spanX * state.zoom) / 2 - minX * state.zoom),
    y: Math.round((vp.clientHeight - spanY * state.zoom) / 2 - minY * state.zoom),
  };
  applyCanvasTransform();
  syncCanvasViewport({ immediate: true });
  renderToolbar();
}

function applyPayload(payload, { focusLatest = false, preserveCamera = true } = {}) {
  if (!payload || payload.unchanged) return;
  state.etag = payload.etag || '';
  state.workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : state.workspaces;
  state.workspacePath = payload.workspacePath ?? state.workspacePath;
  state.workspaceTitle = payload.workspaceTitle ?? state.workspaceTitle;
  state.hostActiveConversationId =
    payload.hostActiveConversationId ?? payload.activeConversationId ?? state.hostActiveConversationId;
  state.threads = Array.isArray(payload.threads) ? payload.threads : [];

  const payloadActive = payload.activeConversationId ?? null;
  const keepCurrentActive =
    !focusLatest &&
    state.activeConversationId &&
    state.threads.some((t) => t.conversationId === state.activeConversationId);
  if (!keepCurrentActive) {
    state.activeConversationId = payloadActive;
  }

  if (payload.uiState) {
    state.uiState = {
      ...state.uiState,
      ...payload.uiState,
      preferences: { ...state.uiState.preferences, ...(payload.uiState.preferences || {}) },
    };
    applyReadingClass();
  }
  if (Number.isSafeInteger(payload.focusStepIndex) && state.activeConversationId) {
    const cardId = `${state.activeConversationId}:turn:${payload.focusStepIndex}`;
    state.selectedCardId = cardId;
    state.pendingFocusCardId = cardId;
    if (!isAuxMode()) {
      state.inspectorCardId = cardId;
      state.inspectorComposer.cardId = cardId;
    }
  }
  const rootId = rootConversationId(state.threads, state.activeConversationId);
  if (rootId && rootId !== state.activeConversationId) {
    state.expandedGroups.add(rootId);
  }
  if (state.viewScope === 'conversation') {
    const keepFocused =
      !focusLatest &&
      state.focusedConvId &&
      state.threads.some((t) => t.conversationId === state.focusedConvId);
    if (!keepFocused) {
      state.focusedConvId = rootId ?? state.threads[0]?.conversationId ?? null;
    }
  } else if (state.focusedConvId && !state.threads.some((t) => t.conversationId === state.focusedConvId)) {
    state.focusedConvId = null;
  }
  rebuildGraph({ focusLatest, preserveCamera });
}

async function fetchWorkspaceGraph({ workspacePath, conversationId, preserveCamera = true, focusLatest = false } = {}) {
  try {
    const res = await mcpApp.callServerTool({
      name: 'synapse_get_workspace_graph',
      arguments: {
        ...(workspacePath ? { workspacePath } : {}),
        ...(conversationId ? { conversationId } : {}),
        includeArchived: state.includeArchived,
      },
    });
    if (res?.isError) {
      setError(res.content?.[0]?.text || '加载会话图谱失败');
      return;
    }
    setError('');
    applyPayload(res?.structuredContent, { preserveCamera, focusLatest });
  } catch (err) {
    setError(err);
  }
}

async function persistUiMutation(mutation) {
  try {
    const res = await mcpApp.callServerTool({
      name: 'synapse_mutate_ui_state',
      arguments: mutation,
    });
    if (res?.structuredContent?.uiState) {
      const next = res.structuredContent.uiState;
      state.uiState.quickPhrases = next.quickPhrases ?? state.uiState.quickPhrases;
      state.uiState.preferences = {
        ...state.uiState.preferences,
        ...(mutation?.preferences || {}),
        ...(next.preferences || {}),
      };
      state.uiState.collapsedCardIds = next.collapsedCardIds ?? state.uiState.collapsedCardIds;
      state.uiState.archivedConvIds = next.archivedConvIds ?? state.uiState.archivedConvIds;
      state.uiState.cardPositions = next.cardPositions ?? state.uiState.cardPositions;
    }
  } catch (err) {
    setError(err);
  }
}

function queueCardPositionSave(cardId, pos) {
  pendingPositions[cardId] = pos;
  state.uiState.cardPositions[cardId] = pos;
  window.clearTimeout(savePositionsTimer);
  savePositionsTimer = window.setTimeout(() => {
    const batch = pendingPositions;
    pendingPositions = {};
    void persistUiMutation({ deferred: true, cardPositions: batch });
  }, 320);
}

// --- Viewport Culling & Time-sliced Mounting ---
function canvasWorldBounds(margin = 0) {
  const vp = document.querySelector('.canvas-viewport');
  if (!vp || vp.clientWidth === 0 || vp.clientHeight === 0) return null;
  return {
    left: -state.camera.x / state.zoom - margin,
    right: (vp.clientWidth - state.camera.x) / state.zoom + margin,
    top: -state.camera.y / state.zoom - margin,
    bottom: (vp.clientHeight - state.camera.y) / state.zoom + margin,
  };
}

function cardIntersects(card, bounds) {
  const cardH = card.height ?? CARD_HEIGHT;
  return (
    card.position.x + CARD_WIDTH >= bounds.left &&
    card.position.x <= bounds.right &&
    card.position.y + cardH >= bounds.top &&
    card.position.y <= bounds.bottom
  );
}

function applyCanvasTransform() {
  const world = document.querySelector('.canvas-world');
  if (world instanceof HTMLElement) {
    world.style.transform = `translate(${Math.round(state.camera.x)}px, ${Math.round(state.camera.y)}px) scale(${state.zoom})`;
  }
  renderMinimap();
}

function syncCanvasViewport({ immediate = false } = {}) {
  if (document.hidden) return;
  if (immediate) {
    window.clearTimeout(regionTimer);
    regionTimer = 0;
    planCanvasRegion();
  } else if (regionTimer === 0) {
    regionTimer = window.setTimeout(() => {
      regionTimer = 0;
      planCanvasRegion();
    }, REGION_TICK_MS);
  }
}

function hydrateVisibleBodies() {
  const wanted = [];
  if (state.inspectorCardId) {
    const inspected = state.cardsById.get(state.inspectorCardId);
    if (inspected) {
      wanted.push({
        conversationId: inspected.conversationId,
        stepIndex: inspected.stepIndex,
        revision: turnRevision(inspected),
        priority: 0,
      });
    }
  }
  const expandedSeen = [];
  for (const expId of state.expandedCardIds) {
    if (expId === state.inspectorCardId) continue;
    const expCard = state.cardsById.get(expId);
    if (expCard) {
      expandedSeen.push(expId);
      wanted.push({
        conversationId: expCard.conversationId,
        stepIndex: expCard.stepIndex,
        revision: turnRevision(expCard),
        priority: 0,
      });
    }
  }
  if (regionView && !regionView.overview) {
    for (const card of regionView.cards) {
      if (card.answerFileTruncated || card.answerTruncated || card.hasThinking || card.processCount > 0) {
        wanted.push({
          conversationId: card.conversationId,
          stepIndex: card.stepIndex,
          revision: turnRevision(card),
          priority: 1,
        });
      }
    }
    for (const card of regionView.prefetch) {
      wanted.push({
        conversationId: card.conversationId,
        stepIndex: card.stepIndex,
        revision: turnRevision(card),
        priority: 2,
      });
    }
  }
  bodyLoader.sync(wanted, `${state.workspacePath}|${state.inspectorCardId || ''}|${expandedSeen.sort().join(',')}`);
}

function planCanvasRegion() {
  if (state.draggingCardId) return;
  const bounds = canvasWorldBounds();
  const layer = document.querySelector('.cards-layer');
  if (!bounds || !(layer instanceof HTMLElement)) return;

  const overview = state.zoom < OVERVIEW_ZOOM;
  const expandedKey = [...state.expandedCardIds].sort().join(',');
  const planKey = [
    state.graphRevision,
    overview,
    state.selectedCardId,
    state.activeConversationId,
    state.inspectorCardId,
    expandedKey,
    Math.floor(bounds.left / 128),
    Math.floor(bounds.right / 128),
    Math.floor(bounds.top / 128),
    Math.floor(bounds.bottom / 128),
  ].join('|');

  if (regionView?.planKey === planKey && regionDirtyCards.size === 0) {
    hydrateVisibleBodies();
    return;
  }

  window.clearTimeout(regionWorkTimer);
  regionWorkTimer = 0;
  const generation = ++regionGeneration;

  const expanded = {
    left: bounds.left - REGION_MARGIN,
    right: bounds.right + REGION_MARGIN,
    top: bounds.top - REGION_MARGIN,
    bottom: bounds.bottom + REGION_MARGIN,
  };
  const nearby = state.regionIndex.query(expanded);
  const cx = (bounds.left + bounds.right) / 2;
  const cy = (bounds.top + bounds.bottom) / 2;
  const dist = (card) =>
    (card.position.x + CARD_WIDTH / 2 - cx) ** 2 + (card.position.y + (card.height ?? CARD_HEIGHT) / 2 - cy) ** 2;
  nearby.sort((a, b) => Number(cardIntersects(b, bounds)) - Number(cardIntersects(a, bounds)) || dist(a) - dist(b));

  const limit = overview ? MAP_OVERVIEW_CARDS : MAP_DETAIL_CARDS;
  const wanted = nearby.slice(0, limit);
  const ids = new Set(wanted.map((c) => c.id));

  regionView = { planKey, overview, cards: wanted, ids, queue: [], prefetch: [] };

  for (const [id, el] of regionElements) {
    if (!el.isConnected || !ids.has(id)) {
      el.remove();
      regionElements.delete(id);
      state.mountedCardIds.delete(id);
      regionDirtyCards.delete(id);
    }
  }

  for (const el of layer.querySelectorAll('.turn-card[data-card-id]')) {
    const id = el.getAttribute('data-card-id');
    if (!ids.has(id)) {
      el.remove();
      state.mountedCardIds.delete(id);
      continue;
    }
    regionElements.set(id, el);
    state.mountedCardIds.add(id);
  }

  for (const card of wanted) {
    const el = regionElements.get(card.id);
    const expandedFlag = !overview && state.expandedCardIds.has(card.id);
    const stamp = `${state.graphRevision}:${overview}:${card.id === state.selectedCardId}:${expandedFlag}`;
    if (!el || el.getAttribute('data-stamp') !== stamp || regionDirtyCards.has(card.id)) {
      regionView.queue.push(card.id);
    }
  }

  if (!overview) {
    const prefetchBounds = {
      left: bounds.left - REGION_PREFETCH_MARGIN,
      right: bounds.right + REGION_PREFETCH_MARGIN,
      top: bounds.top - REGION_PREFETCH_MARGIN,
      bottom: bounds.bottom + REGION_PREFETCH_MARGIN,
    };
    regionView.prefetch = state.regionIndex
      .query(prefetchBounds)
      .filter((c) => !ids.has(c.id))
      .sort((a, b) => dist(a) - dist(b))
      .slice(0, 12);
  }

  refreshConnectors();
  renderContinueLayer();
  hydrateVisibleBodies();
  renderStatusPill();
  regionWorkTimer = window.setTimeout(() => mountRegionBatch(generation), 0);
}

function mountRegionBatch(generation) {
  if (generation !== regionGeneration || !regionView || document.hidden) return;
  regionWorkTimer = 0;
  const layer = document.querySelector('.cards-layer');
  if (!(layer instanceof HTMLElement)) return;

  const started = performance.now();
  let count = 0;
  while (regionView.queue.length > 0 && count < (regionView.overview ? 20 : 6)) {
    if (count > 0 && performance.now() - started >= 6) break;
    const id = regionView.queue.shift();
    const card = state.cardsById.get(id);
    if (!card) continue;

    const html = renderTurnCard(card, regionView.overview);
    const expandedFlag = !regionView.overview && state.expandedCardIds.has(id);
    let el = regionElements.get(id);
    if (el?.isConnected) {
      const bodyScroll = el.querySelector('.card-body')?.scrollTop ?? 0;
      el = patchElementHtml(el, html);
      const bodyEl = el.querySelector('.card-body');
      if (bodyEl) bodyEl.scrollTop = bodyScroll;
    } else {
      const tpl = document.createElement('template');
      tpl.innerHTML = html;
      el = tpl.content.firstElementChild;
      layer.appendChild(el);
    }
    el.setAttribute('data-stamp', `${state.graphRevision}:${regionView.overview}:${card.id === state.selectedCardId}:${expandedFlag}`);
    regionElements.set(id, el);
    state.mountedCardIds.add(id);
    regionDirtyCards.delete(id);

    if (expandedFlag) {
      const measured = Math.max(CARD_HEIGHT, Math.min(2400, Math.ceil(el.offsetHeight)));
      const prevH = state.cardHeights.get(id) ?? CARD_HEIGHT;
      if (Math.abs(prevH - measured) >= 4) {
        state.cardHeights.set(id, measured);
        scheduleHeightRelayout();
      }
    }

    count += 1;
  }
  if (regionView.queue.length > 0) {
    regionWorkTimer = window.setTimeout(() => mountRegionBatch(generation), 16);
  }
}

function refreshConnectors() {
  const svg = document.querySelector('.connectors');
  if (!svg || !regionView) return;

  const direction = layoutDirection();
  const links = [];
  const seen = new Set();
  const addEdge = (card) => {
    if (!card?.parentId || seen.has(card.id) || links.length >= 640) return;
    const parent = state.cardsById.get(card.parentId);
    if (!parent) return;
    seen.add(card.id);

    let cls = '';
    if (card.edgeKind === 'subagent') cls = 'subagent-connector';
    else if (card.edgeKind === 'branch') cls = 'branch-connector';
    else if (card.conversationId === state.activeConversationId && parent.conversationId === state.activeConversationId) {
      cls = 'active-connector';
    }

    links.push(
      `<path data-morph-key="${escapeHtml(card.id)}" class="${cls}" data-from="${escapeHtml(parent.id)}" data-to="${escapeHtml(card.id)}" d="${connectorPath(parent.position, card.position, { direction, fromHeight: parent.height ?? CARD_HEIGHT, toHeight: card.height ?? CARD_HEIGHT })}"></path>`,
    );
  };

  for (const card of regionView.cards) {
    addEdge(card);
    for (const childId of state.graphView.childrenByParent.get(card.id) ?? []) {
      const child = state.cardsById.get(childId);
      if (child && regionView.ids.has(child.id)) addEdge(child);
    }
  }

  for (const ph of state.continuePlaceholders) {
    if (links.length >= 640) break;
    const anchor = state.cardsById.get(ph.anchorCardId);
    if (!anchor) continue;
    links.push(
      `<path data-morph-key="continue:${escapeHtml(ph.conversationId)}" class="continue-connector mode-${ph.mode}" data-from="${escapeHtml(anchor.id)}" data-to="${escapeHtml(ph.id)}" d="${connectorPath(anchor.position, ph.position, { direction, fromWidth: CARD_WIDTH, fromHeight: anchor.height ?? CARD_HEIGHT, toWidth: ph.width, toHeight: ph.height })}"></path>`,
    );
  }

  const tpl = document.createElement('template');
  tpl.innerHTML = `<svg>${links.join('')}</svg>`;
  morphChildren(svg, tpl.content.firstElementChild);
}

// --- HTML Rendering ---
function renderTurnCard(rawCard, overview = false) {
  const card = overview ? rawCard : hydratedCard(rawCard);
  const selected = card.id === state.selectedCardId ? 'selected' : '';
  const convTypeClass =
    card.edgeKind === 'subagent'
      ? 'subagent-conv'
      : card.edgeKind === 'branch'
        ? 'branch-conv'
        : card.conversationId === state.activeConversationId
          ? 'active-conv'
          : '';

  const collapsed = new Set(state.uiState.collapsedCardIds).has(card.id);
  const childCount = state.graphView.childCounts.get(card.id) ?? 0;
  const descendantCount = state.graphView.descendantCounts.get(card.id) ?? 0;

  const badge =
    card.edgeKind === 'subagent'
      ? `<span class="pill subagent">${escapeHtml(card.roleLabel || 'Subagent')}</span>`
      : card.edgeKind === 'branch'
        ? '<span class="pill branch">分支</span>'
        : '';

  const procPill = card.processCount > 0 ? `<span class="pill">工具 ${card.processCount}</span>` : '';
  const tokStr = formatTokens(card.tokens);
  const tokPill = tokStr ? `<span class="pill">${escapeHtml(tokStr)}</span>` : '';
  const statusPill =
    card.status === 'failed' || card.hasError
      ? '<span class="pill error">失败</span>'
      : card.running
        ? '<span class="pill running">运行中</span>'
        : '';

  const foldBtn =
    childCount > 0
      ? `<button class="mini-btn" data-action="toggle-fold" data-card="${escapeHtml(card.id)}" title="${collapsed ? `展开 ${descendantCount} 个后续节点` : '折叠后续节点'}">${collapsed ? `+${descendantCount}` : '−'}</button>`
      : '';

  const expanded = !overview && state.expandedCardIds.has(card.id);
  const branchBtn = state.canSendMessage
    ? `<button class="mini-btn" data-action="open-branch" data-card="${escapeHtml(card.id)}" title="基于此轮新开子分支追问">⑂</button>`
    : '';

  const continueBtn =
    !isAuxMode() && card.canContinue && card.edgeKind !== 'subagent'
      ? `<button class="mini-btn" data-action="open-continue" data-card="${escapeHtml(card.id)}" title="在右侧编辑并复制提问">＋</button>`
      : '';

  const expandBtn = `<button class="mini-btn" data-action="toggle-expand-card" data-card="${escapeHtml(card.id)}" title="${expanded ? '收起卡片高度' : '按内容展开卡片'}">${expanded ? '⤡' : '⤢'}</button>`;

  const answerText = String(card.answer || '');
  const bodyHtml = overview
    ? `<div class="card-overview-text">${escapeHtml(answerText.slice(0, 180) || '点击查看详情')}</div>`
    : answerText.trim()
      ? renderMarkdown(answerText.slice(0, expanded ? 16000 : MAP_FACE_TEXT), !card.running)
      : `<p class="card-overview-text">${card.running ? '正在生成回复…' : '本轮仅包含工具执行过程'}</p>`;

  const childIds = state.graphView.childrenByParent.get(card.id) ?? [];
  const spawnedSubagents = childIds.filter((cid) => state.cardsById.get(cid)?.edgeKind === 'subagent').length;
  const spawnedBranches = childIds.filter((cid) => state.cardsById.get(cid)?.edgeKind === 'branch').length;
  const spawnBadge = [
    spawnedSubagents > 0 ? `<span class="pill subagent">派发 ${spawnedSubagents} 子代理</span>` : '',
    spawnedBranches > 0 ? `<span class="pill branch">派发 ${spawnedBranches} 分支</span>` : '',
  ].join('');

  return `<article class="turn-card ${selected} ${convTypeClass}${overview ? ' card-overview' : ''}${expanded ? ' expanded' : ''}" data-card-id="${escapeHtml(card.id)}" data-conv="${escapeHtml(card.conversationId)}" data-step="${card.stepIndex}" style="left:${card.position.x}px;top:${card.position.y}px${expanded ? ';height:auto' : ''}">
    <div class="card-head" data-drag-handle="${escapeHtml(card.id)}">
      <div class="card-question" title="${escapeHtml(card.question)}">${escapeHtml(card.question || card.threadTitle)}</div>
      <div class="card-actions-top">${continueBtn}${branchBtn}${expandBtn}${foldBtn}</div>
    </div>
    <div class="card-meta">
      ${badge}<span>第 ${card.turnIndex + 1} 轮</span>${spawnBadge}${procPill}${tokPill}${statusPill}
    </div>
    <div class="card-body">${bodyHtml}</div>
    <div class="card-foot">
      <div style="display:flex;align-items:center;gap:2px">
        <button class="foot-btn" data-action="inspect-card" data-card="${escapeHtml(card.id)}">详情</button>
        ${state.canSendMessage ? `<button class="foot-btn branch-foot-btn" data-action="open-branch" data-card="${escapeHtml(card.id)}" title="基于此轮内容新开子分支追问">⑂ 分支追问</button>` : ''}
      </div>
      <div>
        ${card.artifacts?.length ? `<button class="foot-btn" data-action="open-artifact" data-uri="${escapeHtml(card.artifacts[0].uri)}" title="${escapeHtml(card.artifacts[0].name)}">📄 ${escapeHtml(card.artifacts[0].name)}</button>` : ''}
        <button class="foot-btn" data-action="focus-conv" data-conv="${escapeHtml(card.conversationId)}">${state.focusedConvId === card.conversationId ? '取消聚焦' : '聚焦'}</button>
      </div>
    </div>
  </article>`;
}

function continueModeMeta(mode) {
  if (mode === 'continue') {
    return {
      badge: '直发当前对话',
      hint: isAuxMode() ? '双击直接在当前对话继续提问' : '双击在右侧继续提问',
    };
  }
  if (mode === 'branch') {
    return {
      badge: '新建分支会话',
      hint: '双击从此处分支并提问',
    };
  }
  return {
    badge: '编辑并复制',
    hint: 'Global 视图：双击打开右侧编辑复制',
  };
}

function renderContinueLayer() {
  const layer = document.querySelector('.continue-layer');
  if (!layer) return;
  const placeholders = state.continuePlaceholders;
  if (!Array.isArray(placeholders) || placeholders.length === 0) {
    layer.innerHTML = '';
    return;
  }
  const overview = state.zoom < OVERVIEW_ZOOM;
  const direction = layoutDirection();
  layer.innerHTML = placeholders
    .map((ph) => {
      const meta = continueModeMeta(ph.mode);
      const selected = ph.id === state.selectedContinueId ? 'selected' : '';
      const opened = Boolean(
        (state.auxComposer && state.auxComposer.cardId === ph.anchorCardId && state.auxComposer.fromContinue) ||
          (state.inspectorCardId === ph.anchorCardId && state.inspectorComposer.openedFromContinue),
      );
      const hintText = opened ? (isAuxMode() ? '已在下方打开提问条' : '已在右侧打开提问区') : meta.hint;
      const pillClass =
        ph.mode === 'continue' ? 'continue-live' : ph.mode === 'branch' ? 'branch' : '';
      const overviewCls = overview ? 'card-overview' : '';
      return `<article class="continue-card dir-${direction} ${selected} mode-${ph.mode} ${overviewCls}" data-continue-card="${escapeHtml(ph.id)}" data-anchor-card="${escapeHtml(ph.anchorCardId)}" data-conv="${escapeHtml(ph.conversationId)}" style="left:${ph.position.x}px;top:${ph.position.y}px;width:${ph.width}px;height:${ph.height}px" title="${escapeHtml(hintText)}">
        <div class="continue-plus" aria-hidden="true">＋</div>
        <div class="continue-title">继续提问</div>
        <span class="pill ${pillClass}">${escapeHtml(meta.badge)}</span>
        <div class="continue-hint">${escapeHtml(hintText)}</div>
      </article>`;
    })
    .join('');
}

function renderSidebar() {
  const el = document.querySelector('.sidebar');
  if (!el) return;
  el.classList.toggle('collapsed', state.sidebarCollapsed);

  const wsOptions = state.workspaces
    .map(
      (ws) =>
        `<option value="${escapeHtml(ws.path)}" ${ws.path === state.workspacePath ? 'selected' : ''}>${escapeHtml(ws.title)} (${ws.conversationCount})</option>`,
    )
    .join('');

  const groups = groupThreadsByRoot(state.threads, state.searchQuery);
  const activeRootId = rootConversationId(state.threads, state.activeConversationId);

  const listHtml = groups
    .map((group) => {
      const root = group.root;
      const rootId = root.conversationId;
      const isRootSelected = rootId === activeRootId || rootId === state.focusedConvId;
      const hasChildren = group.children.length > 0;
      const expanded = hasChildren && (state.expandedGroups.has(rootId) || group.childMatchedBySearch);

      const summaryParts = [];
      if (group.subagentCount > 0) summaryParts.push(`${group.subagentCount} 子代理`);
      if (group.branchCount > 0) summaryParts.push(`${group.branchCount} 分支`);

      const togglePill = hasChildren
        ? `<span role="button" tabindex="0" class="conv-group-toggle" data-action="toggle-group" data-conv="${escapeHtml(rootId)}" title="${expanded ? '收起关联子代理/分支' : '展开关联子代理/分支'}">${expanded ? '▾' : '▸'} ${escapeHtml(summaryParts.join(' · '))}</span>`
        : '';

      const childrenHtml = expanded
        ? `<div class="conv-children">${group.children
            .map((child) => {
              const isChildActive = child.conversationId === state.activeConversationId;
              const tag =
                child.edgeKind === 'branch'
                  ? '<span class="edge-tag branch">分支</span>'
                  : `<span class="edge-tag subagent">${escapeHtml(child.roleLabel || 'Subagent')}</span>`;
              return `<button type="button" class="conv-child-item ${isChildActive ? 'active' : ''}" data-action="select-child-thread" data-conv="${escapeHtml(child.conversationId)}" data-root="${escapeHtml(rootId)}">
                <div class="conv-item-title">${escapeHtml(child.title)}</div>
                <div class="conv-item-meta">${tag}<span>${child.turns.length} 轮</span><span>${formatTime(child.lastTimestamp)}</span></div>
              </button>`;
            })
            .join('')}</div>`
        : '';

      return `<div class="conv-group">
        <button type="button" class="conv-item ${isRootSelected ? 'active' : ''}" data-action="select-thread" data-conv="${escapeHtml(rootId)}">
          <div class="conv-item-title">${escapeHtml(root.title)}</div>
          <div class="conv-item-meta"><span>${root.turns.length} 轮</span><span>${formatTime(root.lastTimestamp)}</span>${togglePill}</div>
        </button>
        ${childrenHtml}
      </div>`;
    })
    .join('');

  el.innerHTML = `<div class="sidebar-head">
      <div class="brand-row">
        <div class="brand-title"><span>Synapse Map</span><span class="brand-badge">${state.canSendMessage ? 'Aux' : 'Global'}</span></div>
        <button type="button" class="icon-btn" data-action="toggle-sidebar" title="收起侧边栏">⟨</button>
      </div>
      <select class="ws-select" data-action="switch-workspace" aria-label="切换工作区">${wsOptions}</select>
      <input class="search-input" type="search" data-action="search-input" value="${escapeHtml(state.searchQuery)}" placeholder="搜索对话、子代理、提问或回答…">
    </div>
    <div class="sidebar-list">${listHtml || '<div style="padding:12px;color:var(--text-tertiary)">暂无匹配的对话</div>'}</div>
    <div class="sidebar-foot">
      <button type="button" class="icon-btn ${state.includeArchived ? 'active' : ''}" data-action="toggle-archived">已归档</button>
      <button type="button" class="icon-btn" data-action="open-settings">⚙ 设置</button>
    </div>`;
}

function renderToolbar() {
  const el = document.querySelector('.toolbar');
  if (!el) return;
  const rootCount = groupThreadsByRoot(state.threads).length;
  const direction = layoutDirection();
  const dirLabel = direction === 'vertical' ? '↕ 竖向' : '↔ 横向';
  const scopeBtn =
    state.viewScope === 'conversation'
      ? `<button type="button" class="icon-btn" data-action="toggle-view-scope" title="切换显示工作区全部对话">🌐 全部对话 (${rootCount})</button>`
      : `<button type="button" class="icon-btn active" data-action="toggle-view-scope" title="仅显示当前选中的对话及其子代理">◎ 仅看当前对话</button>`;

  let collapsedBtnHtml = '';
  if (state.sidebarCollapsed) {
    const currentId = state.activeConversationId || state.focusedConvId;
    const currentThread =
      state.threads.find((t) => t.conversationId === currentId) ??
      state.threads.find((t) => t.conversationId === state.focusedConvId);
    const fullTitle = currentThread?.title || '对话';
    const shortTitle = fullTitle.length > 14 ? `${fullTitle.slice(0, 14).trimEnd()}…` : fullTitle;
    collapsedBtnHtml = `<button type="button" class="icon-btn sidebar-toggle-btn" data-action="toggle-sidebar" title="${escapeHtml(`展开侧边栏（当前：${fullTitle}）`)}"><span class="btn-icon" aria-hidden="true">☰</span><span class="btn-label">${escapeHtml(shortTitle)}</span></button>`;
  }

  el.innerHTML = `<div class="toolbar-group">
      ${collapsedBtnHtml}
      ${scopeBtn}
      <button type="button" class="icon-btn" data-action="toggle-layout-direction" title="切换竖向/横向排版">${dirLabel}</button>
      <button type="button" class="icon-btn" data-action="refresh-graph" title="立即刷新">↻ 刷新</button>
    </div>
    <div class="toolbar-group">
      <button type="button" class="icon-btn" data-action="zoom-out" title="缩小">−</button>
      <span class="zoom-label">${Math.round(state.zoom * 100)}%</span>
      <button type="button" class="icon-btn" data-action="zoom-in" title="放大">+</button>
      <button type="button" class="icon-btn" data-action="fit-view" title="适应画布">适应</button>
    </div>`;
}

function effectiveInspectorMode(card) {
  const autoMode = resolveAskMode({
    conversationId: card.conversationId,
    hostActiveConversationId: state.hostActiveConversationId,
    canSendMessage: state.canSendMessage,
  });
  if (autoMode === 'continue') {
    if (state.inspectorComposer.modeOverride === 'branch') return 'branch';
    if (state.inspectorComposer.modeOverride === 'continue') return 'continue';
    if (!state.inspectorComposer.openedFromContinue) return 'branch';
  }
  return autoMode;
}

function openInspector(cardId, { focusComposer = false, composerMode = null, prefillText = null, fromContinue = false } = {}) {
  const card = state.cardsById.get(cardId);
  if (!card) return;
  const prevCard = state.inspectorComposer.cardId ? state.cardsById.get(state.inspectorComposer.cardId) : null;
  const sameConversation = prevCard?.conversationId === card.conversationId;
  const nextText =
    prefillText !== null
      ? prefillText
      : sameConversation
        ? state.inspectorComposer.text
        : '';

  state.selectedCardId = card.id;
  state.inspectorCardId = card.id;
  state.selectedContinueId = fromContinue ? `${card.conversationId}:continue` : null;
  state.inspectorComposer = {
    cardId: card.id,
    modeOverride: composerMode === 'branch' || composerMode === 'continue' ? composerMode : null,
    text: nextText,
    sending: false,
    openedFromContinue: Boolean(fromContinue),
  };

  renderInspector({ forceComposer: true });
  renderContinueLayer();
  syncCanvasViewport({ immediate: true });

  if (focusComposer) {
    const bodyEl = document.querySelector('.inspector-body');
    if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;
    const input = document.querySelector('[data-inspector-input]');
    if (input instanceof HTMLTextAreaElement) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }
  }
}

function buildInspectorHeadHtml(card, archived) {
  return `<div class="inspector-title">第 ${card.turnIndex + 1} 轮 · ${escapeHtml(card.threadTitle)}</div>
    <div style="display:flex;gap:4px">
      <button type="button" class="icon-btn" data-action="copy-conv-link" data-conv="${escapeHtml(card.conversationId)}" title="复制会话引用">复制 ID</button>
      <button type="button" class="icon-btn" data-action="archive-conv" data-conv="${escapeHtml(card.conversationId)}">${archived ? '恢复' : '归档'}</button>
      <button type="button" class="icon-btn" data-action="close-inspector">✕</button>
    </div>`;
}

function buildInspectorBodyHtml(card) {
  const thinkingHtml =
    card.thinking || card.hasThinking
      ? `<details class="inspector-section">
          <summary class="section-label" style="cursor:pointer;margin-bottom:0">Thinking 思考过程</summary>
          <div style="margin-top:8px;font-size:12px;color:var(--text-secondary)">${renderMarkdown(card.thinking || card.thinkingPreview || '加载中…')}</div>
        </details>`
      : '';

  const processHtml = card.process?.length
    ? `<div class="inspector-section">
        <div class="section-label"><span>工具调用 (${card.process.length}${card.omittedProcess ? ` +${card.omittedProcess} 省略` : ''})</span></div>
        ${card.process
          .map(
            (p) => `<details class="process-item">
              <summary><span>${escapeHtml(p.name)}</span><span class="pill ${p.status === 'failed' ? 'error' : ''}">${escapeHtml(p.status)}</span></summary>
              <div class="process-detail">
                ${p.arguments ? `<div><strong>参数</strong><pre>${escapeHtml(p.arguments)}</pre></div>` : ''}
                ${p.result ? `<div><strong>结果</strong><pre>${escapeHtml(p.result)}</pre></div>` : '<div style="color:var(--text-tertiary)">暂无输出或仍在加载…</div>'}
              </div>
            </details>`,
          )
          .join('')}
      </div>`
    : '';

  const artifactsHtml = card.allArtifacts?.length
    ? `<div class="inspector-section">
        <div class="section-label">产物 / 文档</div>
        <div>${card.allArtifacts
          .map(
            (a) =>
              `<button type="button" class="artifact-chip" data-action="open-artifact" data-uri="${escapeHtml(a.uri)}">📄 ${escapeHtml(a.name)}</button>`,
          )
          .join('')}</div>
      </div>`
    : '';

  const contextActionHtml = state.canUpdateContext
    ? `<div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="btn-secondary" data-action="attach-turn-context" data-card="${escapeHtml(card.id)}">附加整轮为引用胶囊</button>
      </div>`
    : '';

  return `<div class="inspector-section">
      <div class="section-label"><span>提问 (Step ${card.stepIndex})</span><span>${escapeHtml(formatTime(card.createdAt))}</span></div>
      <div>${renderMarkdown(card.question)}</div>
    </div>
    ${thinkingHtml}
    <div class="inspector-section">
      <div class="section-label"><span>回答</span><span>${escapeHtml([card.model, formatTokens(card.tokens)].filter(Boolean).join(' · '))}</span></div>
      <div>${card.answer ? renderMarkdown(card.answer) : '<span style="color:var(--text-tertiary)">暂无文本回答</span>'}</div>
    </div>
    ${processHtml}
    ${artifactsHtml}
    ${contextActionHtml}`;
}

function buildInspectorComposerHtml(card) {
  const autoMode = resolveAskMode({
    conversationId: card.conversationId,
    hostActiveConversationId: state.hostActiveConversationId,
    canSendMessage: state.canSendMessage,
  });
  const mode = effectiveInspectorMode(card);
  const sending = state.inspectorComposer.sending;
  const text = state.inspectorComposer.text || '';

  const modeSwitchHtml =
    autoMode === 'continue'
      ? `<div class="composer-mode-switch" role="group" aria-label="提问方式">
          <button type="button" class="composer-mode-btn ${mode === 'continue' ? 'active' : ''}" data-action="set-composer-mode" data-mode="continue">继续追问</button>
          <button type="button" class="composer-mode-btn ${mode === 'branch' ? 'active' : ''}" data-action="set-composer-mode" data-mode="branch">从此轮分支</button>
        </div>`
      : '';

  let title = '继续提问';
  let badgeHtml = '';
  let noteText = '将直接发送到当前正在进行的 Antigravity 对话。';
  let placeholder = '输入追问内容，将直接发送给当前对话…';
  let submitLabel = sending ? '发送中…' : '发送追问';

  if (mode === 'branch') {
    title = '新建分支提问';
    badgeHtml = autoMode !== 'continue' ? '<span class="pill branch">历史/独立会话</span>' : '';
    noteText = `将基于第 ${card.turnIndex + 1} 轮及之前上下文开启新分支会话。`;
    placeholder = '输入要在新分支中继续提问的内容…';
    submitLabel = sending ? '发送中…' : '新建分支并发送';
  } else if (mode === 'copy') {
    title = '编辑并复制提问';
    badgeHtml = '<span class="pill">Global 视图</span>';
    noteText = 'Global 全宽视图不支持直接发送，可编辑后复制并粘贴到聊天框。';
    placeholder = '编辑问题或点击下方快捷短语，复制后粘贴到对话输入框…';
    submitLabel = '复制提问';
  }

  const phrasesHtml = (state.uiState.quickPhrases ?? [])
    .map(
      (p) =>
        `<button type="button" class="phrase-chip" data-action="insert-inspector-phrase" data-phrase="${escapeHtml(p)}">${escapeHtml(p)}</button>`,
    )
    .join('');

  const sendShortcut = state.uiState.preferences?.sendShortcut || 'modifier-enter';
  const actionVerb = mode === 'copy' ? '复制' : '发送';
  const shortcutHint = sendShortcut === 'enter' ? `Enter ${actionVerb} · Shift+Enter 换行` : `Ctrl/Cmd+Enter ${actionVerb}`;

  const extraCopyBtn =
    mode === 'copy'
      ? '<button type="button" class="btn-secondary" data-action="copy-inspector-with-context">带上下文复制</button>'
      : '';

  return `<form class="inspector-composer mode-${mode}" data-inspector-composer-form="true">
    <div class="inspector-composer-head">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        <strong>${escapeHtml(title)}</strong>${badgeHtml}
      </div>
      ${modeSwitchHtml}
    </div>
    <div class="inspector-composer-note">${escapeHtml(noteText)}</div>
    <div class="phrase-row">${phrasesHtml}</div>
    <textarea class="inspector-textarea" data-inspector-input="true" rows="3" placeholder="${escapeHtml(placeholder)}">${escapeHtml(text)}</textarea>
    <div class="inspector-composer-foot">
      <span class="composer-shortcut-hint">${escapeHtml(shortcutHint)}</span>
      <div style="display:flex;gap:6px;align-items:center">
        ${extraCopyBtn}
        <button type="submit" class="btn-primary" ${sending ? 'disabled' : ''}>${escapeHtml(submitLabel)}</button>
      </div>
    </div>
  </form>`;
}

function renderInspector({ forceComposer = false } = {}) {
  const host = document.querySelector('.inspector-host');
  if (!host) return;
  if (!state.inspectorCardId) {
    host.innerHTML = '';
    return;
  }
  const raw = state.cardsById.get(state.inspectorCardId);
  if (!raw) {
    host.innerHTML = '';
    return;
  }
  const card = hydratedCard(raw);
  const archived = state.uiState.archivedConvIds.includes(card.conversationId);

  const existing = host.querySelector('.inspector');
  if (
    existing &&
    !forceComposer &&
    existing.getAttribute('data-inspector-card') === card.id
  ) {
    const headEl = existing.querySelector('.inspector-head');
    const bodyEl = existing.querySelector('.inspector-body');
    if (headEl && bodyEl) {
      const prevScroll = bodyEl.scrollTop;
      headEl.innerHTML = buildInspectorHeadHtml(card, archived);
      bodyEl.innerHTML = buildInspectorBodyHtml(card);
      bodyEl.scrollTop = prevScroll;
      return;
    }
  }

  host.innerHTML = `<aside class="inspector" data-inspector-card="${escapeHtml(card.id)}" data-conv="${escapeHtml(card.conversationId)}" data-step="${card.stepIndex}">
    <div class="inspector-head">${buildInspectorHeadHtml(card, archived)}</div>
    <div class="inspector-body">${buildInspectorBodyHtml(card)}</div>
    ${buildInspectorComposerHtml(card)}
  </aside>`;
}

function renderSettingsModal() {
  const host = document.querySelector('.modal-host');
  if (!host) return;
  if (!state.settingsOpen) {
    host.innerHTML = '';
    return;
  }
  const p = state.uiState.preferences;
  const phrasesHtml = (state.uiState.quickPhrases ?? [])
    .map(
      (phrase, idx) =>
        `<span class="phrase-chip">${escapeHtml(phrase)} <button type="button" style="border:0;background:transparent;padding:0 2px" data-action="remove-phrase" data-idx="${idx}">×</button></span>`,
    )
    .join('');

  host.innerHTML = `<div class="modal-backdrop" data-action="close-settings-backdrop">
    <div class="modal-card" role="dialog" aria-label="Synapse Map 设置">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>Synapse Map 设置</strong>
        <button type="button" class="icon-btn" data-action="close-settings">✕</button>
      </div>
      <div class="setting-row">
        <span>画布排版方向</span>
        <select class="ws-select" style="width:180px" data-pref="layoutDirection">
          <option value="vertical" ${p.layoutDirection !== 'horizontal' ? 'selected' : ''}>竖向（默认）</option>
          <option value="horizontal" ${p.layoutDirection === 'horizontal' ? 'selected' : ''}>横向</option>
        </select>
      </div>
      <div class="setting-row">
        <span>卡片布局锁定</span>
        <select class="ws-select" style="width:180px" data-pref="allowCardDrag">
          <option value="false" ${!p.allowCardDrag ? 'selected' : ''}>锁定自动布局（默认）</option>
          <option value="true" ${p.allowCardDrag ? 'selected' : ''}>允许手动拖拽卡片</option>
        </select>
      </div>
      <div class="setting-row">
        <span>滚轮默认行为</span>
        <select class="ws-select" style="width:180px" data-pref="wheelBehavior">
          <option value="pan" ${p.wheelBehavior === 'pan' ? 'selected' : ''}>平移画布 (Ctrl+滚轮缩放)</option>
          <option value="zoom" ${p.wheelBehavior === 'zoom' ? 'selected' : ''}>直接缩放画布</option>
        </select>
      </div>
      <div class="setting-row">
        <span>缩放灵敏度</span>
        <select class="ws-select" style="width:180px" data-pref="zoomSpeed">
          <option value="slow" ${p.zoomSpeed === 'slow' ? 'selected' : ''}>慢速</option>
          <option value="standard" ${p.zoomSpeed === 'standard' ? 'selected' : ''}>标准</option>
          <option value="fast" ${p.zoomSpeed === 'fast' ? 'selected' : ''}>快速</option>
        </select>
      </div>
      <div class="setting-row">
        <span>阅读字号密度</span>
        <select class="ws-select" style="width:180px" data-pref="readingSize">
          <option value="compact" ${p.readingSize === 'compact' ? 'selected' : ''}>紧凑</option>
          <option value="standard" ${p.readingSize === 'standard' ? 'selected' : ''}>标准</option>
          <option value="relaxed" ${p.readingSize === 'relaxed' ? 'selected' : ''}>舒适</option>
        </select>
      </div>
      <div>
        <div class="section-label">快捷追问短语</div>
        <div class="phrase-row" style="margin-bottom:8px">${phrasesHtml}</div>
        <div style="display:flex;gap:6px">
          <input class="search-input" type="text" data-new-phrase="true" placeholder="新增常用短语，例如：给出代码示例">
          <button type="button" class="btn-secondary" data-action="add-phrase">添加</button>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;padding-top:6px;border-top:1px solid var(--border-primary)">
        <button type="button" class="btn-secondary" data-action="reset-positions">重置所有拖拽坐标</button>
        <button type="button" class="btn-primary" data-action="close-settings">完成</button>
      </div>
    </div>
  </div>`;
}

function renderErrorBanner() {
  const el = document.querySelector('.error-host');
  if (!el) return;
  el.innerHTML = state.error
    ? `<div class="banner-error"><span>${escapeHtml(state.error)}</span><button type="button" class="mini-btn" data-action="clear-error">✕</button></div>`
    : '';
}

function renderStatusPill() {
  const el = document.querySelector('.status-pill');
  if (!el) return;
  if (state.toast) {
    el.textContent = state.toast;
    return;
  }
  const overview = state.zoom < OVERVIEW_ZOOM ? '概览模式' : '详情模式';
  const rootGroups = groupThreadsByRoot(state.threads);
  const totalChildren = state.threads.length - rootGroups.length;
  if (state.viewScope === 'conversation' && state.focusedConvId) {
    const activeGroup = rootGroups.find((g) => g.root.conversationId === state.focusedConvId);
    const childCount = activeGroup?.children.length ?? 0;
    const suffix = childCount > 0 ? `（含 ${childCount} 关联子代理/分支）` : '';
    el.textContent = `当前对话${suffix} · ${state.cards.length} 张卡片 · ${overview}`;
    return;
  }
  const subText = totalChildren > 0 ? `（含 ${totalChildren} 子代理/分支）` : '';
  el.textContent = `${rootGroups.length} 个对话${subText} · ${state.cards.length} 张卡片 · ${overview}`;
}

let currentMinimap = null;

function renderSubagentRibbon() {
  const host = document.querySelector('.ribbon-host');
  if (!host) return;
  const forkCards = [];
  const seenConvs = new Set();
  const convCardCount = new Map();
  for (const card of state.cards) {
    convCardCount.set(card.conversationId, (convCardCount.get(card.conversationId) ?? 0) + 1);
    if ((card.edgeKind === 'subagent' || card.edgeKind === 'branch') && !seenConvs.has(card.conversationId)) {
      seenConvs.add(card.conversationId);
      forkCards.push(card);
    }
  }
  if (forkCards.length === 0) {
    state.ribbonExpanded = false;
    host.innerHTML = '';
    return;
  }

  const threadById = new Map(state.threads.map((t) => [t.conversationId, t]));
  forkCards.sort((a, b) => {
    const pA = a.parentId ? state.cardsById.get(a.parentId) : null;
    const pB = b.parentId ? state.cardsById.get(b.parentId) : null;
    const turnDiff = (pB?.turnIndex ?? -1) - (pA?.turnIndex ?? -1);
    if (turnDiff !== 0) return turnDiff;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });

  const branchCount = forkCards.filter((c) => c.edgeKind === 'branch').length;
  const subagentCount = forkCards.length - branchCount;
  const summaryLabel =
    branchCount > 0 && subagentCount > 0
      ? `⑂ 分支/子代理 (${forkCards.length})`
      : branchCount > 0
        ? `⑂ 子分支 (${branchCount})`
        : `● 子代理 (${subagentCount})`;

  const rootId = state.focusedConvId || rootConversationId(state.threads, state.activeConversationId);
  const mainLatest = state.cards.filter((c) => c.conversationId === rootId).at(-1);
  const latestBtn = mainLatest
    ? `<button type="button" class="ribbon-chip" data-action="jump-latest-turn" data-card="${escapeHtml(mainLatest.id)}" title="定位到主对话最新轮次">⚡ 最新: 第 ${mainLatest.turnIndex + 1} 轮</button>`
    : '';

  const toggleBtn = `<button type="button" class="ribbon-chip ribbon-toggle ${state.ribbonExpanded ? 'active' : ''}" data-action="toggle-ribbon" aria-expanded="${state.ribbonExpanded ? 'true' : 'false'}" title="${state.ribbonExpanded ? '收起关联分支/子代理列表' : '展开查看关联分支与子代理'}">${escapeHtml(summaryLabel)} ${state.ribbonExpanded ? '▾' : '▸'}</button>`;

  let popoverHtml = '';
  if (state.ribbonExpanded) {
    const itemsHtml = forkCards
      .map((card) => {
        const parent = card.parentId ? state.cardsById.get(card.parentId) : null;
        const isBranch = card.edgeKind === 'branch';
        const typeBadge = isBranch
          ? '<span class="pill branch">⑂ 分支</span>'
          : `<span class="pill subagent">● ${escapeHtml(card.roleLabel || '子代理')}</span>`;
        const fromLabel = parent ? `<span>来自第 ${parent.turnIndex + 1} 轮</span>` : '';
        const turnCount = threadById.get(card.conversationId)?.turns?.length || convCardCount.get(card.conversationId) || 1;
        const titleText = String(card.threadTitle || card.question || '未命名分支').replace(/\s+/g, ' ').trim();
        const fullTooltip = `${parent ? `来自第 ${parent.turnIndex + 1} 轮 · ` : ''}${titleText}`;
        return `<button type="button" class="ribbon-item" data-action="jump-fork-card" data-card="${escapeHtml(card.id)}" title="${escapeHtml(fullTooltip)}">
          <div class="ribbon-item-meta">${typeBadge}${fromLabel}<span>${turnCount} 轮</span></div>
          <div class="ribbon-item-title">${escapeHtml(titleText)}</div>
        </button>`;
      })
      .join('');

    popoverHtml = `<div class="ribbon-popover" role="region" aria-label="关联分支与子代理列表">
      <div class="ribbon-popover-head">
        <span>关联分支与子代理 (${forkCards.length})</span>
        <button type="button" class="mini-btn" data-action="toggle-ribbon" title="收起">✕</button>
      </div>
      <div class="ribbon-popover-list">${itemsHtml}</div>
    </div>`;
  }

  host.innerHTML = `<div class="ribbon-bar">${latestBtn}${toggleBtn}</div>${popoverHtml}`;
}

function renderMinimap() {
  const host = document.querySelector('.minimap-host');
  if (!host) return;
  if (state.cards.length <= 2) {
    currentMinimap = null;
    host.innerHTML = '';
    return;
  }
  const direction = layoutDirection();
  const miniW = direction === 'horizontal' ? 224 : 132;
  const miniH = direction === 'horizontal' ? 68 : 108;
  const layout = computeMinimapLayout(state.cards, miniW, miniH, state.continuePlaceholders, { direction });
  currentMinimap = layout;
  if (!layout) {
    host.innerHTML = '';
    return;
  }

  const vp = document.querySelector('.canvas-viewport');
  const vw = vp?.clientWidth || 720;
  const vh = vp?.clientHeight || 560;
  const worldLeft = -state.camera.x / state.zoom;
  const worldTop = -state.camera.y / state.zoom;
  const worldW = vw / state.zoom;
  const worldH = vh / state.zoom;

  const vpX = layout.offsetX + (worldLeft - layout.minX) * layout.scale;
  const vpY = layout.offsetY + (worldTop - layout.minY) * layout.scale;
  const vpW = Math.max(8, worldW * layout.scale);
  const vpH = Math.max(6, worldH * layout.scale);

  const lines = layout.edges
    .map((e) => {
      const color =
        e.edgeKind === 'subagent'
          ? '#6366f1'
          : e.edgeKind === 'branch'
            ? '#0891b2'
            : e.edgeKind === 'continue'
              ? '#0f766e'
              : '#94a3b8';
      const dash = e.edgeKind === 'continue' ? ' stroke-dasharray="2 2"' : '';
      return `<line x1="${e.x1.toFixed(1)}" y1="${e.y1.toFixed(1)}" x2="${e.x2.toFixed(1)}" y2="${e.y2.toFixed(1)}" stroke="${color}" stroke-opacity="0.7" stroke-width="1"${dash}/>`;
    })
    .join('');

  const rects = layout.rects
    .map((r) => {
      const fill = r.edgeKind === 'subagent' ? '#6366f1' : r.edgeKind === 'branch' ? '#0891b2' : '#0f766e';
      const stroke = r.id === state.selectedCardId ? '#f59e0b' : 'none';
      return `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="1.2" fill="${fill}" fill-opacity="0.82" stroke="${stroke}" stroke-width="1"/>`;
    })
    .join('');

  const phRects = (layout.placeholderRects ?? [])
    .map((r) => {
      const stroke = r.id === state.selectedContinueId ? '#f59e0b' : r.mode === 'branch' ? '#0891b2' : '#0f766e';
      return `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="1.2" fill="none" stroke="${stroke}" stroke-dasharray="1.8 1.4" stroke-width="0.9"/>`;
    })
    .join('');

  host.innerHTML = `<svg class="minimap-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-label="画布缩略导航图">
    ${lines}${rects}${phRects}
    <rect x="${vpX.toFixed(1)}" y="${vpY.toFixed(1)}" width="${vpW.toFixed(1)}" height="${vpH.toFixed(1)}" rx="2" fill="rgba(15, 118, 110, 0.12)" stroke="#0f766e" stroke-width="1.2"/>
  </svg>`;
}

function ensureShellDom() {
  if (!appRoot.querySelector('.synapse-shell')) {
    appRoot.innerHTML = `<div class="synapse-shell">
      <aside class="sidebar"></aside>
      <main class="stage">
        <div class="toolbar"></div>
        <div class="ribbon-host"></div>
        <div class="error-host"></div>
        <div class="canvas-viewport">
          <div class="canvas-world">
            <svg class="connectors"></svg>
            <div class="cards-layer"></div>
            <div class="continue-layer"></div>
          </div>
        </div>
        <div class="status-pill"></div>
        <div class="minimap-host"></div>
        <div class="aux-composer-host"></div>
      </main>
      <div class="inspector-host"></div>
      <div class="modal-host"></div>
      <div class="selection-host"></div>
    </div>`;
  }
}

function renderShell() {
  ensureShellDom();
  const empty = appRoot.querySelector('.empty-state');
  if (state.cards.length === 0 && !empty) {
    const div = document.createElement('div');
    div.className = 'empty-state';
    div.textContent = '暂无可展示的对话记录';
    appRoot.querySelector('.stage')?.appendChild(div);
  } else if (state.cards.length > 0 && empty) {
    empty.remove();
  }

  renderSidebar();
  renderToolbar();
  renderSubagentRibbon();
  renderErrorBanner();
  renderStatusPill();
  applyCanvasTransform();
  renderContinueLayer();
  renderInspector();
  renderAuxComposer();
  renderSettingsModal();
}

// --- Text Selection Floating Quote ---
function clearSelectionBar() {
  window.clearTimeout(selectionBarTimer);
  selectionBarTimer = 0;
  selectionData = null;
  const host = document.querySelector('.selection-host');
  if (host) host.innerHTML = '';
}

function clearTextSelection() {
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) sel.removeAllRanges();
  clearSelectionBar();
}

function updateSelectionBar() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    clearSelectionBar();
    return;
  }
  const text = sel.toString().trim();
  if (text.length < 2) {
    clearSelectionBar();
    return;
  }

  const range = sel.getRangeAt(0);
  const anchorEl = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  const ownerEl = anchorEl?.closest('[data-conv][data-step]');
  if (!ownerEl) {
    clearSelectionBar();
    return;
  }

  const conversationId = ownerEl.getAttribute('data-conv') || '';
  const stepIndex = Number(ownerEl.getAttribute('data-step'));
  const cardId = `${conversationId}:turn:${stepIndex}`;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    clearSelectionBar();
    return;
  }

  selectionData = { text: text.slice(0, 2000), conversationId, stepIndex, cardId };
  const host = document.querySelector('.selection-host');
  if (!host) return;

  const top = Math.max(8, rect.top - 42);
  const left = Math.min(window.innerWidth - 260, Math.max(8, rect.left));
  const canDirectContinue =
    resolveAskMode({
      conversationId,
      hostActiveConversationId: state.hostActiveConversationId,
      canSendMessage: state.canSendMessage,
    }) === 'continue';
  host.innerHTML = `<div class="selection-bar" style="left:${left}px;top:${top}px">
    ${state.canUpdateContext ? '<button type="button" class="primary" data-action="sel-quote">引用到输入框</button>' : ''}
    ${canDirectContinue ? '<button type="button" data-action="sel-continue">追问</button>' : ''}
    ${state.canSendMessage ? '<button type="button" data-action="sel-branch">分支</button>' : ''}
    <button type="button" data-action="sel-copy">复制</button>
  </div>`;
}

function setCardExpanded(cardId, expand) {
  if (expand) {
    state.expandedCardIds.add(cardId);
    regionDirtyCards.add(cardId);
    syncCanvasViewport({ immediate: true });
  } else {
    state.expandedCardIds.delete(cardId);
    state.cardHeights.delete(cardId);
    rebuildGraph({ preserveCamera: true });
  }
}

// --- Aux Compact Composer & Locate Helper ---
function openAuxComposer(cardId, { mode = 'branch', prefillText = null, fromContinue = false } = {}) {
  const card = state.cardsById.get(cardId);
  if (!card) return;

  const finalMode = mode === 'continue' ? 'continue' : 'branch';

  const prevCard = state.auxComposer?.cardId ? state.cardsById.get(state.auxComposer.cardId) : null;
  const sameConversation = prevCard?.conversationId === card.conversationId;
  const nextText =
    prefillText !== null
      ? prefillText
      : sameConversation
        ? state.auxComposer.text
        : '';

  if (state.inspectorCardId) {
    state.inspectorCardId = null;
    renderInspector();
  }

  state.selectedCardId = card.id;
  state.selectedContinueId = fromContinue ? `${card.conversationId}:continue` : null;
  state.auxComposer = {
    cardId: card.id,
    mode: finalMode,
    text: nextText,
    sending: false,
    fromContinue: Boolean(fromContinue),
  };

  renderAuxComposer({ force: true });
  renderContinueLayer();
  syncCanvasViewport({ immediate: true });

  const input = document.querySelector('[data-aux-composer-input]');
  if (input instanceof HTMLTextAreaElement) {
    input.focus();
    const len = input.value.length;
    input.setSelectionRange(len, len);
  }
}

function renderAuxComposer({ force = false } = {}) {
  const stageEl = document.querySelector('.stage');
  const host = document.querySelector('.aux-composer-host');
  if (!host) return;

  const composer = state.auxComposer;
  const card = composer?.cardId ? state.cardsById.get(composer.cardId) : null;
  if (!composer || !card) {
    state.auxComposer = null;
    stageEl?.classList.remove('has-aux-composer');
    host.innerHTML = '';
    return;
  }

  const mode = composer.mode === 'continue' ? 'continue' : 'branch';
  composer.mode = mode;

  stageEl?.classList.add('has-aux-composer');

  const existing = host.querySelector('.aux-composer-dock');
  if (
    existing &&
    !force &&
    existing.getAttribute('data-aux-card') === card.id &&
    existing.getAttribute('data-aux-mode') === mode
  ) {
    return;
  }

  const rawThreadTitle = String(card.threadTitle || '当前会话').replace(/\s+/g, ' ').trim();
  const shortConvTitle = rawThreadTitle.length > 14 ? `${rawThreadTitle.slice(0, 14).trimEnd()}…` : rawThreadTitle;
  const anchorHeadline = extractLocateKeyword(card.question || rawThreadTitle, 28) || rawThreadTitle;
  const headerTitle =
    mode === 'branch'
      ? `⑂ 分支 · ${shortConvTitle} #${card.turnIndex + 1} · ${anchorHeadline}`
      : '＋ 直发当前左侧对话';

  const modeSwitchHtml = `<div class="composer-mode-switch" role="group" aria-label="提问方式">
    <button type="button" class="composer-mode-btn ${mode === 'branch' ? 'active' : ''}" data-action="set-aux-mode" data-mode="branch">分支</button>
    <button type="button" class="composer-mode-btn ${mode === 'continue' ? 'active' : ''}" data-action="set-aux-mode" data-mode="continue">直发左侧对话</button>
  </div>`;

  const phrasesHtml = (state.uiState.quickPhrases ?? [])
    .map(
      (p) =>
        `<button type="button" class="phrase-chip" data-action="insert-aux-phrase" data-phrase="${escapeHtml(p)}">${escapeHtml(p)}</button>`,
    )
    .join('');

  const placeholder =
    mode === 'branch'
      ? `输入新分支的问题（将围绕「${shortConvTitle}」第 ${card.turnIndex + 1} 轮开新分支）…`
      : '输入追问内容，将直接发送给当前左侧正在打开的对话…';

  const sendShortcut = state.uiState.preferences?.sendShortcut || 'modifier-enter';
  const shortcutHint = sendShortcut === 'enter' ? 'Enter 发送 · Shift+Enter 换行' : 'Ctrl/Cmd+Enter 发送';
  const submitLabel = composer.sending ? '发送中…' : mode === 'branch' ? '新建分支并发送' : '发送到左侧对话';

  host.innerHTML = `<form class="aux-composer-dock mode-${mode}" data-aux-composer-form="true" data-aux-card="${escapeHtml(card.id)}" data-aux-mode="${mode}">
    <div class="aux-composer-head">
      <div class="aux-composer-anchor" title="${escapeHtml(headerTitle)}">${escapeHtml(headerTitle)}</div>
      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
        ${modeSwitchHtml}
        <button type="button" class="mini-btn" data-action="close-aux-composer" title="关闭">✕</button>
      </div>
    </div>
    <div class="phrase-row">${phrasesHtml}</div>
    <textarea class="aux-composer-textarea" data-aux-composer-input="true" rows="2" placeholder="${escapeHtml(placeholder)}">${escapeHtml(composer.text || '')}</textarea>
    <div class="inspector-composer-foot">
      <span class="composer-shortcut-hint">${escapeHtml(shortcutHint)}</span>
      <button type="submit" class="btn-primary" ${composer.sending ? 'disabled' : ''}>${escapeHtml(submitLabel)}</button>
    </div>
  </form>`;
}

async function locateCardInAux(cardId) {
  const raw = state.cardsById.get(cardId);
  if (!raw) return;
  const card = hydratedCard(raw);

  state.selectedCardId = card.id;
  state.selectedContinueId = null;
  renderContinueLayer();

  const willExpand = !state.expandedCardIds.has(cardId);
  if (!willExpand) {
    setCardExpanded(cardId, false);
    showToast('已收起卡片');
    return;
  }

  setCardExpanded(cardId, true);

  const keyword = extractLocateKeyword(card.question || card.threadTitle);
  const copied = keyword ? await copyText(keyword) : false;

  let attached = false;
  if (state.canUpdateContext) {
    try {
      const ctxText = `[Synapse Reference: ${card.threadTitle} · Turn ${card.turnIndex + 1} (${card.conversationId}@step_${card.stepIndex})]\nUser: ${card.question}\nAssistant: ${String(card.answer || '').slice(0, 1500)}`;
      await mcpApp.updateModelContext({ content: [{ type: 'text', text: ctxText }] });
      attached = true;
    } catch {
      attached = false;
    }
  }

  if (copied && attached) {
    showToast(`已按内容展开 · 已复制「${keyword}」并附加引用胶囊`);
  } else if (copied) {
    showToast(`已按内容展开 · 已复制「${keyword}」(左侧 Ctrl+F 定位)`);
  } else if (attached) {
    showToast(`已按内容展开 · 已附加第 ${card.turnIndex + 1} 轮引用胶囊`);
  } else {
    showToast(`已按内容展开第 ${card.turnIndex + 1} 轮`);
  }
}

async function dispatchFollowUpMessage({ mode, card, text }) {
  if (mode === 'continue') {
    const res = await mcpApp.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    if (res?.isError) throw new Error('宿主未接受该消息');
    showToast('追问已发送到当前对话');
    return;
  }

  const seedRes = await mcpApp.callServerTool({
    name: 'synapse_prepare_branch_seed',
    arguments: {
      parentConvId: card.conversationId,
      anchorStepIndex: card.stepIndex,
      userPrompt: text,
    },
  });
  if (seedRes?.isError) {
    throw new Error(seedRes.content?.[0]?.text || '生成分支上下文失败');
  }
  const composedPrompt = seedRes?.structuredContent?.composedPrompt || text;
  const msgRes = await mcpApp.sendMessage({
    role: 'user',
    content: [{ type: 'text', text: composedPrompt }],
    _meta: { 'com.google.antigravity/message': { target: 'new' } },
  });
  if (msgRes?.isError) throw new Error('宿主未允许新建分支会话');

  const childConvId = msgRes?._meta?.['com.google.antigravity/message']?.conversationId;
  if (typeof childConvId === 'string' && childConvId) {
    await mcpApp.callServerTool({
      name: 'synapse_record_branch',
      arguments: {
        parentConvId: card.conversationId,
        anchorStepIndex: card.stepIndex,
        childConvId,
        promptPreview: text.slice(0, 120),
      },
    });
  }
  showToast('已创建分支会话并记录拓扑连线');
}

async function submitAuxComposer() {
  const composer = state.auxComposer;
  const card = composer?.cardId ? state.cardsById.get(composer.cardId) : null;
  if (!composer || !card || composer.sending) return;

  const input = document.querySelector('[data-aux-composer-input]');
  const rawText = input instanceof HTMLTextAreaElement ? input.value : composer.text;
  composer.text = rawText;
  const text = String(rawText || '').trim();
  if (!text) {
    showToast('请先输入提问内容');
    if (input instanceof HTMLTextAreaElement) input.focus();
    return;
  }

  const mode = composer.mode === 'continue' ? 'continue' : 'branch';

  composer.sending = true;
  renderAuxComposer({ force: true });

  try {
    await dispatchFollowUpMessage({ mode, card, text });
    state.auxComposer = null;
    state.selectedContinueId = null;
    renderAuxComposer({ force: true });
    renderContinueLayer();
    refreshConnectors();
    window.setTimeout(() => void fetchWorkspaceGraph({ preserveCamera: true }), 900);
    window.setTimeout(() => void fetchWorkspaceGraph({ preserveCamera: true }), 2500);
  } catch (err) {
    if (state.auxComposer) state.auxComposer.sending = false;
    renderAuxComposer({ force: true });
    setError(err);
  }
}

// --- Actions & Event Handling ---
async function submitInspectorComposer({ copyWithContext = false } = {}) {
  const card = state.inspectorCardId ? state.cardsById.get(state.inspectorCardId) : null;
  if (!card || state.inspectorComposer.sending) return;

  const input = document.querySelector('[data-inspector-input]');
  const rawText = input instanceof HTMLTextAreaElement ? input.value : state.inspectorComposer.text;
  state.inspectorComposer.text = rawText;
  const text = String(rawText || '').trim();
  if (!text) {
    showToast('请先输入提问内容');
    if (input instanceof HTMLTextAreaElement) input.focus();
    return;
  }

  const mode = effectiveInspectorMode(card);
  if (mode === 'copy') {
    let content = text;
    if (copyWithContext) {
      const hCard = hydratedCard(card);
      const snippet = String(hCard.answer || '').slice(0, 600);
      content = `[参考 ${hCard.threadTitle} · 第 ${hCard.turnIndex + 1} 轮 (${hCard.conversationId}@step_${hCard.stepIndex})]\n> 提问：${String(hCard.question || '').slice(0, 240)}\n${snippet ? `> 回答摘要：${snippet}\n` : ''}\n${text}`;
    }
    const ok = await copyText(content);
    showToast(ok ? (copyWithContext ? '已带上下文复制到剪贴板' : '已复制提问内容到剪贴板') : '复制失败，请手动全选复制');
    return;
  }

  state.inspectorComposer.sending = true;
  renderInspector({ forceComposer: true });

  try {
    await dispatchFollowUpMessage({ mode, card, text });
    state.inspectorComposer.text = '';
    state.inspectorComposer.sending = false;
    renderInspector({ forceComposer: true });
    refreshConnectors();
    window.setTimeout(() => void fetchWorkspaceGraph({ preserveCamera: true }), 900);
    window.setTimeout(() => void fetchWorkspaceGraph({ preserveCamera: true }), 2500);
  } catch (err) {
    state.inspectorComposer.sending = false;
    renderInspector({ forceComposer: true });
    setError(err);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

function zoomAt(clientX, clientY, deltaFactor) {
  const vp = document.querySelector('.canvas-viewport');
  if (!vp) return;
  const rect = vp.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const prevZoom = state.zoom;
  const nextZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number((prevZoom * deltaFactor).toFixed(3))));
  if (nextZoom === prevZoom) return;

  const worldX = (px - state.camera.x) / prevZoom;
  const worldY = (py - state.camera.y) / prevZoom;
  state.zoom = nextZoom;
  state.camera = {
    x: Math.round(px - worldX * nextZoom),
    y: Math.round(py - worldY * nextZoom),
  };
  applyCanvasTransform();
  renderToolbar();
  syncCanvasViewport();
}

async function applyLayoutDirection(nextDir) {
  const normalized = nextDir === 'horizontal' ? 'horizontal' : 'vertical';
  state.ribbonExpanded = false;
  state.userInteractedCamera = false;
  state.uiState.cardPositions = {};
  state.expandedCardIds.clear();
  state.cardHeights.clear();
  state.uiState.preferences = { ...state.uiState.preferences, layoutDirection: normalized };
  rebuildGraph({ focusLatest: true });
  await persistUiMutation({ preferences: { layoutDirection: normalized }, resetPositions: true });
  showToast(normalized === 'vertical' ? '已切换为竖向排版' : '已切换为横向排版');
}

function setupEventListeners() {
  appRoot.addEventListener('dblclick', (event) => {
    const t = event.target instanceof Element ? event.target : null;
    if (!t || t.closest('button, a, input, textarea, select, [data-action]')) return;

    const continueEl = t.closest('.continue-card[data-continue-card]');
    if (continueEl) {
      event.preventDefault();
      clearTextSelection();
      const anchorCardId = continueEl.getAttribute('data-anchor-card');
      if (anchorCardId) {
        if (isAuxMode()) {
          const ph = state.continuePlaceholders.find((p) => p.anchorCardId === anchorCardId);
          const defaultMode = ph?.mode === 'continue' ? 'continue' : 'branch';
          openAuxComposer(anchorCardId, { mode: defaultMode, fromContinue: true });
        } else {
          openInspector(anchorCardId, { focusComposer: true, fromContinue: true });
        }
      }
      return;
    }

    const cardEl = t.closest('.turn-card[data-card-id]');
    if (cardEl) {
      clearTextSelection();
      const cardId = cardEl.getAttribute('data-card-id');
      if (cardId) {
        if (isAuxMode()) {
          void locateCardInAux(cardId);
        } else {
          openInspector(cardId, { focusComposer: false, fromContinue: false });
        }
      }
    }
  });

  appRoot.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target) {
      const continueEl = event.target instanceof Element ? event.target.closest('.continue-card[data-continue-card]') : null;
      if (continueEl && !event.target.closest('button, a')) {
        state.selectedContinueId = continueEl.getAttribute('data-continue-card');
        state.selectedCardId = null;
        renderContinueLayer();
        syncCanvasViewport({ immediate: true });
        return;
      }
      const cardEl = event.target instanceof Element ? event.target.closest('.turn-card[data-card-id]') : null;
      if (cardEl && !event.target.closest('button, a')) {
        state.selectedCardId = cardEl.getAttribute('data-card-id');
        state.selectedContinueId = null;
        renderContinueLayer();
        syncCanvasViewport({ immediate: true });
      }
      return;
    }

    const action = target.getAttribute('data-action');
    const cardId = target.getAttribute('data-card');
    const convId = target.getAttribute('data-conv');

    switch (action) {
      case 'clear-error':
        setError('');
        break;
      case 'toggle-sidebar':
        state.sidebarUserToggled = true;
        state.sidebarCollapsed = !state.sidebarCollapsed;
        renderSidebar();
        renderToolbar();
        break;
      case 'toggle-archived':
        state.includeArchived = !state.includeArchived;
        await fetchWorkspaceGraph({ workspacePath: state.workspacePath, preserveCamera: true });
        break;
      case 'refresh-graph':
        await fetchWorkspaceGraph({ workspacePath: state.workspacePath, preserveCamera: true });
        showToast('已刷新');
        break;
      case 'toggle-layout-direction':
        await applyLayoutDirection(layoutDirection() === 'vertical' ? 'horizontal' : 'vertical');
        break;
      case 'toggle-view-scope':
        state.ribbonExpanded = false;
        state.userInteractedCamera = false;
        if (state.viewScope === 'conversation') {
          state.viewScope = 'workspace';
          state.focusedConvId = null;
          rebuildGraph({ preserveCamera: false });
        } else {
          state.viewScope = 'conversation';
          state.focusedConvId = rootConversationId(state.threads, state.activeConversationId) ?? state.threads[0]?.conversationId ?? null;
          rebuildGraph({ focusLatest: true });
        }
        break;
      case 'focus-conv': {
        state.ribbonExpanded = false;
        state.userInteractedCamera = false;
        const rootId = rootConversationId(state.threads, convId);
        if (state.viewScope === 'conversation' && state.focusedConvId === rootId) {
          state.viewScope = 'workspace';
          state.focusedConvId = null;
          rebuildGraph({ preserveCamera: false });
        } else {
          state.viewScope = 'conversation';
          state.focusedConvId = rootId;
          state.activeConversationId = convId;
          rebuildGraph({ focusLatest: true });
        }
        break;
      }
      case 'toggle-group':
        event.stopPropagation();
        if (state.expandedGroups.has(convId)) state.expandedGroups.delete(convId);
        else state.expandedGroups.add(convId);
        renderSidebar();
        break;
      case 'select-thread':
        state.ribbonExpanded = false;
        state.userInteractedCamera = false;
        state.activeConversationId = convId;
        if (state.viewScope === 'conversation') state.focusedConvId = convId;
        rebuildGraph({ focusLatest: true });
        break;
      case 'toggle-ribbon':
        state.ribbonExpanded = !state.ribbonExpanded;
        renderSubagentRibbon();
        break;
      case 'jump-latest-turn': {
        state.ribbonExpanded = false;
        renderSubagentRibbon();
        const card = state.cardsById.get(cardId);
        if (card) {
          state.selectedCardId = card.id;
          focusCardReadable(card, { includeTrailing: true });
          applyCanvasTransform();
          renderToolbar();
          syncCanvasViewport({ immediate: true });
        }
        break;
      }
      case 'jump-fork-card': {
        state.ribbonExpanded = false;
        renderSubagentRibbon();
        const childCard = state.cardsById.get(cardId);
        if (childCard) {
          state.selectedCardId = childCard.id;
          const anchor = childCard.parentId ? state.cardsById.get(childCard.parentId) : null;
          const pair = anchor ? [anchor, childCard] : [childCard];
          const frame = anchor ? measureFrameBounds(pair) : null;
          if (frame && frame.rawZoom >= 0.82) {
            frameCardsInViewport(pair, { maxZoom: 1.0, minZoom: 0.82 });
          } else {
            focusCardReadable(childCard, { includeTrailing: false });
          }
          applyCanvasTransform();
          renderToolbar();
          syncCanvasViewport({ immediate: true });
        }
        break;
      }
      case 'select-child-thread': {
        state.ribbonExpanded = false;
        const rootId = target.getAttribute('data-root') || rootConversationId(state.threads, convId);
        state.activeConversationId = convId;
        if (state.viewScope === 'conversation') state.focusedConvId = rootId;
        state.expandedGroups.add(rootId);
        rebuildGraph({ preserveCamera: true });
        const childCard = state.cards.find((c) => c.conversationId === convId);
        if (childCard) {
          state.selectedCardId = childCard.id;
          focusCardInViewport(childCard);
          renderSidebar();
        }
        break;
      }
      case 'zoom-in': {
        state.userInteractedCamera = true;
        const vp = document.querySelector('.canvas-viewport');
        if (vp) {
          const r = vp.getBoundingClientRect();
          zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1.18);
        }
        break;
      }
      case 'zoom-out': {
        state.userInteractedCamera = true;
        const vp = document.querySelector('.canvas-viewport');
        if (vp) {
          const r = vp.getBoundingClientRect();
          zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1 / 1.18);
        }
        break;
      }
      case 'fit-view':
        state.userInteractedCamera = true;
        fitCanvasCards();
        break;
      case 'inspect-card':
        if (state.auxComposer) {
          state.auxComposer = null;
          renderAuxComposer();
        }
        openInspector(cardId, { focusComposer: false, fromContinue: false });
        break;
      case 'close-inspector':
        state.inspectorCardId = null;
        state.selectedContinueId = null;
        renderInspector();
        renderContinueLayer();
        break;
      case 'toggle-expand-card':
        if (cardId) setCardExpanded(cardId, !state.expandedCardIds.has(cardId));
        break;
      case 'toggle-fold': {
        const nextSet = new Set(state.uiState.collapsedCardIds);
        if (nextSet.has(cardId)) nextSet.delete(cardId);
        else nextSet.add(cardId);
        state.uiState.collapsedCardIds = [...nextSet];
        rebuildGraph({ preserveCamera: true });
        await persistUiMutation({ collapsedCardIds: state.uiState.collapsedCardIds });
        break;
      }
      case 'open-continue':
        if (isAuxMode()) {
          const ph = state.continuePlaceholders.find((p) => p.anchorCardId === cardId);
          const defaultMode = ph?.mode === 'continue' ? 'continue' : 'branch';
          openAuxComposer(cardId, { mode: defaultMode, fromContinue: true });
        } else {
          openInspector(cardId, { focusComposer: true, fromContinue: true });
        }
        break;
      case 'open-branch':
        if (isAuxMode()) {
          openAuxComposer(cardId, { mode: 'branch', fromContinue: false });
        } else {
          openInspector(cardId, { focusComposer: true, composerMode: 'branch', fromContinue: false });
        }
        break;
      case 'close-aux-composer':
        state.auxComposer = null;
        state.selectedContinueId = null;
        renderAuxComposer();
        renderContinueLayer();
        break;
      case 'set-aux-mode': {
        const nextMode = target.getAttribute('data-mode');
        if (state.auxComposer) {
          state.auxComposer.mode = nextMode === 'continue' ? 'continue' : 'branch';
          renderAuxComposer({ force: true });
          document.querySelector('[data-aux-composer-input]')?.focus();
        }
        break;
      }
      case 'insert-aux-phrase': {
        const phrase = target.getAttribute('data-phrase') || '';
        const input = document.querySelector('[data-aux-composer-input]');
        if (state.auxComposer && input instanceof HTMLTextAreaElement) {
          const cur = input.value;
          const sep = cur && !cur.endsWith('\n') ? '\n' : '';
          state.auxComposer.text = `${cur}${sep}${phrase}`;
          input.value = state.auxComposer.text;
          input.focus();
          const len = input.value.length;
          input.setSelectionRange(len, len);
        }
        break;
      }
      case 'set-composer-mode': {
        const nextMode = target.getAttribute('data-mode');
        state.inspectorComposer.modeOverride = nextMode === 'branch' ? 'branch' : 'continue';
        renderInspector({ forceComposer: true });
        document.querySelector('[data-inspector-input]')?.focus();
        break;
      }
      case 'insert-inspector-phrase': {
        const phrase = target.getAttribute('data-phrase') || '';
        const input = document.querySelector('[data-inspector-input]');
        if (input instanceof HTMLTextAreaElement) {
          const cur = input.value;
          const sep = cur && !cur.endsWith('\n') ? '\n' : '';
          state.inspectorComposer.text = `${cur}${sep}${phrase}`;
          input.value = state.inspectorComposer.text;
          input.focus();
          const len = input.value.length;
          input.setSelectionRange(len, len);
        }
        break;
      }
      case 'copy-inspector-with-context':
        await submitInspectorComposer({ copyWithContext: true });
        break;
      case 'open-artifact': {
        const uri = target.getAttribute('data-uri');
        if (!uri) break;
        try {
          const res = await mcpApp.request(
            { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } },
            McpUiOpenLinkResultSchema,
          );
          if (res?.isError) {
            await copyText(uri);
            showToast('当前视图不支持打开文件页，已复制 URI');
          }
        } catch {
          await copyText(uri);
          showToast('当前宿主不支持侧栏打开文件，已复制 URI');
        }
        break;
      }
      case 'copy-conv-link': {
        const link = `conversation://${convId}`;
        await copyText(link);
        showToast(`已复制 ${link}`);
        break;
      }
      case 'archive-conv': {
        const isArchived = state.uiState.archivedConvIds.includes(convId);
        await persistUiMutation(isArchived ? { unarchiveConvId: convId } : { archiveConvId: convId });
        if (!isArchived) state.inspectorCardId = null;
        await fetchWorkspaceGraph({ workspacePath: state.workspacePath, preserveCamera: true });
        showToast(isArchived ? '已恢复会话' : '已在画布中归档');
        break;
      }
      case 'attach-turn-context': {
        const rawCard = state.cardsById.get(cardId);
        if (!rawCard || !state.canUpdateContext) break;
        const card = hydratedCard(rawCard);
        const text = `[Synapse Reference: ${card.threadTitle} · Turn ${card.turnIndex + 1} (${card.conversationId}@step_${card.stepIndex})]\nUser: ${card.question}\nAssistant: ${String(card.answer || '').slice(0, 1500)}`;
        await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
        showToast('已将该轮上下文附加到输入框胶囊');
        break;
      }
      case 'sel-quote': {
        if (!selectionData || !state.canUpdateContext) break;
        const quote = `[Synapse Quote (${selectionData.conversationId}@step_${selectionData.stepIndex})]\n> ${selectionData.text.replace(/\n/g, '\n> ')}`;
        await mcpApp.updateModelContext({ content: [{ type: 'text', text: quote }] });
        clearSelectionBar();
        window.getSelection()?.removeAllRanges();
        showToast('已将选中片段附加到输入框胶囊');
        break;
      }
      case 'sel-continue': {
        if (!selectionData) break;
        const card = state.cardsById.get(selectionData.cardId);
        const targetCard = card ? state.cards.filter((c) => c.conversationId === card.conversationId).at(-1) ?? card : null;
        const quote = selectionData.text.slice(0, 400);
        clearSelectionBar();
        if (targetCard) {
          if (isAuxMode()) {
            openAuxComposer(targetCard.id, {
              mode: 'continue',
              prefillText: `针对前文：\n> ${quote}\n\n`,
              fromContinue: true,
            });
          } else {
            openInspector(targetCard.id, {
              focusComposer: true,
              composerMode: 'continue',
              prefillText: `针对前文：\n> ${quote}\n\n`,
              fromContinue: true,
            });
          }
        }
        break;
      }
      case 'sel-branch': {
        if (!selectionData) break;
        const card = state.cardsById.get(selectionData.cardId);
        const quote = selectionData.text.slice(0, 400);
        clearSelectionBar();
        if (card) {
          if (isAuxMode()) {
            openAuxComposer(card.id, {
              mode: 'branch',
              prefillText: `围绕以下片段展开分支：\n> ${quote}\n\n`,
              fromContinue: false,
            });
          } else {
            openInspector(card.id, {
              focusComposer: true,
              composerMode: 'branch',
              prefillText: `围绕以下片段展开分支：\n> ${quote}\n\n`,
              fromContinue: false,
            });
          }
        }
        break;
      }
      case 'sel-copy':
        if (selectionData) {
          await copyText(selectionData.text);
          clearSelectionBar();
          showToast('已复制选中文本');
        }
        break;
      case 'open-settings':
        state.settingsOpen = true;
        renderSettingsModal();
        break;
      case 'close-settings':
        state.settingsOpen = false;
        renderSettingsModal();
        break;
      case 'close-settings-backdrop':
        if (event.target === target) {
          state.settingsOpen = false;
          renderSettingsModal();
        }
        break;
      case 'remove-phrase': {
        const idx = Number(target.getAttribute('data-idx'));
        const next = state.uiState.quickPhrases.filter((_, i) => i !== idx);
        if (next.length > 0) {
          await persistUiMutation({ quickPhrases: next });
          renderSettingsModal();
          if (state.inspectorCardId) renderInspector({ forceComposer: true });
          if (state.auxComposer) renderAuxComposer({ force: true });
        }
        break;
      }
      case 'add-phrase': {
        const input = document.querySelector('[data-new-phrase]');
        if (input instanceof HTMLInputElement && input.value.trim()) {
          const next = [...state.uiState.quickPhrases, input.value.trim()];
          await persistUiMutation({ quickPhrases: next });
          renderSettingsModal();
          if (state.inspectorCardId) renderInspector({ forceComposer: true });
          if (state.auxComposer) renderAuxComposer({ force: true });
        }
        break;
      }
      case 'reset-positions':
        await persistUiMutation({ resetPositions: true });
        state.uiState.cardPositions = {};
        rebuildGraph({ preserveCamera: false });
        state.settingsOpen = false;
        renderSettingsModal();
        showToast('已恢复自动布局');
        break;
      default:
        break;
    }
  });

  appRoot.addEventListener('change', async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.matches('[data-action="switch-workspace"]') && target instanceof HTMLSelectElement) {
      state.ribbonExpanded = false;
      state.userInteractedCamera = false;
      state.activeConversationId = null;
      state.focusedConvId = null;
      state.inspectorCardId = null;
      state.selectedContinueId = null;
      state.auxComposer = null;
      state.expandedCardIds.clear();
      state.cardHeights.clear();
      await fetchWorkspaceGraph({ workspacePath: target.value, preserveCamera: false, focusLatest: true });
    } else if (target.matches('[data-pref]') && target instanceof HTMLSelectElement) {
      const key = target.getAttribute('data-pref');
      if (key === 'layoutDirection') {
        await applyLayoutDirection(target.value);
      } else if (key === 'allowCardDrag') {
        const enabled = target.value === 'true';
        state.uiState.preferences = { ...state.uiState.preferences, allowCardDrag: enabled };
        applyReadingClass();
        rebuildGraph({ preserveCamera: true });
        await persistUiMutation({ preferences: { allowCardDrag: enabled } });
        showToast(enabled ? '已放开手动拖拽卡片' : '已锁定自动布局');
      } else {
        await persistUiMutation({ preferences: { [key]: target.value } });
        applyReadingClass();
      }
    }
  });

  appRoot.addEventListener('input', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.matches('[data-action="search-input"]')) {
      state.searchQuery = target.value;
      rebuildGraph({ preserveCamera: true });
    } else if (target instanceof HTMLTextAreaElement && target.matches('[data-inspector-input]')) {
      state.inspectorComposer.text = target.value;
    } else if (target instanceof HTMLTextAreaElement && target.matches('[data-aux-composer-input]') && state.auxComposer) {
      state.auxComposer.text = target.value;
    }
  });

  appRoot.addEventListener('submit', (event) => {
    if (event.target instanceof HTMLFormElement && event.target.matches('[data-inspector-composer-form]')) {
      event.preventDefault();
      void submitInspectorComposer();
    } else if (event.target instanceof HTMLFormElement && event.target.matches('[data-aux-composer-form]')) {
      event.preventDefault();
      void submitAuxComposer();
    }
  });

  appRoot.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      if (selectionData) {
        clearTextSelection();
        return;
      }
      if (state.settingsOpen) {
        state.settingsOpen = false;
        renderSettingsModal();
        return;
      }
      if (state.ribbonExpanded) {
        state.ribbonExpanded = false;
        renderSubagentRibbon();
        return;
      }
      if (document.activeElement instanceof HTMLElement && document.activeElement.matches('[data-aux-composer-input], [data-inspector-input]')) {
        document.activeElement.blur();
        return;
      }
      if (state.auxComposer) {
        state.auxComposer = null;
        state.selectedContinueId = null;
        renderAuxComposer();
        renderContinueLayer();
        return;
      }
      if (state.inspectorCardId) {
        state.inspectorCardId = null;
        state.selectedContinueId = null;
        renderInspector();
        renderContinueLayer();
        return;
      }
    }
    if (
      event.key === 'Enter' &&
      event.target instanceof HTMLTextAreaElement &&
      !event.isComposing
    ) {
      const sendShortcut = state.uiState.preferences?.sendShortcut || 'modifier-enter';
      const triggered =
        (sendShortcut === 'enter' && !event.shiftKey) ||
        (sendShortcut === 'modifier-enter' && (event.ctrlKey || event.metaKey));
      if (!triggered) return;
      if (event.target.matches('[data-inspector-input]')) {
        event.preventDefault();
        void submitInspectorComposer();
      } else if (event.target.matches('[data-aux-composer-input]')) {
        event.preventDefault();
        void submitAuxComposer();
      }
    }
  });

  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) {
      clearSelectionBar();
    }
  });

  // Pointer panning, card dragging & minimap scrubbing
  let dragInfo = null;
  let panInfo = null;
  let minimapScrubbing = false;

  const panFromMinimapEvent = (clientX, clientY) => {
    const svgEl = document.querySelector('.minimap-svg');
    if (!svgEl || !currentMinimap) return;
    const rect = svgEl.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const worldX = currentMinimap.minX + (mx - currentMinimap.offsetX) / currentMinimap.scale;
    const worldY = currentMinimap.minY + (my - currentMinimap.offsetY) / currentMinimap.scale;
    const vp = document.querySelector('.canvas-viewport');
    const vw = vp?.clientWidth || 720;
    const vh = vp?.clientHeight || 560;
    state.camera = {
      x: Math.round(vw * 0.5 - worldX * state.zoom),
      y: Math.round(vh * 0.5 - worldY * state.zoom),
    };
    applyCanvasTransform();
  };

  appRoot.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const t = event.target instanceof Element ? event.target : null;
    if (!t) return;

    if (state.ribbonExpanded && !t.closest('.ribbon-host')) {
      state.ribbonExpanded = false;
      renderSubagentRibbon();
    }

    if (t.closest('.selection-bar')) return;

    if (t.closest('.minimap-svg')) {
      event.preventDefault();
      clearTextSelection();
      state.userInteractedCamera = true;
      minimapScrubbing = true;
      panFromMinimapEvent(event.clientX, event.clientY);
      return;
    }

    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && !t.closest('textarea, input')) {
      const selectable = t.closest('.card-body, .card-question, .inspector-body');
      const clickedNonTextControl = t.closest('button, a, [data-drag-handle], .sidebar, .toolbar, .modal-card');
      if (!selectable || clickedNonTextControl) {
        clearTextSelection();
      } else {
        const clickedOwner = t.closest('[data-conv][data-step]');
        const clickedKey = clickedOwner
          ? `${clickedOwner.getAttribute('data-conv')}:${clickedOwner.getAttribute('data-step')}`
          : '';
        const selKey = selectionData ? `${selectionData.conversationId}:${selectionData.stepIndex}` : '';
        if (!clickedKey || (selKey && clickedKey !== selKey)) {
          clearTextSelection();
        } else {
          clearSelectionBar();
        }
      }
    }

    const handle = isCardDragAllowed() ? t.closest('[data-drag-handle]') : null;
    if (handle && !t.closest('button')) {
      const cardId = handle.getAttribute('data-drag-handle');
      const card = state.cardsById.get(cardId);
      if (card) {
        event.preventDefault();
        state.draggingCardId = cardId;
        state.selectedCardId = cardId;
        state.selectedContinueId = null;
        dragInfo = {
          cardId,
          startX: event.clientX,
          startY: event.clientY,
          origX: card.position.x,
          origY: card.position.y,
          moved: false,
        };
        return;
      }
    }

    const vp = t.closest('.canvas-viewport');
    if (vp && !t.closest('.turn-card, .continue-card, .aux-composer-dock, .toolbar, .ribbon-host, .status-pill')) {
      state.userInteractedCamera = true;
      state.panning = true;
      vp.classList.add('panning');
      panInfo = { startX: event.clientX, startY: event.clientY, camX: state.camera.x, camY: state.camera.y };
    }
  });

  window.addEventListener('pointermove', (event) => {
    if (minimapScrubbing) {
      panFromMinimapEvent(event.clientX, event.clientY);
      return;
    }
    if (dragInfo) {
      const dx = (event.clientX - dragInfo.startX) / state.zoom;
      const dy = (event.clientY - dragInfo.startY) / state.zoom;
      if (!dragInfo.moved && Math.hypot(event.clientX - dragInfo.startX, event.clientY - dragInfo.startY) < 4) return;
      if (!dragInfo.moved) clearTextSelection();
      dragInfo.moved = true;
      const card = state.cardsById.get(dragInfo.cardId);
      if (card) {
        card.position = {
          x: Math.round(dragInfo.origX + dx),
          y: Math.round(dragInfo.origY + dy),
        };
        card.positionLocked = true;
        state.regionIndex.set(card);
        const cardEl = regionElements.get(card.id);
        if (cardEl) {
          cardEl.style.left = `${card.position.x}px`;
          cardEl.style.top = `${card.position.y}px`;
        }
        if (state.continuePlaceholders.some((p) => p.anchorCardId === card.id)) {
          refreshContinuePlaceholders();
          renderContinueLayer();
        }
        refreshConnectors();
      }
      return;
    }

    if (panInfo) {
      if (Math.hypot(event.clientX - panInfo.startX, event.clientY - panInfo.startY) >= 2) {
        clearTextSelection();
      }
      state.camera = {
        x: Math.round(panInfo.camX + (event.clientX - panInfo.startX)),
        y: Math.round(panInfo.camY + (event.clientY - panInfo.startY)),
      };
      applyCanvasTransform();
    }
  });

  window.addEventListener('pointerup', () => {
    if (minimapScrubbing) {
      minimapScrubbing = false;
      syncCanvasViewport({ immediate: true });
    }
    if (dragInfo) {
      const card = state.cardsById.get(dragInfo.cardId);
      if (dragInfo.moved && card) {
        queueCardPositionSave(card.id, card.position);
      }
      dragInfo = null;
      state.draggingCardId = null;
      syncCanvasViewport({ immediate: true });
    }
    if (panInfo) {
      panInfo = null;
      state.panning = false;
      document.querySelector('.canvas-viewport')?.classList.remove('panning');
      syncCanvasViewport();
    }
    window.clearTimeout(selectionBarTimer);
    selectionBarTimer = window.setTimeout(updateSelectionBar, 10);
  });

  appRoot.addEventListener(
    'wheel',
    (event) => {
      const t = event.target instanceof Element ? event.target : null;
      if (!t?.closest('.canvas-viewport')) return;

      // Allow native scrolling inside card body unless Ctrl/Meta zoom is pressed.
      const insideScrollable = t.closest('.card-body');
      const wantsZoom = event.ctrlKey || event.metaKey || state.uiState.preferences?.wheelBehavior === 'zoom';
      if (insideScrollable && !wantsZoom) {
        const canScrollY = insideScrollable.scrollHeight > insideScrollable.clientHeight + 2;
        if (canScrollY) return;
      }

      event.preventDefault();
      clearTextSelection();
      state.userInteractedCamera = true;
      if (wantsZoom) {
        const speed = ZOOM_SPEED_FACTORS[state.uiState.preferences?.zoomSpeed || 'standard'] ?? 1;
        const factor = Math.exp(-event.deltaY * 0.0016 * speed);
        zoomAt(event.clientX, event.clientY, factor);
      } else {
        state.camera = {
          x: Math.round(state.camera.x - event.deltaX),
          y: Math.round(state.camera.y - event.deltaY),
        };
        applyCanvasTransform();
        syncCanvasViewport();
      }
    },
    { passive: false },
  );

  window.addEventListener('resize', () => {
    const vp = document.querySelector('.canvas-viewport');
    if (
      state.pendingInitialFocus &&
      !state.userInteractedCamera &&
      vp &&
      vp.clientWidth >= 100 &&
      vp.clientHeight >= 100
    ) {
      state.pendingInitialFocus = false;
      focusInitialCamera();
      renderToolbar();
      applyCanvasTransform();
      syncCanvasViewport({ immediate: true });
      return;
    }
    syncCanvasViewport();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      bodyLoader.pause();
    } else {
      syncCanvasViewport({ immediate: true });
    }
  });
}

function startPolling() {
  window.clearInterval(pollTimer);
  pollTimer = window.setInterval(async () => {
    if (
      document.hidden ||
      pollInFlight ||
      state.draggingCardId ||
      state.panning ||
      state.inspectorComposer.sending ||
      state.auxComposer?.sending ||
      document.activeElement?.matches('[data-inspector-input], [data-aux-composer-input]')
    ) {
      return;
    }
    pollInFlight = true;
    try {
      const res = await mcpApp.callServerTool({
        name: 'synapse_get_workspace_graph',
        arguments: {
          workspacePath: state.workspacePath || undefined,
          includeArchived: state.includeArchived,
          ifNoneMatch: state.etag || undefined,
        },
      });
      if (!res?.isError && res?.structuredContent && !res.structuredContent.unchanged) {
        applyPayload(res.structuredContent, { preserveCamera: true, focusLatest: false });
      }
    } catch {
      // Quietly tolerate transient polling errors.
    } finally {
      pollInFlight = false;
    }
  }, POLL_INTERVAL_MS);
}

async function bootstrap() {
  setupEventListeners();
  applyReadingClass();

  // Register handlers BEFORE connect() so no host notifications are missed.
  mcpApp.ontoolinput = () => {
    renderShell();
  };
  mcpApp.ontoolresult = (result) => {
    if (result?.structuredContent?.threads) {
      applyPayload(result.structuredContent, { focusLatest: true, preserveCamera: true });
    } else {
      void fetchWorkspaceGraph({ focusLatest: true });
    }
  };
  mcpApp.ontoolcancelled = () => {
    showToast('工具调用已取消');
  };
  mcpApp.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  renderShell();
  await mcpApp.connect();
  state.connected = true;

  const caps = mcpApp.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  if (isAuxMode() && !state.sidebarUserToggled) {
    state.sidebarCollapsed = true;
    renderSidebar();
  }
  applyHostContext(mcpApp.getHostContext());

  // Fallback load in case entrypoint launched without an inline toolresult payload yet.
  if (state.threads.length === 0) {
    await fetchWorkspaceGraph({ focusLatest: true });
  } else {
    if (isAuxMode()) {
      state.inspectorCardId = null;
      state.inspectorComposer.cardId = null;
    }
    refreshContinuePlaceholders();
    renderSidebar();
    focusInitialCamera();
    renderShell();
    syncCanvasViewport({ immediate: true });
  }
  window.requestAnimationFrame(() => {
    document.querySelector('.synapse-shell')?.classList.add('transitions-ready');
  });
  startPolling();
}

void bootstrap();
