import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SynapseRuntime } from '../server/mcp-server.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(TEST_DIR, '..');
const SERVER_SCRIPT = join(PROJECT_ROOT, 'server', 'mcp-server.mjs');

class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.code}: ${msg.error.message}`));
        else res(msg.result);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
}

test('MCP stdio smoke test: handshake, ui:// resource, tool metadata, graph & branching RPCs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-mcp-smoke-'));
  const brainDir = join(root, 'brain');
  const dataDir = join(root, 'data');

  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-27T06:00:00Z',
        content: '<USER_REQUEST>\n实现可视化会话地图\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T06:00:05Z',
        model: 'gemini-test',
        content: '已经为你规划了模块化架构与按需加载策略。',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  await writeFile(
    join(dataDir, 'sessions-index.jsonl'),
    `${JSON.stringify({ conversationId: convId, workspacePaths: ['D:\\Projects\\synapse-demo'], updatedAt: '2026-11-27T06:00:05Z' })}\n`,
    'utf8',
  );

  const proc = spawn(process.execPath, [SERVER_SCRIPT, '--data-dir', dataDir, '--brain-dir', brainDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrText = '';
  proc.stderr.on('data', (d) => {
    stderrText += d.toString('utf8');
  });

  const client = new StdioMcpClient(proc);

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'synapse-map');
    assert.ok(init.capabilities.resources);
    assert.ok(init.capabilities.tools);

    client.notify('notifications/initialized');
    await client.request('ping');

    const resList = await client.request('resources/list');
    assert.equal(resList.resources[0].uri, 'ui://synapse-map/app.html');
    assert.equal(resList.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await client.request('resources/read', { uri: 'ui://synapse-map/app.html' });
    const html = resRead.contents[0].text;
    assert.ok(html.includes('<title>Synapse Map</title>'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    const toolsList = await client.request('tools/list');
    const openTool = toolsList.tools.find((t) => t.name === 'open_synapse_map');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://synapse-map/app.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
    const appOnlyTool = toolsList.tools.find((t) => t.name === 'synapse_get_turn_bodies');
    assert.deepEqual(appOnlyTool._meta.ui.visibility, ['app']);

    const openResult = await client.request('tools/call', { name: 'open_synapse_map', arguments: {} });
    assert.equal(openResult.structuredContent.threads.length, 1);
    assert.equal(openResult.structuredContent.hostActiveConversationId, convId);
    const etag = openResult.structuredContent.etag;
    assert.ok(etag);

    const etagResult = await client.request('tools/call', {
      name: 'synapse_get_workspace_graph',
      arguments: { workspacePath: 'D:\\Projects\\synapse-demo', ifNoneMatch: etag },
    });
    assert.equal(etagResult.structuredContent.unchanged, true);

    const bodiesResult = await client.request('tools/call', {
      name: 'synapse_get_turn_bodies',
      arguments: { conversationId: convId, turnStepIndices: [0] },
    });
    assert.equal(bodiesResult.structuredContent.turns['0'].answer, '已经为你规划了模块化架构与按需加载策略。');

    const seedResult = await client.request('tools/call', {
      name: 'synapse_prepare_branch_seed',
      arguments: { parentConvId: convId, anchorStepIndex: 0, userPrompt: '换个方案试试' },
    });
    assert.ok(seedResult.structuredContent.composedPrompt.includes('Anchor Turn 1'));
    assert.ok(seedResult.structuredContent.composedPrompt.includes('换个方案试试'));

    const recordResult = await client.request('tools/call', {
      name: 'synapse_record_branch',
      arguments: { parentConvId: convId, anchorStepIndex: 0, childConvId: 'child-conv-999', promptPreview: '换个方案试试' },
    });
    assert.equal(recordResult.structuredContent.logicalBranches.length, 1);

    assert.equal(stderrText, '');
  } finally {
    proc.kill();
    await rm(root, { recursive: true, force: true });
  }
});

test('Read-only sanity check against local Antigravity brain directory (if present)', async () => {
  const localBrain = join(homedir(), '.gemini', 'antigravity', 'brain');
  if (!existsSync(localBrain)) return;

  const dataDir = await mkdtemp(join(tmpdir(), 'synapse-real-check-'));
  try {
    const runtime = new SynapseRuntime({ dataDir, brainDir: localBrain });
    const result = await runtime.openSynapseMap({});
    assert.ok(Array.isArray(result.structuredContent.workspaces));
    assert.ok(Array.isArray(result.structuredContent.threads));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
