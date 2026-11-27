import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_PREVIEW_CHARS = 200;

function extractPreview(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return '';
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const text = (match ? match[1] : raw)
    .replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|PLAN|SYSTEM_REMINDER)>[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_PREVIEW_CHARS ? `${text.slice(0, MAX_PREVIEW_CHARS)}...` : text;
}

function resolveDataDir() {
  const envDir = process.env.PLUGIN_DATA || process.env.SYNAPSE_DATA_DIR;
  if (typeof envDir === 'string' && envDir.trim() !== '') return envDir.trim();
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'synapse-map');
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}\n');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write('{}\n');
      return;
    }

    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
    if (!conversationId) {
      process.stdout.write('{}\n');
      return;
    }

    const dataDir = resolveDataDir();
    await mkdir(dataDir, { recursive: true });

    const workspacePaths = Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim() !== '')
      : [];
    const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() !== '' ? payload.cwd.trim() : '';
    const updatedAt = new Date().toISOString();

    const record = {
      conversationId,
      workspacePaths,
      cwd,
      transcriptPath: typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '',
      artifactDirectoryPath: typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath : '',
      modelName: typeof payload.modelName === 'string' ? payload.modelName : '',
      hookEventName: typeof payload.hookEventName === 'string' ? payload.hookEventName : '',
      lastUserInputPreview: extractPreview(payload.lastUserInput),
      updatedAt,
    };

    await appendFile(join(dataDir, 'sessions-index.jsonl'), `${JSON.stringify(record)}\n`, 'utf8');

    const activeFile = join(dataDir, 'active-conversation.json');
    let prevActive = null;
    try {
      prevActive = JSON.parse(await readFile(activeFile, 'utf8'));
    } catch {
      // Missing or malformed active-conversation.json; treat as fresh state.
    }

    const prevPrompts =
      prevActive?.lastPrompts && typeof prevActive.lastPrompts === 'object' && !Array.isArray(prevActive.lastPrompts)
        ? prevActive.lastPrompts
        : {};
    const preview = record.lastUserInputPreview;
    const shouldActivate =
      !prevActive?.conversationId ||
      prevActive.conversationId === conversationId ||
      record.hookEventName === 'SessionStart' ||
      (Boolean(preview) && preview !== (prevPrompts[conversationId] ?? ''));

    const promptEntries = Object.entries(prevPrompts).filter(
      ([k, v]) => k && k !== conversationId && typeof v === 'string',
    );
    if (preview) {
      promptEntries.push([conversationId, preview]);
    } else if (typeof prevPrompts[conversationId] === 'string') {
      promptEntries.push([conversationId, prevPrompts[conversationId]]);
    }
    const nextLastPrompts = Object.fromEntries(promptEntries.slice(-32));

    if (shouldActivate || nextLastPrompts[conversationId] !== prevPrompts[conversationId]) {
      const nextActive = shouldActivate
        ? {
            conversationId,
            workspacePaths,
            cwd,
            updatedAt,
            lastPrompts: nextLastPrompts,
          }
        : {
            ...prevActive,
            lastPrompts: nextLastPrompts,
          };
      const tmpFile = `${activeFile}.${process.pid}.tmp`;
      await writeFile(tmpFile, `${JSON.stringify(nextActive)}\n`, 'utf8');
      await rename(tmpFile, activeFile);
    }
  } catch {
    // Hooks must fail open and never block Antigravity's agent loop.
  }
  process.stdout.write('{}\n');
}

await main();
