import { RegionIndex } from './cache.mjs';

export const CARD_WIDTH = 316;
export const CONTINUE_CARD_WIDTH = 240;
export const CONTINUE_CARD_HEIGHT = 148;
export const CARD_HEIGHT = 276;
export const CARD_GAP_X = 64;
export const CARD_GAP_Y = 44;
export const ORIGIN_X = 86;
export const ORIGIN_Y = 82;

export function cardIdOf(conversationId, stepIndex) {
  return `${conversationId}:turn:${stepIndex}`;
}

export function overlapsCard(a, b, aW = CARD_WIDTH, aH = CARD_HEIGHT, bW = CARD_WIDTH, bH = CARD_HEIGHT) {
  return (
    a.x < b.x + bW + 18 &&
    a.x + aW + 18 > b.x &&
    a.y < b.y + bH + 18 &&
    a.y + aH + 18 > b.y
  );
}

/**
 * Build flat list of Turn cards across all threads in the current workspace graph,
 * compute deterministic parent pointers (sequence / subagent / branch), and run DFS lane layout.
 */
export function buildConversationCards(threads, savedPositions = {}, { direction = 'vertical', cardHeights = null } = {}) {
  const vertical = direction !== 'horizontal';
  const heightOf = (id) => {
    const raw = cardHeights instanceof Map ? cardHeights.get(id) : cardHeights?.[id];
    if (Number.isFinite(raw) && raw > CARD_HEIGHT) {
      return Math.min(2400, Math.round(raw));
    }
    return CARD_HEIGHT;
  };
  const cards = [];
  const cardsByConv = new Map();
  const threadById = new Map(threads.map((t) => [t.conversationId, t]));

  for (const thread of threads) {
    const turnCards = [];
    const turns = Array.isArray(thread.turns) ? thread.turns : [];

    for (let idx = 0; idx < turns.length; idx++) {
      const turn = turns[idx];
      const id = cardIdOf(thread.conversationId, turn.stepIndex);
      const saved = savedPositions[id];
      const positionLocked = Boolean(saved && Number.isFinite(saved.x) && Number.isFinite(saved.y));
      const initialNatural = vertical
        ? { x: ORIGIN_X, y: ORIGIN_Y + idx * (CARD_HEIGHT + CARD_GAP_Y) }
        : { x: ORIGIN_X + idx * (CARD_WIDTH + CARD_GAP_X), y: ORIGIN_Y };

      turnCards.push({
        id,
        conversationId: thread.conversationId,
        threadTitle: thread.title,
        stepIndex: turn.stepIndex,
        turnIndex: turn.turnIndex,
        createdAt: turn.createdAt,
        question: turn.question,
        questionLength: turn.questionLength ?? turn.question?.length ?? 0,
        questionTruncated: Boolean(turn.questionTruncated),
        answer: turn.answer,
        answerLength: turn.answerLength ?? turn.answer?.length ?? 0,
        answerTruncated: Boolean(turn.answerTruncated),
        answerFileTruncated: Boolean(turn.answerFileTruncated),
        hasThinking: Boolean(turn.hasThinking),
        thinkingPreview: turn.thinkingPreview || '',
        model: turn.model || thread.model || '',
        tokens: turn.tokens ?? { input: 0, cacheRead: 0, output: 0 },
        process: Array.isArray(turn.process) ? turn.process : [],
        processCount: Array.isArray(turn.process) ? turn.process.length : 0,
        hasError: Boolean(turn.hasError),
        status: turn.status || 'done',
        artifacts: idx === turns.length - 1 ? thread.artifacts ?? [] : [],
        allArtifacts: thread.artifacts ?? [],
        running: idx === turns.length - 1 ? Boolean(thread.running) : false,
        swarmMembersCount: idx === 0 ? thread.swarmMembersCount ?? 0 : 0,
        parentId: null,
        edgeKind: 'sequence',
        roleLabel: idx === 0 ? thread.roleLabel || '' : '',
        canContinue: idx === turns.length - 1,
        width: CARD_WIDTH,
        height: heightOf(id),
        naturalPosition: initialNatural,
        position: positionLocked ? { x: saved.x, y: saved.y } : { ...initialNatural },
        positionLocked,
      });
    }

    if (turnCards.length === 0) {
      // Placeholder card for sessions with no extracted user prompt yet.
      const id = `${thread.conversationId}:turn:empty`;
      const saved = savedPositions[id];
      const positionLocked = Boolean(saved && Number.isFinite(saved.x) && Number.isFinite(saved.y));
      turnCards.push({
        id,
        conversationId: thread.conversationId,
        threadTitle: thread.title,
        stepIndex: 0,
        turnIndex: 0,
        createdAt: thread.lastTimestamp,
        question: thread.title || 'Empty Session',
        questionLength: 0,
        questionTruncated: false,
        answer: '',
        answerLength: 0,
        answerTruncated: false,
        answerFileTruncated: false,
        hasThinking: false,
        thinkingPreview: '',
        model: thread.model || '',
        tokens: { input: 0, cacheRead: 0, output: 0 },
        process: [],
        processCount: 0,
        hasError: false,
        status: thread.running ? 'running' : 'done',
        artifacts: thread.artifacts ?? [],
        allArtifacts: thread.artifacts ?? [],
        running: Boolean(thread.running),
        swarmMembersCount: thread.swarmMembersCount ?? 0,
        parentId: null,
        edgeKind: 'sequence',
        roleLabel: thread.roleLabel || '',
        canContinue: true,
        width: CARD_WIDTH,
        height: heightOf(id),
        naturalPosition: { x: ORIGIN_X, y: ORIGIN_Y },
        position: positionLocked ? { x: saved.x, y: saved.y } : { x: ORIGIN_X, y: ORIGIN_Y },
        positionLocked,
      });
    }

    cardsByConv.set(thread.conversationId, turnCards);
    cards.push(...turnCards);
  }

  // Link parentId across sequence and cross-session subagent/branch edges.
  for (const card of cards) {
    const siblings = cardsByConv.get(card.conversationId) ?? [];
    if (card.turnIndex > 0) {
      card.parentId = siblings[card.turnIndex - 1]?.id ?? null;
      card.edgeKind = 'sequence';
      continue;
    }

    const thread = threadById.get(card.conversationId);
    if (thread?.parentConvId) {
      const parentCards = cardsByConv.get(thread.parentConvId) ?? [];
      let anchor = null;
      if (Number.isSafeInteger(thread.anchorStepIndex)) {
        anchor = parentCards.find((c) => c.stepIndex === thread.anchorStepIndex)
          ?? parentCards.filter((c) => c.stepIndex <= thread.anchorStepIndex).at(-1)
          ?? parentCards.at(-1);
      } else {
        anchor = parentCards.at(-1);
      }
      if (anchor) {
        card.parentId = anchor.id;
        card.edgeKind = thread.edgeKind || 'branch';
      }
    }
  }

  return layoutConversationGraph(cards, threads, { direction });
}

/**
 * Deterministic DFS lane assignment + spatial-hash collision avoidance.
 */
export function layoutConversationGraph(cards, threads, { direction = 'vertical' } = {}) {
  const vertical = direction !== 'horizontal';
  const childrenByConv = new Map();
  for (const thread of threads) {
    if (!thread.parentConvId) continue;
    const list = childrenByConv.get(thread.parentConvId) ?? [];
    list.push(thread.conversationId);
    childrenByConv.set(thread.parentConvId, list);
  }

  const laneByConv = new Map();
  const visitConv = (startId) => {
    const stack = [startId];
    while (stack.length > 0) {
      const id = stack.pop();
      if (laneByConv.has(id)) continue;
      laneByConv.set(id, laneByConv.size);
      const children = childrenByConv.get(id) ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  };

  for (const thread of threads) {
    if (!thread.parentConvId) visitConv(thread.conversationId);
  }
  for (const thread of threads) visitConv(thread.conversationId);

  const byId = new Map(cards.map((c) => [c.id, c]));
  const positioned = new Map();

  const computeNatural = (card) => {
    const chain = [];
    const visiting = new Set();
    let cur = card;
    while (cur && !positioned.has(cur.id) && !visiting.has(cur.id)) {
      visiting.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    let parentPos = cur ? positioned.get(cur.id) : undefined;
    let parentHeight = cur ? (cur.height ?? CARD_HEIGHT) : CARD_HEIGHT;
    while (chain.length > 0) {
      const next = chain.pop();
      const laneOffset = laneByConv.get(next.conversationId) ?? 0;
      const pos = vertical
        ? {
            x: ORIGIN_X + laneOffset * (CARD_WIDTH + CARD_GAP_X),
            y: parentPos ? parentPos.y + parentHeight + CARD_GAP_Y : ORIGIN_Y,
          }
        : {
            x: parentPos ? parentPos.x + CARD_WIDTH + CARD_GAP_X : ORIGIN_X,
            y: ORIGIN_Y + laneOffset * (CARD_HEIGHT + CARD_GAP_Y),
          };
      positioned.set(next.id, pos);
      parentPos = pos;
      parentHeight = next.height ?? CARD_HEIGHT;
    }
    return positioned.get(card.id);
  };

  for (const card of cards) {
    card.naturalPosition = computeNatural(card);
    if (!card.positionLocked) {
      card.position = { ...card.naturalPosition };
    }
  }

  const occupied = new RegionIndex(1024, CARD_WIDTH, CARD_HEIGHT);
  // Register locked positions first so automatic cards route around them.
  for (const card of cards) {
    if (card.positionLocked) occupied.set(card);
  }

  for (const card of cards) {
    if (card.positionLocked) continue;
    const cardH = card.height ?? CARD_HEIGHT;
    const candidate = {
      x: Math.max(ORIGIN_X, Math.round(card.naturalPosition.x)),
      y: Math.max(ORIGIN_Y, Math.round(card.naturalPosition.y)),
    };
    while (true) {
      const hits = occupied
        .query({
          left: candidate.x - 20,
          right: candidate.x + CARD_WIDTH + 20,
          top: candidate.y - 20,
          bottom: candidate.y + cardH + 20,
        })
        .filter((other) => overlapsCard(candidate, other.position, CARD_WIDTH, cardH, CARD_WIDTH, other.height ?? CARD_HEIGHT));
      if (hits.length === 0) break;
      if (vertical) {
        candidate.x = Math.max(...hits.map((other) => other.position.x + CARD_WIDTH + CARD_GAP_X));
      } else {
        candidate.y = Math.max(...hits.map((other) => other.position.y + (other.height ?? CARD_HEIGHT) + CARD_GAP_Y));
      }
    }
    card.position = candidate;
    occupied.set(card);
  }

  return cards;
}

/**
 * Collect root conversation + all descendant subagents/branches via BFS.
 */
export function conversationSubtreeIds(threads, rootConvId) {
  if (!rootConvId) return null;
  const children = new Map();
  for (const thread of threads) {
    if (!thread.parentConvId) continue;
    const list = children.get(thread.parentConvId) ?? [];
    list.push(thread.conversationId);
    children.set(thread.parentConvId, list);
  }

  const ids = new Set();
  if (!threads.some((t) => t.conversationId === rootConvId)) return null;
  const queue = [rootConvId];
  while (queue.length > 0) {
    const id = queue.pop();
    if (ids.has(id)) continue;
    ids.add(id);
    for (const child of children.get(id) ?? []) {
      if (!ids.has(child)) queue.push(child);
    }
  }
  return ids;
}

/**
 * Filter collapsed subtrees and compute O(n) descendant counts with cycle protection.
 */
export function computeGraphView(cards, collapsedCardIds) {
  const collapsedSet = collapsedCardIds instanceof Set ? collapsedCardIds : new Set(collapsedCardIds ?? []);
  const cardIds = new Set(cards.map((c) => c.id));
  const childrenByParent = new Map();

  for (const card of cards) {
    if (!card.parentId || !cardIds.has(card.parentId)) continue;
    const list = childrenByParent.get(card.parentId) ?? [];
    list.push(card.id);
    childrenByParent.set(card.parentId, list);
  }

  const hiddenIds = new Set();
  const cyclicCollapsed = new Set();

  for (const rootId of collapsedSet) {
    if (!cardIds.has(rootId)) continue;
    const visited = new Set([rootId]);
    const pending = [rootId];
    while (pending.length > 0) {
      for (const childId of childrenByParent.get(pending.pop()) ?? []) {
        if (childId === rootId) cyclicCollapsed.add(rootId);
        if (visited.has(childId)) continue;
        visited.add(childId);
        hiddenIds.add(childId);
        pending.push(childId);
      }
    }
  }
  for (const rootId of cyclicCollapsed) hiddenIds.delete(rootId);

  const descendantCounts = new Map();
  const inStack = new Set();
  for (const card of cards) {
    if (descendantCounts.has(card.id)) continue;
    const stack = [{ id: card.id, children: childrenByParent.get(card.id) ?? [], index: 0 }];
    const path = [card.id];
    let cycleEntry = null;
    let cycleMembers = null;
    let cycleOffCycleTotal = 0;
    inStack.add(card.id);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.index < top.children.length) {
        const childId = top.children[top.index++];
        if (descendantCounts.has(childId)) continue;
        if (inStack.has(childId)) {
          cycleEntry = childId;
          cycleMembers = new Set(path.slice(path.indexOf(childId)));
          cycleOffCycleTotal = 0;
          continue;
        }
        inStack.add(childId);
        path.push(childId);
        stack.push({ id: childId, children: childrenByParent.get(childId) ?? [], index: 0 });
      } else {
        stack.pop();
        path.pop();
        inStack.delete(top.id);
        let count = 0;
        for (const childId of top.children) {
          if (cycleMembers !== null && cycleMembers.has(childId)) continue;
          count += 1 + (descendantCounts.get(childId) ?? 0);
        }
        if (cycleMembers !== null && cycleMembers.has(top.id)) cycleOffCycleTotal += count;
        if (cycleMembers !== null && top.id === cycleEntry) {
          const base = cycleMembers.size - 1;
          for (const id of cycleMembers) descendantCounts.set(id, base + cycleOffCycleTotal);
          cycleEntry = null;
          cycleMembers = null;
        } else {
          descendantCounts.set(top.id, count);
        }
      }
    }
  }

  return {
    cards: cards.filter((c) => !hiddenIds.has(c.id)),
    childrenByParent,
    childCounts: new Map(cards.map((c) => [c.id, childrenByParent.get(c.id)?.length ?? 0])),
    descendantCounts,
  };
}

export function connectorPath(
  fromPos,
  toPos,
  {
    direction = 'vertical',
    fromWidth = CARD_WIDTH,
    fromHeight = CARD_HEIGHT,
    toWidth = CARD_WIDTH,
    toHeight = CARD_HEIGHT,
  } = {},
) {
  if (direction !== 'horizontal') {
    const x1 = fromPos.x + fromWidth * 0.5;
    const y1 = fromPos.y + fromHeight;
    const x2 = toPos.x + toWidth * 0.5;
    const y2 = toPos.y;
    const dy = Math.max(36, Math.abs(y2 - y1) * 0.5);
    return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
  }
  const x1 = fromPos.x + fromWidth;
  const y1 = fromPos.y + fromHeight * 0.44;
  const x2 = toPos.x;
  const y2 = toPos.y + toHeight * 0.44;
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

/**
 * Walk parentConvId links up to the top-level conversation (with cycle protection).
 */
export function rootConversationId(threads, convId) {
  if (!convId) return null;
  const byId = new Map(threads.map((t) => [t.conversationId, t]));
  const seen = new Set();
  let cur = byId.get(convId);
  if (!cur) return convId;
  while (cur.parentConvId && byId.has(cur.parentConvId) && !seen.has(cur.conversationId)) {
    seen.add(cur.conversationId);
    cur = byId.get(cur.parentConvId);
  }
  return cur.conversationId;
}

function threadMatchesQuery(thread, query) {
  if (!query) return true;
  if (thread.title?.toLowerCase().includes(query)) return true;
  if (thread.roleLabel?.toLowerCase().includes(query)) return true;
  return (thread.turns ?? []).some(
    (turn) => turn.question?.toLowerCase().includes(query) || turn.answer?.toLowerCase().includes(query),
  );
}

/**
 * Group threads around top-level root conversations so subagents and branches nest cleanly
 * inside their parent conversation in the sidebar and scope controls.
 */
export function groupThreadsByRoot(threads, rawQuery = '') {
  const query = String(rawQuery ?? '').trim().toLowerCase();
  const byId = new Map(threads.map((t) => [t.conversationId, t]));
  const groupsMap = new Map();

  for (const thread of threads) {
    const rootId = rootConversationId(threads, thread.conversationId);
    if (!groupsMap.has(rootId)) {
      const rootThread = byId.get(rootId) ?? thread;
      groupsMap.set(rootId, {
        root: rootThread,
        children: [],
        subagentCount: 0,
        branchCount: 0,
        matchedBySearch: false,
        childMatchedBySearch: false,
      });
    }
    if (thread.conversationId !== rootId) {
      const group = groupsMap.get(rootId);
      group.children.push(thread);
      if (thread.edgeKind === 'branch') group.branchCount += 1;
      else group.subagentCount += 1;
    }
  }

  const groups = [];
  for (const group of groupsMap.values()) {
    if (!query) {
      groups.push(group);
      continue;
    }
    const rootMatch = threadMatchesQuery(group.root, query);
    const childMatch = group.children.some((c) => threadMatchesQuery(c, query));
    if (rootMatch || childMatch) {
      group.matchedBySearch = rootMatch;
      group.childMatchedBySearch = childMatch;
      groups.push(group);
    }
  }
  return groups;
}

/**
 * Compute a crisp, readable zoom factor for focusing a single card inside the viewport:
 * stays at native 1.0 (100%) on standard/wide panes, gently scaling down only when needed
 * so the card still fits without clipping down to 0.78.
 */
export function computeReadableCardZoom(viewportW, viewportH, cardW = CARD_WIDTH, cardH = CARD_HEIGHT) {
  const vw = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 720;
  const vh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 560;
  const padX = 36;
  const padTop = 96;
  const padBottom = 48;
  const availW = Math.max(200, vw - padX * 2);
  const availH = Math.max(200, vh - padTop - padBottom);
  const fitSingle = Math.min(availW / cardW, availH / (cardH + 24));
  return Number(Math.min(1.0, Math.max(0.78, fitSingle)).toFixed(2));
}

/**
 * Choose the initial camera target for a rendered set of cards:
 * when viewing a main conversation that spawned subagents/branches in overview/Global mode,
 * frame the latest fork cluster unless preferLatest or an explicit focusCardId is requested.
 */
export function computeInitialCameraTarget(
  cards,
  {
    viewScope = 'conversation',
    focusedConvId = null,
    activeConversationId = null,
    direction = 'vertical',
    preferLatest = false,
    focusCardId = null,
  } = {},
) {
  if (!Array.isArray(cards) || cards.length === 0) return { mode: 'empty' };
  const vertical = direction !== 'horizontal';
  const byId = new Map(cards.map((c) => [c.id, c]));
  if (focusCardId && byId.has(focusCardId)) {
    return { mode: 'card', card: byId.get(focusCardId) };
  }
  const childCards = cards.filter((c) => c.edgeKind === 'subagent' || c.edgeKind === 'branch');

  if (viewScope === 'conversation' && childCards.length > 0 && !preferLatest) {
    // If the user explicitly clicked a specific child conversation, center on its cards.
    if (activeConversationId && focusedConvId && activeConversationId !== focusedConvId) {
      const targetChildren = cards.filter((c) => c.conversationId === activeConversationId);
      if (targetChildren.length > 0) return { mode: 'frame', cards: targetChildren };
    }
    const latestChild = childCards.at(-1);
    const anchorCard = latestChild?.parentId ? byId.get(latestChild.parentId) : null;
    if (anchorCard) {
      const siblings = cards.filter(
        (c) => c.parentId === anchorCard.id && (c.edgeKind === 'subagent' || c.edgeKind === 'branch'),
      );
      const cluster = [anchorCard, ...siblings];
      const latestMain = cards.filter((c) => c.conversationId === (focusedConvId || anchorCard.conversationId)).at(-1);
      const mainAxisDist = latestMain
        ? vertical
          ? Math.abs(latestMain.position.y - anchorCard.position.y)
          : Math.abs(latestMain.position.x - anchorCard.position.x)
        : Infinity;
      if (latestMain && mainAxisDist <= 780) {
        cluster.push(latestMain);
      }
      return { mode: 'frame', cards: cluster };
    }
    return { mode: 'frame', cards: [cards[0], ...childCards] };
  }

  const targetConv = activeConversationId || focusedConvId;
  const activeCards = targetConv ? cards.filter((c) => c.conversationId === targetConv) : [];
  return { mode: 'card', card: activeCards.at(-1) ?? cards.at(-1) };
}

/**
 * Extract a concise literal search keyword from a Turn question so users can
 * paste it into Antigravity's Ctrl+F search to locate the corresponding chat turn.
 */
export function extractLocateKeyword(questionText, maxChars = 24) {
  const lines = String(questionText ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s>#*\-`]+/, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const cleaned = lines[0].replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
}

/**
 * Resolve how follow-up prompts should be delivered for a conversation card.
 */
export function resolveAskMode({ conversationId = null, hostActiveConversationId = null, canSendMessage = false } = {}) {
  if (!canSendMessage) return 'copy';
  if (conversationId && hostActiveConversationId && conversationId === hostActiveConversationId) {
    return 'continue';
  }
  return 'branch';
}

/**
 * Compute trailing "+ 继续提问" placeholder cards positioned after the latest Turn card
 * of each eligible (non-subagent) conversation.
 */
export function computeContinuePlaceholders(
  cards,
  {
    viewScope = 'conversation',
    focusedConvId = null,
    activeConversationId = null,
    hostActiveConversationId = null,
    canSendMessage = false,
    direction = 'vertical',
  } = {},
) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  const vertical = direction !== 'horizontal';

  const byConv = new Map();
  for (const card of cards) {
    let list = byConv.get(card.conversationId);
    if (!list) {
      list = [];
      byConv.set(card.conversationId, list);
    }
    list.push(card);
  }

  const eligibleIds = [];
  for (const [convId, convCards] of byConv) {
    if (convCards.length === 0) continue;
    if (convCards[0]?.edgeKind === 'subagent') continue;
    eligibleIds.push(convId);
  }
  if (eligibleIds.length === 0) return [];

  let targetIds = eligibleIds;
  if (viewScope === 'workspace') {
    const eligibleSet = new Set(eligibleIds);
    const primary =
      (activeConversationId && eligibleSet.has(activeConversationId) && activeConversationId) ||
      (hostActiveConversationId && eligibleSet.has(hostActiveConversationId) && hostActiveConversationId) ||
      (focusedConvId && eligibleSet.has(focusedConvId) && focusedConvId) ||
      eligibleIds[0];
    targetIds = primary ? [primary] : [];
  }

  return targetIds.map((convId) => {
    const anchor = byConv.get(convId).at(-1);
    const width = vertical ? CARD_WIDTH : CONTINUE_CARD_WIDTH;
    const height = vertical ? CONTINUE_CARD_HEIGHT : CARD_HEIGHT;
    const anchorH = anchor.height ?? CARD_HEIGHT;
    const position = vertical
      ? {
          x: Math.round(anchor.position.x),
          y: Math.round(anchor.position.y + anchorH + CARD_GAP_Y),
        }
      : {
          x: Math.round(anchor.position.x + CARD_WIDTH + CARD_GAP_X),
          y: Math.round(anchor.position.y),
        };
    return {
      id: `${convId}:continue`,
      anchorCardId: anchor.id,
      conversationId: convId,
      threadTitle: anchor.threadTitle,
      anchorStepIndex: anchor.stepIndex,
      turnIndex: anchor.turnIndex,
      mode: resolveAskMode({
        conversationId: convId,
        hostActiveConversationId,
        canSendMessage,
      }),
      position,
      width,
      height,
    };
  });
}

/**
 * Project all cards, trailing continue placeholders, and parent connectors into a compact minimap coordinate space.
 */
export function computeMinimapLayout(cards, width = 224, height = 68, placeholders = [], { direction = 'vertical' } = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return null;
  const vertical = direction !== 'horizontal';
  const defaultPhW = vertical ? CARD_WIDTH : CONTINUE_CARD_WIDTH;
  const defaultPhH = vertical ? CONTINUE_CARD_HEIGHT : CARD_HEIGHT;
  const validPlaceholders = Array.isArray(placeholders) ? placeholders.filter(Boolean) : [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of cards) {
    minX = Math.min(minX, c.position.x);
    minY = Math.min(minY, c.position.y);
    maxX = Math.max(maxX, c.position.x + CARD_WIDTH);
    maxY = Math.max(maxY, c.position.y + (c.height ?? CARD_HEIGHT));
  }
  for (const p of validPlaceholders) {
    const pw = p.width ?? defaultPhW;
    const ph = p.height ?? defaultPhH;
    minX = Math.min(minX, p.position.x);
    minY = Math.min(minY, p.position.y);
    maxX = Math.max(maxX, p.position.x + pw);
    maxY = Math.max(maxY, p.position.y + ph);
  }
  const pad = 6;
  const spanX = Math.max(CARD_WIDTH, maxX - minX);
  const spanY = Math.max(CARD_HEIGHT, maxY - minY);
  const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
  const offsetX = (width - spanX * scale) / 2;
  const offsetY = (height - spanY * scale) / 2;
  const toMiniX = (wx) => offsetX + (wx - minX) * scale;
  const toMiniY = (wy) => offsetY + (wy - minY) * scale;

  const byId = new Map(cards.map((c) => [c.id, c]));
  const rects = cards.map((c) => ({
    id: c.id,
    edgeKind: c.edgeKind,
    x: toMiniX(c.position.x),
    y: toMiniY(c.position.y),
    w: Math.max(3, CARD_WIDTH * scale),
    h: Math.max(3, (c.height ?? CARD_HEIGHT) * scale),
  }));
  const placeholderRects = validPlaceholders.map((p) => ({
    id: p.id,
    mode: p.mode,
    x: toMiniX(p.position.x),
    y: toMiniY(p.position.y),
    w: Math.max(3, (p.width ?? defaultPhW) * scale),
    h: Math.max(3, (p.height ?? defaultPhH) * scale),
  }));
  const edges = [];
  for (const c of cards) {
    if (!c.parentId) continue;
    const p = byId.get(c.parentId);
    if (!p) continue;
    const pH = p.height ?? CARD_HEIGHT;
    const cH = c.height ?? CARD_HEIGHT;
    edges.push(
      vertical
        ? {
            edgeKind: c.edgeKind,
            x1: toMiniX(p.position.x + CARD_WIDTH * 0.5),
            y1: toMiniY(p.position.y + pH),
            x2: toMiniX(c.position.x + CARD_WIDTH * 0.5),
            y2: toMiniY(c.position.y),
          }
        : {
            edgeKind: c.edgeKind,
            x1: toMiniX(p.position.x + CARD_WIDTH),
            y1: toMiniY(p.position.y + pH * 0.5),
            x2: toMiniX(c.position.x),
            y2: toMiniY(c.position.y + cH * 0.5),
          },
    );
  }
  for (const p of validPlaceholders) {
    const anchor = byId.get(p.anchorCardId);
    if (!anchor) continue;
    const aH = anchor.height ?? CARD_HEIGHT;
    const pw = p.width ?? defaultPhW;
    const ph = p.height ?? defaultPhH;
    edges.push(
      vertical
        ? {
            edgeKind: 'continue',
            x1: toMiniX(anchor.position.x + CARD_WIDTH * 0.5),
            y1: toMiniY(anchor.position.y + aH),
            x2: toMiniX(p.position.x + pw * 0.5),
            y2: toMiniY(p.position.y),
          }
        : {
            edgeKind: 'continue',
            x1: toMiniX(anchor.position.x + CARD_WIDTH),
            y1: toMiniY(anchor.position.y + aH * 0.5),
            x2: toMiniX(p.position.x),
            y2: toMiniY(p.position.y + ph * 0.5),
          },
    );
  }

  return { width, height, minX, minY, scale, offsetX, offsetY, rects, placeholderRects, edges };
}
