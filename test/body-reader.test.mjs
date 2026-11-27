import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BODY_LIMITS, BodyReader, boundedString } from '../server/body-reader.mjs';
import { parseTranscriptFile } from '../server/transcript-parser.mjs';

test('boundedString caps multi-byte UTF-8 safely without cutting surrogate pairs', () => {
  const input = '你好世界🚀'.repeat(200);
  const res = boundedString(input, 120);
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(res.text), 'utf8') <= 120);
});

test('BodyReader hydrates truncated_fields lazily from transcript_full.jsonl and enforces response byte caps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-body-'));
  try {
    const convDir = join(root, 'conv-1');
    const logsDir = join(convDir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });

    const longAnswer = 'A'.repeat(2400);
    const longToolOut = 'X'.repeat(BODY_LIMITS.toolFieldBytes * 2);

    const compactSteps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-27T05:00:00Z',
        content: '<USER_REQUEST>\n请详细总结\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T05:00:01Z',
        model: 'gemini-test',
        thinking: 'truncated thinking...',
        truncated_fields: ['thinking'],
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T05:00:02Z',
        content: 'truncated output...',
        truncated_fields: ['content'],
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T05:00:03Z',
        model: 'gemini-test',
        content: 'short preview...',
        truncated_fields: ['content'],
      },
    ];

    const fullSteps = [
      compactSteps[0],
      { ...compactSteps[1], thinking: 'FULL_THINKING_CHAIN', truncated_fields: undefined },
      { ...compactSteps[2], content: longToolOut, truncated_fields: undefined },
      { ...compactSteps[3], content: longAnswer, truncated_fields: undefined },
    ];

    const compactPath = join(logsDir, 'transcript.jsonl');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    await writeFile(compactPath, `${compactSteps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    await writeFile(fullPath, `${fullSteps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');

    const info = await stat(compactPath);
    const summary = await parseTranscriptFile(compactPath, { conversationId: 'conv-1', convDir });
    const reader = new BodyReader();

    const page = await reader.readTurns({
      convEntry: {
        conversationId: 'conv-1',
        transcriptPath: compactPath,
        fullTranscriptPath: fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
      },
      summary,
      turnStepIndices: [0],
    });

    const turn0 = page.turns['0'];
    assert.ok(turn0);
    assert.equal(turn0.answer, longAnswer);
    assert.equal(turn0.thinking, 'FULL_THINKING_CHAIN');
    assert.equal(turn0.process.length, 1);
    assert.equal(turn0.process[0].truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(turn0.process[0].result), 'utf8') <= BODY_LIMITS.toolFieldBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('BodyReader paginates cleanly when total payload exceeds 512 KiB', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-page-'));
  try {
    const convDir = join(root, 'conv-big');
    const logsDir = join(convDir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });

    const steps = [];
    // 14 turns * 60 KiB answer = ~840 KiB (> 512 KiB response cap)
    const bigAnswer = 'B'.repeat(60 * 1024);
    for (let i = 0; i < 14; i++) {
      steps.push({
        step_index: i * 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-27T05:00:00Z',
        content: `<USER_REQUEST>Question ${i}</USER_REQUEST>`,
      });
      steps.push({
        step_index: i * 2 + 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T05:00:01Z',
        content: bigAnswer,
      });
    }

    const compactPath = join(logsDir, 'transcript.jsonl');
    await writeFile(compactPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    const info = await stat(compactPath);
    const summary = await parseTranscriptFile(compactPath, { conversationId: 'conv-big', convDir });
    const reader = new BodyReader();

    const page1 = await reader.readTurns({
      convEntry: {
        conversationId: 'conv-big',
        transcriptPath: compactPath,
        fullTranscriptPath: null,
        mtimeMs: info.mtimeMs,
        size: info.size,
      },
      summary,
      cursor: 0,
      limit: 20,
    });

    assert.ok(Buffer.byteLength(JSON.stringify(page1), 'utf8') <= BODY_LIMITS.responseBytes);
    assert.ok(page1.nextCursor !== null && page1.nextCursor < 14);
    assert.equal(page1.total, 14);

    const page2 = await reader.readTurns({
      convEntry: {
        conversationId: 'conv-big',
        transcriptPath: compactPath,
        fullTranscriptPath: null,
        mtimeMs: info.mtimeMs,
        size: info.size,
      },
      summary,
      cursor: page1.nextCursor,
      limit: 20,
    });
    assert.ok(Object.keys(page2.turns).length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('BodyReader extracts clean subagent task text for SYSTEM_MESSAGE turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-body-sub-'));
  try {
    const convDir = join(root, 'sub-1');
    const logsDir = join(convDir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });

    const steps = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T03:47:59Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=请完整核查该分支\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '核查完毕。',
      },
    ];

    const compactPath = join(logsDir, 'transcript.jsonl');
    await writeFile(compactPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    const info = await stat(compactPath);
    const summary = await parseTranscriptFile(compactPath, { conversationId: 'sub-1', convDir });
    const reader = new BodyReader();

    const page = await reader.readTurns({
      convEntry: {
        conversationId: 'sub-1',
        transcriptPath: compactPath,
        fullTranscriptPath: null,
        mtimeMs: info.mtimeMs,
        size: info.size,
      },
      summary,
      turnStepIndices: [0],
    });
    assert.equal(page.turns['0'].question, '请完整核查该分支');
    assert.equal(page.turns['0'].answer, '核查完毕。');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
