import assert from 'node:assert/strict';
import test from 'node:test';
import { BodyCache, BodyLoader, ByteLru, RegionIndex } from '../ui/cache.mjs';
import {
  CARD_GAP_X,
  CARD_GAP_Y,
  CARD_HEIGHT,
  CARD_WIDTH,
  CONTINUE_CARD_HEIGHT,
  CONTINUE_CARD_WIDTH,
  ORIGIN_Y,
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
} from '../ui/graph.mjs';
import { renderMarkdown } from '../ui/markdown.mjs';

test('RegionIndex indexes and queries spatial bounds accurately', () => {
  const index = new RegionIndex(1024, 316, 276);
  index.set({ id: 'a', position: { x: 100, y: 100 } });
  index.set({ id: 'b', position: { x: 3000, y: 3000 } });

  const hits = index.query({ left: 0, right: 600, top: 0, bottom: 600 });
  assert.deepEqual(hits.map((h) => h.id), ['a']);

  index.delete('a');
  assert.equal(index.query({ left: 0, right: 600, top: 0, bottom: 600 }).length, 0);
});

test('ByteLru evicts oldest items under byte budget and BodyLoader prioritizes urgent inspector fetches', async () => {
  const lru = new ByteLru(1000, 10);
  lru.set('k1', 'v1', 400, 'c1');
  lru.set('k2', 'v2', 400, 'c2');
  assert.equal(lru.size, 1); // first evicted due to overhead + 400 + 400 > 1000

  const cache = new BodyCache();
  let calls = 0;
  let abortedBg = 0;

  const loader = new BodyLoader({
    cache,
    concurrency: 1,
    request: (params, signal) =>
      new Promise((resolve, reject) => {
        calls += 1;
        if (params.turnStepIndices[0] === 0) {
          signal.addEventListener('abort', () => {
            abortedBg += 1;
            reject(new Error('aborted'));
          });
          return;
        }
        resolve({ turns: { [params.turnStepIndices[0]]: { answer: 'urgent loaded' } } });
      }),
  });

  loader.sync([{ conversationId: 'c1', stepIndex: 0, revision: 'r1', priority: 1 }], 'v1');
  loader.sync(
    [
      { conversationId: 'c1', stepIndex: 0, revision: 'r1', priority: 1 },
      { conversationId: 'c1', stepIndex: 2, revision: 'r1', priority: 0 },
    ],
    'v1',
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(abortedBg, 1);
  assert.ok(calls >= 2);
  assert.equal(cache.get('c1', 2, 'r1')?.answer, 'urgent loaded');
});

test('buildConversationCards links sequence, subagent, and branch edges without overlaps', () => {
  const threads = [
    {
      conversationId: 'root',
      title: 'Root',
      edgeKind: 'sequence',
      turns: [
        { stepIndex: 0, turnIndex: 0, question: 'Q1', answer: 'A1', process: [] },
        { stepIndex: 4, turnIndex: 1, question: 'Q2', answer: 'A2', process: [] },
      ],
    },
    {
      conversationId: 'sub',
      title: 'Subagent',
      parentConvId: 'root',
      anchorStepIndex: 0,
      edgeKind: 'subagent',
      roleLabel: 'Researcher',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Sub Q', answer: 'Sub A', process: [] }],
    },
    {
      conversationId: 'branch',
      title: 'Branch',
      parentConvId: 'root',
      anchorStepIndex: 4,
      edgeKind: 'branch',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Alt Q', answer: 'Alt A', process: [] }],
    },
  ];

  const cards = buildConversationCards(threads, {});
  assert.equal(cards.length, 4);

  const subCard = cards.find((c) => c.conversationId === 'sub');
  const branchCard = cards.find((c) => c.conversationId === 'branch');
  assert.equal(subCard.parentId, 'root:turn:0');
  assert.equal(subCard.edgeKind, 'subagent');
  assert.equal(branchCard.parentId, 'root:turn:4');
  assert.equal(branchCard.edgeKind, 'branch');
  assert.notEqual(subCard.position.y, branchCard.position.y);

  const subtree = conversationSubtreeIds(threads, 'root');
  assert.equal(subtree.size, 3);
});

test('computeGraphView handles collapsing and prevents infinite loops on malformed cycles', () => {
  const cards = [
    { id: 'c1', parentId: 'c3' },
    { id: 'c2', parentId: 'c1' },
    { id: 'c3', parentId: 'c2' },
    { id: 'c4', parentId: 'c2' },
  ];
  const view = computeGraphView(cards, ['c1']);
  assert.equal(view.descendantCounts.get('c1'), 3);
  assert.ok(view.cards.some((c) => c.id === 'c1'));
});

test('renderMarkdown escapes dangerous HTML and renders GFM tables/code', () => {
  const md = `# Title\n\n<script>alert(1)</script>\n\n[Bad](javascript:alert(1))\n\n| A | B |\n| --- | --- |\n| 1 | 2 |`;
  const html = renderMarkdown(md, false);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('javascript:alert'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<table class="md-table">'));
});

test('groupThreadsByRoot nests multi-level subagents and branches under root conversations', () => {
  const threads = [
    { conversationId: 'root-1', title: 'Main Task', turns: [{ question: 'Design', answer: 'Done' }] },
    {
      conversationId: 'sub-1',
      title: 'Reviewer',
      parentConvId: 'root-1',
      edgeKind: 'subagent',
      roleLabel: 'Code Reviewer',
      turns: [{ question: 'Audit files', answer: 'Approved' }],
    },
    {
      conversationId: 'sub-2',
      title: 'Deep Helper',
      parentConvId: 'sub-1',
      edgeKind: 'subagent',
      roleLabel: 'Helper',
      turns: [{ question: 'Check edge case', answer: 'Checked' }],
    },
    {
      conversationId: 'branch-1',
      title: 'Alt Branch',
      parentConvId: 'root-1',
      edgeKind: 'branch',
      turns: [{ question: 'Try Kotlin', answer: 'Ok' }],
    },
    { conversationId: 'root-2', title: 'Other Task', turns: [{ question: 'Fix bug', answer: 'Fixed' }] },
  ];

  assert.equal(rootConversationId(threads, 'sub-2'), 'root-1');

  const allGroups = groupThreadsByRoot(threads);
  assert.equal(allGroups.length, 2);
  assert.equal(allGroups[0].root.conversationId, 'root-1');
  assert.equal(allGroups[0].children.length, 3);
  assert.equal(allGroups[0].subagentCount, 2);
  assert.equal(allGroups[0].branchCount, 1);

  const filtered = groupThreadsByRoot(threads, 'edge case');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].root.conversationId, 'root-1');
  assert.equal(filtered[0].childMatchedBySearch, true);
});

test('computeInitialCameraTarget frames fork cluster when opening a long conversation with subagents', () => {
  const turns = Array.from({ length: 12 }, (_, idx) => ({
    stepIndex: idx * 2,
    turnIndex: idx,
    question: `Turn ${idx}`,
    answer: `Reply ${idx}`,
    process: [],
  }));
  const threads = [
    { conversationId: 'main', title: 'Main', edgeKind: 'sequence', turns },
    {
      conversationId: 'sub-a',
      title: 'Sub A',
      parentConvId: 'main',
      anchorStepIndex: 2,
      edgeKind: 'subagent',
      roleLabel: 'Reviewer',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Sub A', answer: 'Done', process: [] }],
    },
    {
      conversationId: 'sub-b',
      title: 'Sub B',
      parentConvId: 'main',
      anchorStepIndex: 2,
      edgeKind: 'subagent',
      roleLabel: 'Reviewer 2',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Sub B', answer: 'Done', process: [] }],
    },
  ];
  const cards = buildConversationCards(threads, {});
  const target = computeInitialCameraTarget(cards, {
    viewScope: 'conversation',
    focusedConvId: 'main',
    activeConversationId: 'main',
  });
  assert.equal(target.mode, 'frame');
  const ids = target.cards.map((c) => c.conversationId);
  assert.ok(ids.includes('main'));
  assert.ok(ids.includes('sub-a'));
  assert.ok(ids.includes('sub-b'));

  const minimap = computeMinimapLayout(cards, 224, 68);
  assert.equal(minimap.rects.length, cards.length);
  assert.ok(minimap.edges.length >= 2);
});

test('resolveAskMode distinguishes live continue, historical branch, and global copy modes', () => {
  assert.equal(
    resolveAskMode({ conversationId: 'c1', hostActiveConversationId: 'c1', canSendMessage: false }),
    'copy',
  );
  assert.equal(
    resolveAskMode({ conversationId: 'c1', hostActiveConversationId: 'c1', canSendMessage: true }),
    'continue',
  );
  assert.equal(
    resolveAskMode({ conversationId: 'c2', hostActiveConversationId: 'c1', canSendMessage: true }),
    'branch',
  );
  assert.equal(
    resolveAskMode({ conversationId: 'c1', hostActiveConversationId: null, canSendMessage: true }),
    'branch',
  );
});

test('computeContinuePlaceholders places trailing cards after non-subagent lanes and integrates with minimap', () => {
  const threads = [
    {
      conversationId: 'root',
      title: 'Main',
      edgeKind: 'sequence',
      turns: [
        { stepIndex: 0, turnIndex: 0, question: 'Q1', answer: 'A1', process: [] },
        { stepIndex: 2, turnIndex: 1, question: 'Q2', answer: 'A2', process: [] },
      ],
    },
    {
      conversationId: 'sub',
      title: 'Reviewer',
      parentConvId: 'root',
      anchorStepIndex: 0,
      edgeKind: 'subagent',
      roleLabel: 'Reviewer',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Review', answer: 'LGTM', process: [] }],
    },
    {
      conversationId: 'br',
      title: 'Alt Branch',
      parentConvId: 'root',
      anchorStepIndex: 0,
      edgeKind: 'branch',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Branch Q', answer: 'Branch A', process: [] }],
    },
  ];
  const cards = buildConversationCards(threads, {});

  const convPlaceholders = computeContinuePlaceholders(cards, {
    viewScope: 'conversation',
    focusedConvId: 'root',
    activeConversationId: 'root',
    hostActiveConversationId: 'root',
    canSendMessage: true,
    direction: 'vertical',
  });
  assert.equal(convPlaceholders.length, 2);
  assert.ok(!convPlaceholders.some((p) => p.conversationId === 'sub'));

  const rootPh = convPlaceholders.find((p) => p.conversationId === 'root');
  const rootLast = cards.find((c) => c.id === 'root:turn:2');
  assert.equal(rootPh.anchorCardId, 'root:turn:2');
  assert.equal(rootPh.mode, 'continue');
  assert.equal(rootPh.width, CARD_WIDTH);
  assert.equal(rootPh.height, CONTINUE_CARD_HEIGHT);
  assert.equal(rootPh.position.x, rootLast.position.x);
  assert.equal(rootPh.position.y, rootLast.position.y + CARD_HEIGHT + CARD_GAP_Y);

  const hCards = buildConversationCards(threads, {}, { direction: 'horizontal' });
  const hRootLast = hCards.find((c) => c.id === 'root:turn:2');
  const hPlaceholders = computeContinuePlaceholders(hCards, {
    viewScope: 'conversation',
    focusedConvId: 'root',
    activeConversationId: 'root',
    hostActiveConversationId: 'root',
    canSendMessage: true,
    direction: 'horizontal',
  });
  const hRootPh = hPlaceholders.find((p) => p.conversationId === 'root');
  assert.equal(hRootPh.width, CONTINUE_CARD_WIDTH);
  assert.equal(hRootPh.height, CARD_HEIGHT);
  assert.equal(hRootPh.position.x, hRootLast.position.x + CARD_WIDTH + CARD_GAP_X);
  assert.equal(hRootPh.position.y, hRootLast.position.y);

  const brPh = convPlaceholders.find((p) => p.conversationId === 'br');
  assert.equal(brPh.mode, 'branch');

  const wsPlaceholders = computeContinuePlaceholders(cards, {
    viewScope: 'workspace',
    activeConversationId: 'br',
    hostActiveConversationId: 'root',
    canSendMessage: true,
  });
  assert.equal(wsPlaceholders.length, 1);
  assert.equal(wsPlaceholders[0].conversationId, 'br');
  assert.equal(wsPlaceholders[0].mode, 'branch');

  const globalPlaceholders = computeContinuePlaceholders(cards, {
    viewScope: 'conversation',
    focusedConvId: 'root',
    activeConversationId: 'root',
    hostActiveConversationId: 'root',
    canSendMessage: false,
  });
  assert.ok(globalPlaceholders.every((p) => p.mode === 'copy'));

  const minimap = computeMinimapLayout(cards, 132, 108, convPlaceholders, { direction: 'vertical' });
  assert.equal(minimap.placeholderRects.length, 2);
  assert.equal(minimap.edges.filter((e) => e.edgeKind === 'continue').length, 2);
});

test('vertical default layout, horizontal toggle, connectorPath, and extractLocateKeyword', () => {
  const threads = [
    {
      conversationId: 'root',
      title: 'Main',
      edgeKind: 'sequence',
      turns: [
        { stepIndex: 0, turnIndex: 0, question: 'T1', answer: 'A1', process: [] },
        { stepIndex: 2, turnIndex: 1, question: 'T2', answer: 'A2', process: [] },
      ],
    },
    {
      conversationId: 'sub',
      title: 'Reviewer',
      parentConvId: 'root',
      anchorStepIndex: 0,
      edgeKind: 'subagent',
      roleLabel: 'Reviewer',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Review', answer: 'Done', process: [] }],
    },
  ];

  const vCards = buildConversationCards(threads, {});
  const vT1 = vCards.find((c) => c.id === 'root:turn:0');
  const vT2 = vCards.find((c) => c.id === 'root:turn:2');
  const vSub = vCards.find((c) => c.id === 'sub:turn:0');
  assert.equal(vT2.position.x, vT1.position.x);
  assert.ok(vT2.position.y > vT1.position.y);
  assert.ok(vSub.position.x > vT1.position.x);

  const hCards = buildConversationCards(threads, {}, { direction: 'horizontal' });
  const hT1 = hCards.find((c) => c.id === 'root:turn:0');
  const hT2 = hCards.find((c) => c.id === 'root:turn:2');
  const hSub = hCards.find((c) => c.id === 'sub:turn:0');
  assert.ok(hT2.position.x > hT1.position.x);
  assert.equal(hT2.position.y, hT1.position.y);
  assert.ok(hSub.position.y > hT1.position.y);

  const vPath = connectorPath(vT1.position, vT2.position, { direction: 'vertical' });
  const expectedStartV = `M ${vT1.position.x + CARD_WIDTH * 0.5} ${vT1.position.y + CARD_HEIGHT}`;
  assert.ok(vPath.startsWith(expectedStartV));

  const hPath = connectorPath(hT1.position, hT2.position, { direction: 'horizontal' });
  const expectedStartH = `M ${hT1.position.x + CARD_WIDTH} ${hT1.position.y + CARD_HEIGHT * 0.44}`;
  assert.ok(hPath.startsWith(expectedStartH));

  assert.equal(
    extractLocateKeyword('  ## **如何优化** `Synapse`   的滚动性能与布局展示效果？\n补充说明', 14),
    '如何优化 Synapse 的',
  );
});

test('variable cardHeights reflow downstream cards and RegionIndex covers tall cards', () => {
  const threads = [
    {
      conversationId: 'root',
      title: 'Main',
      edgeKind: 'sequence',
      turns: [
        { stepIndex: 0, turnIndex: 0, question: 'T1', answer: 'Long answer...', process: [] },
        { stepIndex: 2, turnIndex: 1, question: 'T2', answer: 'Next turn', process: [] },
      ],
    },
  ];

  const cards = buildConversationCards(
    threads,
    {},
    { direction: 'vertical', cardHeights: new Map([['root:turn:0', 620]]) },
  );
  const t1 = cards.find((c) => c.id === 'root:turn:0');
  const t2 = cards.find((c) => c.id === 'root:turn:2');
  assert.equal(t1.height, 620);
  assert.equal(t1.position.y, ORIGIN_Y);
  assert.equal(t2.position.y, ORIGIN_Y + 620 + CARD_GAP_Y);

  const placeholders = computeContinuePlaceholders(cards, {
    viewScope: 'conversation',
    focusedConvId: 'root',
    activeConversationId: 'root',
    hostActiveConversationId: 'root',
    canSendMessage: true,
    direction: 'vertical',
  });
  assert.equal(placeholders[0].position.y, t2.position.y + CARD_HEIGHT + CARD_GAP_Y);

  const index = new RegionIndex(1024, CARD_WIDTH, CARD_HEIGHT);
  for (const card of cards) index.set(card);
  const bottomHits = index.query({ left: 0, right: 500, top: 650, bottom: 700 });
  assert.ok(bottomHits.some((c) => c.id === 'root:turn:0'));
});

test('computeInitialCameraTarget preferLatest and focusCardId plus computeReadableCardZoom', () => {
  const turns = Array.from({ length: 12 }, (_, idx) => ({
    stepIndex: idx * 2,
    turnIndex: idx,
    question: `Turn ${idx}`,
    answer: `Reply ${idx}`,
    process: [],
  }));
  const threads = [
    { conversationId: 'main', title: 'Main', edgeKind: 'sequence', turns },
    {
      conversationId: 'sub-early',
      title: 'Sub Early',
      parentConvId: 'main',
      anchorStepIndex: 2,
      edgeKind: 'subagent',
      roleLabel: 'Reviewer',
      turns: [{ stepIndex: 0, turnIndex: 0, question: 'Sub', answer: 'Done', process: [] }],
    },
  ];
  const cards = buildConversationCards(threads, {});

  const auxTarget = computeInitialCameraTarget(cards, {
    viewScope: 'conversation',
    focusedConvId: 'main',
    activeConversationId: 'main',
    preferLatest: true,
  });
  assert.equal(auxTarget.mode, 'card');
  assert.equal(auxTarget.card.id, 'main:turn:22');

  const explicitTarget = computeInitialCameraTarget(cards, {
    viewScope: 'conversation',
    focusedConvId: 'main',
    activeConversationId: 'main',
    preferLatest: true,
    focusCardId: 'main:turn:6',
  });
  assert.equal(explicitTarget.mode, 'card');
  assert.equal(explicitTarget.card.id, 'main:turn:6');

  assert.equal(computeReadableCardZoom(740, 880), 1);
  assert.equal(computeReadableCardZoom(480, 720), 1);
  const narrowZoom = computeReadableCardZoom(340, 560);
  const shortZoom = computeReadableCardZoom(480, 360);
  assert.ok(narrowZoom >= 0.78 && narrowZoom < 1);
  assert.ok(shortZoom >= 0.78 && shortZoom < 1);
  assert.ok(computeReadableCardZoom(220, 220) >= 0.78);
});
