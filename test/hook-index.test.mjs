import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(TEST_DIR, '..', 'scripts', 'hook-index.mjs');

test('hook-index records workspace index and always outputs {} on stdout', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'synapse-hook-'));
  try {
    const payload = {
      conversationId: 'conv-hook-001',
      workspacePaths: ['D:\\Projects\\my-app'],
      cwd: 'D:\\Projects\\my-app',
      modelName: 'gemini-4',
      hookEventName: 'PostInvocation',
      lastUserInput: '<USER_REQUEST>\n实现导航功能\n</USER_REQUEST>',
    };

    const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: dataDir },
    });

    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');

    const indexLine = (await readFile(join(dataDir, 'sessions-index.jsonl'), 'utf8')).trim();
    const parsedLine = JSON.parse(indexLine);
    assert.equal(parsedLine.conversationId, 'conv-hook-001');
    assert.equal(parsedLine.lastUserInputPreview, '实现导航功能');

    const active = JSON.parse(await readFile(join(dataDir, 'active-conversation.json'), 'utf8'));
    assert.equal(active.conversationId, 'conv-hook-001');

    // Malformed stdin must still fail open cleanly.
    const badRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: '{not valid json',
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: dataDir },
    });
    assert.equal(badRes.status, 0);
    assert.equal(badRes.stdout.trim(), '{}');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('hook-index ignores background PostInvocation/Stop loops repeating an already-seen prompt', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'synapse-hook-guard-'));
  try {
    const runHook = (payload) =>
      spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: dataDir },
      });

    // Background conv-B initially ran with prompt B1
    runHook({
      conversationId: 'conv-B',
      workspacePaths: ['D:\\Projects\\other'],
      cwd: 'D:\\Projects\\other',
      hookEventName: 'PreInvocation',
      lastUserInput: '<USER_REQUEST>\nPrompt B1\n</USER_REQUEST>',
    });

    // User switches to foreground conv-A with prompt A1
    runHook({
      conversationId: 'conv-A',
      workspacePaths: ['D:\\Projects\\main'],
      cwd: 'D:\\Projects\\main',
      hookEventName: 'PreInvocation',
      lastUserInput: '<USER_REQUEST>\nPrompt A1\n</USER_REQUEST>',
    });

    // Background conv-B finishes a step later with the same old prompt B1 -> must NOT hijack conv-A
    runHook({
      conversationId: 'conv-B',
      workspacePaths: ['D:\\Projects\\other'],
      cwd: 'D:\\Projects\\other',
      hookEventName: 'PostInvocation',
      lastUserInput: '<USER_REQUEST>\nPrompt B1\n</USER_REQUEST>',
    });
    runHook({
      conversationId: 'conv-B',
      workspacePaths: ['D:\\Projects\\other'],
      cwd: 'D:\\Projects\\other',
      hookEventName: 'Stop',
      lastUserInput: '<USER_REQUEST>\nPrompt B1\n</USER_REQUEST>',
    });

    let active = JSON.parse(await readFile(join(dataDir, 'active-conversation.json'), 'utf8'));
    assert.equal(active.conversationId, 'conv-A');

    // Genuinely new user prompt B2 in conv-B DOES switch active-conversation.json
    runHook({
      conversationId: 'conv-B',
      workspacePaths: ['D:\\Projects\\other'],
      cwd: 'D:\\Projects\\other',
      hookEventName: 'PreInvocation',
      lastUserInput: '<USER_REQUEST>\nPrompt B2\n</USER_REQUEST>',
    });
    active = JSON.parse(await readFile(join(dataDir, 'active-conversation.json'), 'utf8'));
    assert.equal(active.conversationId, 'conv-B');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
