import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GraphStore } from '../server/graph-store.mjs';

test('GraphStore persists UI mutations, branch records, and recovers stale locks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'synapse-store-'));
  try {
    const store = new GraphStore(dir);
    await store.ready;
    const initial = await store.getState();
    assert.equal(initial.preferences.layoutDirection, 'vertical');
    assert.equal(initial.preferences.allowCardDrag, false);

    // Simulate a stale lock belonging to a nonexistent PID.
    await writeFile(join(dir, 'graph-state.json.lock'), '999999:stale-uuid\n', 'utf8');

    const mutated = await store.applyUiMutation({
      cardPositions: { 'conv-1:turn:0': { x: 420, y: 180 } },
      collapsedCardIds: ['conv-1:turn:0'],
      archiveConvId: 'conv-old',
      quickPhrases: ['展开说明', '性能分析'],
      preferences: { wheelBehavior: 'zoom', readingSize: 'compact', layoutDirection: 'horizontal', allowCardDrag: true },
    });

    assert.deepEqual(mutated.cardPositions['conv-1:turn:0'], { x: 420, y: 180 });
    assert.deepEqual(mutated.collapsedCardIds, ['conv-1:turn:0']);
    assert.deepEqual(mutated.archivedConvIds, ['conv-old']);
    assert.equal(mutated.preferences.wheelBehavior, 'zoom');
    assert.equal(mutated.preferences.layoutDirection, 'horizontal');
    assert.equal(mutated.preferences.allowCardDrag, true);

    await store.recordBranch({
      parentConvId: 'conv-1',
      anchorStepIndex: 4,
      childConvId: 'conv-2',
      promptPreview: 'Try alternative design',
    });
    // Duplicate branch should be idempotent.
    const afterDup = await store.recordBranch({
      parentConvId: 'conv-1',
      anchorStepIndex: 4,
      childConvId: 'conv-2',
      promptPreview: 'Try alternative design',
    });
    assert.equal(afterDup.logicalBranches.length, 1);

    // Reload from disk.
    const reloaded = new GraphStore(dir);
    const state = await reloaded.getState();
    assert.equal(state.logicalBranches[0].childConvId, 'conv-2');
    assert.equal(state.preferences.readingSize, 'compact');
    assert.equal(state.preferences.layoutDirection, 'horizontal');
    assert.equal(state.preferences.allowCardDrag, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GraphStore backs up unreadable state instead of silently overwriting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'synapse-corrupt-'));
  try {
    await writeFile(join(dir, 'graph-state.json'), '{broken json', 'utf8');
    const store = new GraphStore(dir);
    await assert.rejects(() => store.ready, /cannot read/);

    const raw = await readFile(join(dir, 'graph-state.json'), 'utf8');
    assert.equal(raw, '{broken json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
