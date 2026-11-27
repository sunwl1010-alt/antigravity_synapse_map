import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONVERSATION_ID_RE = /^[0-9a-zA-Z_-]{8,}$/;

/**
 * Convert file:// URIs or raw paths into normalized OS paths.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if (text.startsWith('file://')) {
    try {
      text = fileURLToPath(text);
    } catch {
      return '';
    }
  }
  // On Windows strip trailing backslashes except drive roots (e.g. C:\)
  const resolved = resolve(text);
  if (/^[a-zA-Z]:\\$/.test(resolved) || resolved === '/') return resolved;
  return resolved.replace(/[\\/]+$/, '');
}

/**
 * Derive a short display title for a workspace path.
 * @param {string} workspacePath
 * @returns {string}
 */
export function workspaceDisplayTitle(workspacePath) {
  if (!workspacePath || workspacePath === '__ungrouped__') return '未分组 / 历史会话';
  const normalized = normalizeWorkspacePath(workspacePath);
  const name = basename(normalized);
  return name || normalized;
}

/**
 * Discover Antigravity brain directories.
 * Priority: explicit brainDir / env SYNAPSE_BRAIN_DIR -> sibling brain of dataDir -> standard ~/.gemini/<product>/brain dirs.
 * @param {{ brainDir?: string, dataDir?: string }} [options]
 * @returns {string[]}
 */
export function resolveBrainDirs(options = {}) {
  const explicit = options.brainDir || process.env.SYNAPSE_BRAIN_DIR;
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return [resolve(explicit.trim())];
  }

  const dirs = [];
  const seen = new Set();
  const addIfExists = (candidate) => {
    if (!candidate) return;
    const normalized = resolve(candidate);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    if (existsSync(normalized)) {
      seen.add(key);
      dirs.push(normalized);
    }
  };

  if (typeof options.dataDir === 'string' && options.dataDir.trim() !== '') {
    let cur = resolve(options.dataDir);
    for (let depth = 0; depth < 6; depth++) {
      const parent = dirname(cur);
      if (basename(cur) === 'plugin_data' || basename(cur) === 'plugins' || basename(cur) === 'sidecar_data') {
        addIfExists(join(parent, 'brain'));
      }
      if (parent === cur) break;
      cur = parent;
    }
  }

  const geminiRoot = join(homedir(), '.gemini');
  for (const product of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    addIfExists(join(geminiRoot, product, 'brain'));
  }
  return dirs;
}

/**
 * List all conversation directories containing transcript logs across resolved brain directories.
 * @param {string[]} brainDirs
 * @returns {Promise<Array<{
 *   conversationId: string,
 *   convDir: string,
 *   brainDir: string,
 *   transcriptPath: string,
 *   fullTranscriptPath: string | null,
 *   mtimeMs: number,
 *   size: number
 * }>>}
 */
export async function listBrainConversations(brainDirs) {
  const results = [];
  const seen = new Set();

  for (const brainDir of brainDirs) {
    let entries;
    try {
      entries = await readdir(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !CONVERSATION_ID_RE.test(entry.name)) continue;
      if (seen.has(entry.name)) continue;

      const convDir = join(brainDir, entry.name);
      const logsDir = join(convDir, '.system_generated', 'logs');
      const compactPath = join(logsDir, 'transcript.jsonl');
      const fullPath = join(logsDir, 'transcript_full.jsonl');

      let compactStat = null;
      let fullStat = null;
      try {
        compactStat = await stat(compactPath);
      } catch {
        // Check full transcript if compact is missing.
      }
      try {
        fullStat = await stat(fullPath);
      } catch {
        // Optional full log.
      }

      if (!compactStat && !fullStat) continue;
      seen.add(entry.name);
      results.push({
        conversationId: entry.name,
        convDir,
        brainDir,
        transcriptPath: compactStat ? compactPath : fullPath,
        fullTranscriptPath: fullStat ? fullPath : null,
        mtimeMs: Math.max(compactStat?.mtimeMs ?? 0, fullStat?.mtimeMs ?? 0),
        size: compactStat ? compactStat.size : fullStat.size,
      });
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Find one conversation directory by ID.
 * @param {string[]} brainDirs
 * @param {string} conversationId
 * @returns {Promise<{
 *   conversationId: string,
 *   convDir: string,
 *   brainDir: string,
 *   transcriptPath: string,
 *   fullTranscriptPath: string | null,
 *   mtimeMs: number,
 *   size: number
 * } | null>}
 */
export async function findConversationDir(brainDirs, conversationId) {
  if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) return null;
  for (const brainDir of brainDirs) {
    const convDir = join(brainDir, conversationId);
    const logsDir = join(convDir, '.system_generated', 'logs');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const fullPath = join(logsDir, 'transcript_full.jsonl');

    let compactStat = null;
    let fullStat = null;
    try {
      compactStat = await stat(compactPath);
    } catch {
      // missing
    }
    try {
      fullStat = await stat(fullPath);
    } catch {
      // missing
    }
    if (compactStat || fullStat) {
      return {
        conversationId,
        convDir,
        brainDir,
        transcriptPath: compactStat ? compactPath : fullPath,
        fullTranscriptPath: fullStat ? fullPath : null,
        mtimeMs: Math.max(compactStat?.mtimeMs ?? 0, fullStat?.mtimeMs ?? 0),
        size: compactStat ? compactStat.size : fullStat.size,
      };
    }
  }
  return null;
}

/**
 * List top-level Markdown artifact files in a conversation directory.
 * @param {string} convDir
 * @returns {Promise<Array<{ name: string, path: string, uri: string, size: number, mtimeMs: number }>>}
 */
export async function listConversationArtifacts(convDir) {
  let entries;
  try {
    entries = await readdir(convDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const artifacts = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    if (!/\.(md|markdown|txt)$/i.test(entry.name)) continue;
    const fullPath = join(convDir, entry.name);
    try {
      const info = await stat(fullPath);
      artifacts.push({
        name: entry.name,
        path: fullPath,
        uri: pathToFileURL(fullPath).href,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    } catch {
      // Skip unreadable file.
    }
  }

  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return artifacts;
}
