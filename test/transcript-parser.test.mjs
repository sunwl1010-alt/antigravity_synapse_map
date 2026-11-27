import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractSubagentTaskPrompt,
  extractUserPrompt,
  inferWorkspaceFromSteps,
  parseBranchSeedPrompt,
  parseSubagentResult,
  parseTranscriptFile,
} from '../server/transcript-parser.mjs';
import { listConversationArtifacts } from '../server/brain-locator.mjs';

test('extractUserPrompt extracts USER_REQUEST and strips system metadata tags', () => {
  const raw = `<USER_REQUEST>\n分析这个项目的架构\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nChanged model\n</USER_SETTINGS_CHANGE>`;
  assert.equal(extractUserPrompt(raw), '分析这个项目的架构');

  const withoutWrapper = 'Hello world\n<SYSTEM_REMINDER>ignore me</SYSTEM_REMINDER>';
  assert.equal(extractUserPrompt(withoutWrapper), 'Hello world');
});

test('parseSubagentResult extracts child conversationId and workspaceUris', () => {
  const sample = `Created At: 2026-11-25T11:47:53+08:00\nCreated the following subagent:\n{\n  "conversationId": "121dd23f-ca7a-4a4c-bb02-07e758a39629",\n  "logAbsoluteUri": "file:///C:/Users/demo/.gemini/antigravity/brain/121dd23f/logs/transcript.jsonl",\n  "workspaceUris": [\n    "file:///d%3A/Projects/demo-app"\n  ]\n}`;
  const parsed = parseSubagentResult(sample);
  assert.equal(parsed?.conversationId, '121dd23f-ca7a-4a4c-bb02-07e758a39629');
  assert.deepEqual(parsed?.workspaceUris, ['file:///d%3A/Projects/demo-app']);
});

test('parseTranscriptFile pairs tool calls sequentially and discovers subagent DAG & repo workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-parser-'));
  try {
    const repoDir = join(root, 'sample-repo');
    await mkdir(join(repoDir, '.git'), { recursive: true });
    const targetFile = join(repoDir, 'src', 'app.kt');
    await mkdir(join(repoDir, 'src'), { recursive: true });
    await writeFile(targetFile, 'class App {}', 'utf8');

    const convDir = join(root, 'brain', 'conv-parent-0001');
    const logsDir = join(convDir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(join(convDir, 'implementation_plan.md'), '# Plan', 'utf8');

    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-27T05:00:00Z',
        content: '<USER_REQUEST>\n检查 App 入口\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T05:00:01Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1200,
        cache_read_tokens: 300,
        output_tokens: 150,
        thinking: 'Need to read file and spawn researcher.',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(targetFile) } },
          { name: 'invoke_subagent', args: { Role: '"Code Researcher"', TypeName: '"research"' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T05:00:02Z',
        content: 'class App {}',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T05:00:03Z',
        content: 'Created the following subagent:\n{"conversationId":"conv-child-0002","workspaceUris":[]}',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T05:00:04Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 400,
        output_tokens: 90,
        content: '已完成检查并派发子代理进一步分析。',
      },
    ];

    const txPath = join(logsDir, 'transcript.jsonl');
    await writeFile(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');

    const summary = await parseTranscriptFile(txPath, { conversationId: 'conv-parent-0001', convDir });
    assert.equal(summary.title, '检查 App 入口');
    assert.equal(summary.turns.length, 1);
    assert.equal(summary.turns[0].process.length, 2);
    assert.equal(summary.turns[0].process[0].name, 'read_file');
    assert.equal(summary.turns[0].process[1].name, 'invoke_subagent');
    assert.equal(summary.turns[0].tokens.input, 1600);
    assert.equal(summary.turns[0].hasThinking, true);
    assert.equal(summary.turns[0].answer, '已完成检查并派发子代理进一步分析。');
    assert.equal(summary.subagentLinks.length, 1);
    assert.equal(summary.subagentLinks[0].childConversationId, 'conv-child-0002');
    assert.equal(summary.subagentLinks[0].role, 'Code Researcher');
    assert.equal(summary.inferredWorkspace, repoDir);

    const artifacts = await listConversationArtifacts(convDir);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].name, 'implementation_plan.md');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inferWorkspaceFromSteps falls back to null when no repo or uri exists', () => {
  assert.equal(inferWorkspaceFromSteps([{ step_index: 0, type: 'USER_INPUT' }], []), null);
});

test('extractSubagentTaskPrompt extracts parent-sent subagent prompt and ignores system notices', () => {
  const taskMsg = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T03:47:59Z sender=10fc0a21-26ec-48c5-af62-2c2e2ed3675d priority=MESSAGE_PRIORITY_HIGH content=你是本次高风险任务独立复核者。\n请只读检查代码。\n</SYSTEM_MESSAGE>`;
  const parsed = extractSubagentTaskPrompt(taskMsg);
  assert.equal(parsed?.sender, '10fc0a21-26ec-48c5-af62-2c2e2ed3675d');
  assert.equal(parsed?.content, '你是本次高风险任务独立复核者。\n请只读检查代码。');

  const sysNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T06:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] Server restarted.\n</SYSTEM_MESSAGE>`;
  assert.equal(extractSubagentTaskPrompt(sysNotice), null);

  const bgTaskNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T03:54:00Z sender=121dd23f-ca7a-4a4c-bb02-07e758a39629/task-149 priority=MESSAGE_PRIORITY_HIGH content=Task id "121dd23f/task-149" completed.\n</SYSTEM_MESSAGE>`;
  assert.equal(extractSubagentTaskPrompt(bgTaskNotice), null);
});

test('parseTranscriptFile parses subagent SYSTEM_MESSAGE task turns without breaking main USER_INPUT sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-sub-'));
  try {
    const subDir = join(root, 'sub-conv');
    await mkdir(join(subDir, '.system_generated', 'logs'), { recursive: true });
    const subTx = join(subDir, '.system_generated', 'logs', 'transcript.jsonl');
    await writeFile(
      subTx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T03:47:59Z sender=parent-uuid-1234 priority=MESSAGE_PRIORITY_HIGH content=执行只读复核\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_file', args: { Path: '"a.txt"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'file contents',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '复核完成，结论通过。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const subSummary = await parseTranscriptFile(subTx, { conversationId: 'sub-conv', convDir: subDir });
    assert.equal(subSummary.title, '执行只读复核');
    assert.equal(subSummary.subagentSenderId, 'parent-uuid-1234');
    assert.equal(subSummary.turns.length, 1);
    assert.equal(subSummary.turns[0].isSubagentTask, true);
    assert.equal(subSummary.turns[0].process.length, 1);
    assert.equal(subSummary.turns[0].answer, '复核完成，结论通过。');

    // Main conversation with USER_INPUT must NOT treat an incoming subagent SYSTEM_MESSAGE as a new user turn
    const mainDir = join(root, 'main-conv');
    await mkdir(join(mainDir, '.system_generated', 'logs'), { recursive: true });
    const mainTx = join(mainDir, '.system_generated', 'logs', 'transcript.jsonl');
    await writeFile(
      mainTx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\n主任务\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T03:50:00Z sender=sub-conv priority=MESSAGE_PRIORITY_HIGH content=子代理回报结果\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '收到子代理结果并总结。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mainSummary = await parseTranscriptFile(mainTx, { conversationId: 'main-conv', convDir: mainDir });
    assert.equal(mainSummary.turns.length, 1);
    assert.equal(mainSummary.turns[0].question, '主任务');
    assert.equal(mainSummary.turns[0].answer, '收到子代理结果并总结。');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('run_command echoing subagent log does not create fake subagentLinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-nofake-'));
  try {
    const dir = join(root, 'conv-obs');
    await mkdir(join(dir, '.system_generated', 'logs'), { recursive: true });
    const tx = join(dir, '.system_generated', 'logs', 'transcript.jsonl');
    await writeFile(
      tx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\n检查日志\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"cat log"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created the following subagent:\n{"conversationId":"121dd23f-ca7a-4a4c-bb02-07e758a39629"}',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const summary = await parseTranscriptFile(tx, { conversationId: 'conv-obs', convDir: dir });
    assert.equal(summary.subagentLinks.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseBranchSeedPrompt and parseTranscriptFile extract clean branch prompt and parent link', async () => {
  const seeded = `[Synapse Branch Context — Branched from conversation \`parent-conv-abc\` at Turn step \`6\`]

### Turn 3 (step 6)
**User:** 原问题
**Assistant:** 原回答

---

**New Branch Request:**
如果改用策略 B 会怎样？`;

  const parsedSeed = parseBranchSeedPrompt(seeded);
  assert.deepEqual(parsedSeed, {
    parentConvId: 'parent-conv-abc',
    anchorStepIndex: 6,
    userPrompt: '如果改用策略 B 会怎样？',
  });
  assert.equal(parseBranchSeedPrompt('普通追问内容'), null);

  const root = await mkdtemp(join(tmpdir(), 'synapse-branch-tx-'));
  try {
    const dir = join(root, 'conv-br');
    await mkdir(join(dir, '.system_generated', 'logs'), { recursive: true });
    const tx = join(dir, '.system_generated', 'logs', 'transcript.jsonl');
    await writeFile(
      tx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: `<USER_REQUEST>\n${seeded}\n</USER_REQUEST>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '策略 B 可以减少耦合。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const summary = await parseTranscriptFile(tx, { conversationId: 'conv-br', convDir: dir });
    assert.equal(summary.title, '如果改用策略 B 会怎样？');
    assert.deepEqual(summary.inferredBranchParent, {
      parentConvId: 'parent-conv-abc',
      anchorStepIndex: 6,
    });
    assert.equal(summary.turns[0].question, '如果改用策略 B 会怎样？');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseTranscriptFile recovers branch title and prompt from transcript_full.jsonl when compact step 0 truncates', async () => {
  const fullSeeded = `[Synapse Branch Context — Branched from conversation \`parent-conv-xyz\` at Turn step \`502\`]

### Anchor Turn 13 (step 502)
**User:** ${'背景上下文 '.repeat(60)}
**Assistant:** ${'详细分析 '.repeat(80)}

---

**New Branch Request:**
分支追问和双击追问有什么区别`;

  const truncatedPrefix = fullSeeded.slice(0, 140);
  const truncatedParsed = parseBranchSeedPrompt(truncatedPrefix);
  assert.deepEqual(truncatedParsed, {
    parentConvId: 'parent-conv-xyz',
    anchorStepIndex: 502,
    userPrompt: '',
  });

  const root = await mkdtemp(join(tmpdir(), 'synapse-branch-full-'));
  try {
    const dir = join(root, 'conv-br-trunc');
    const logsDir = join(dir, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const tx = join(logsDir, 'transcript.jsonl');
    const fullTx = join(logsDir, 'transcript_full.jsonl');

    await writeFile(
      tx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          truncated_fields: ['content'],
          content: `<USER_REQUEST>\n${truncatedPrefix}`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '两者区别如下。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    await writeFile(
      fullTx,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: `<USER_REQUEST>\n${fullSeeded}\n</USER_REQUEST>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '两者区别如下。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const summary = await parseTranscriptFile(tx, { conversationId: 'conv-br-trunc', convDir: dir });
    assert.equal(summary.title, '分支追问和双击追问有什么区别');
    assert.deepEqual(summary.inferredBranchParent, {
      parentConvId: 'parent-conv-xyz',
      anchorStepIndex: 502,
    });
    assert.equal(summary.turns[0].question, '分支追问和双击追问有什么区别');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
