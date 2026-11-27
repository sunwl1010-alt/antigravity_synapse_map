import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { normalizeWorkspacePath } from './brain-locator.mjs';

const EXCERPT_CHARS = 280;
const THINKING_EXCERPT_CHARS = 180;
const MAX_TITLE_CHARS = 72;

/** Allocate an independent UTF-8 string copy so V8 does not retain huge JSON lines via slices. */
export const ownString = (value) => Buffer.from(String(value ?? ''), 'utf8').toString('utf8');

/** Create a clean excerpt capped at maxChars. */
export function excerptText(text, maxChars = EXCERPT_CHARS) {
  const normalized = String(text ?? '').trim();
  if (!normalized) return { text: '', length: 0, truncated: false };
  if (normalized.length <= maxChars) {
    return { text: ownString(normalized), length: normalized.length, truncated: false };
  }
  return {
    text: ownString(`${normalized.slice(0, maxChars).trimEnd()}…`),
    length: normalized.length,
    truncated: true,
  };
}

/**
 * Extract pure human prompt from Antigravity's XML-wrapped USER_INPUT content.
 * @param {string} rawContent
 * @returns {string}
 */
export function extractUserPrompt(rawContent) {
  if (typeof rawContent !== 'string' || rawContent.trim() === '') return '';
  const userReqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(rawContent);
  let text = userReqMatch ? userReqMatch[1] : rawContent.replace(/^\s*<USER_REQUEST>\s*/i, '');
  text = text
    .replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|PLAN|SYSTEM_REMINDER|CONVERSATION_SUMMARY)>[\s\S]*?<\/\1>/gi, '')
    .trim();
  return ownString(text);
}

/**
 * Parse a Synapse Branch Context seed prompt so branched child sessions link back
 * to their parent conversation/step and display only the human follow-up question.
 * @param {string} rawPrompt
 * @returns {{ parentConvId: string, anchorStepIndex: number, userPrompt: string } | null}
 */
export function parseBranchSeedPrompt(rawPrompt) {
  const trimmed = String(rawPrompt ?? '').trim();
  if (!trimmed) return null;
  const headerMatch = /^\[Synapse Branch Context\s+[—-]\s+Branched from conversation\s+`?([^\s`\]]+)`?\s+at Turn step\s+`?(\d+)`?\]/i.exec(trimmed);
  if (!headerMatch) return null;

  const parentConvId = headerMatch[1];
  const anchorStepIndex = Number(headerMatch[2]);
  if (!parentConvId || !Number.isSafeInteger(anchorStepIndex)) return null;

  let userPrompt = '';
  const reqMatch = /\*\*New Branch Request:\*\*\s*/i.exec(trimmed);
  if (reqMatch) {
    userPrompt = trimmed.slice(reqMatch.index + reqMatch[0].length).trim();
  } else {
    const hrMatch = /\r?\n---\r?\n/.exec(trimmed);
    if (hrMatch) {
      userPrompt = trimmed.slice(hrMatch.index + hrMatch[0].length).trim();
    }
  }

  return {
    parentConvId: ownString(parentConvId),
    anchorStepIndex,
    userPrompt: ownString(userPrompt),
  };
}

/**
 * Read a single untruncated step's raw content from sibling transcript_full.jsonl when compact transcript.jsonl omitted it.
 * @param {string} transcriptPath
 * @param {number} targetStepIndex
 * @returns {Promise<string | null>}
 */
async function readFullStepContent(transcriptPath, targetStepIndex) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (!existsSync(fullPath)) return null;

  const stream = createReadStream(fullPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.step_index === targetStepIndex) {
          return typeof parsed.content === 'string' ? parsed.content : null;
        }
      } catch {
        // Ignore partial trailing line while Antigravity is writing.
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

/**
 * Extract initial/follow-up task prompt sent to a subagent via SYSTEM_MESSAGE.
 * Ignores system notices (`sender=system`) and returns `{ sender, content }` or `null`.
 * @param {string} rawContent
 * @returns {{ sender: string, content: string } | null}
 */
export function extractSubagentTaskPrompt(rawContent) {
  if (typeof rawContent !== 'string') return null;
  const startMatch = /<SYSTEM_MESSAGE>\s*(?=\[Message\])/i.exec(rawContent);
  if (!startMatch) return null;
  const openEnd = startMatch.index + startMatch[0].length;
  const closeIdx = rawContent.lastIndexOf('</SYSTEM_MESSAGE>');
  if (closeIdx <= openEnd) return null;
  const inner = rawContent.slice(openEnd, closeIdx).trim();
  const senderMatch = /\bsender=([^\s]+)/.exec(inner);
  if (!senderMatch) return null;
  const sender = senderMatch[1];
  if (sender.toLowerCase() === 'system' || sender.includes('/')) return null;
  const contentIdx = inner.indexOf('content=');
  if (contentIdx === -1) return null;
  const text = inner.slice(contentIdx + 'content='.length).trim();
  if (!text) return null;
  return { sender: ownString(sender), content: ownString(text) };
}

/**
 * Extract child conversationId and workspaceUris from an invoke_subagent tool output step.
 * @param {string} content
 * @returns {{ conversationId: string, workspaceUris: string[] } | null}
 */
export function parseSubagentResult(content) {
  if (typeof content !== 'string' || !content.includes('conversationId')) return null;
  const marker = content.indexOf('Created the following subagent:');
  const slice = marker !== -1 ? content.slice(marker) : content;
  const braceStart = slice.indexOf('{');
  if (braceStart !== -1) {
    const jsonCandidate = slice.slice(braceStart);
    const lastBrace = jsonCandidate.lastIndexOf('}');
    if (lastBrace !== -1) {
      try {
        const parsed = JSON.parse(jsonCandidate.slice(0, lastBrace + 1));
        if (typeof parsed?.conversationId === 'string' && parsed.conversationId.trim() !== '') {
          const workspaceUris = Array.isArray(parsed.workspaceUris)
            ? parsed.workspaceUris.filter((u) => typeof u === 'string' && u.trim() !== '')
            : [];
          return {
            conversationId: ownString(parsed.conversationId.trim()),
            workspaceUris: workspaceUris.map((u) => ownString(u)),
          };
        }
      } catch {
        // Fall through to regex extraction for truncated JSON lines.
      }
    }
  }

  const convMatch = /"conversationId"\s*:\s*"([0-9a-zA-Z_-]{8,})"/.exec(slice);
  if (!convMatch) return null;
  const uris = [];
  const uriRegex = /"((?:file:\/\/|\/|[a-zA-Z]:\\)[^"]+)"/g;
  const wsSection = slice.indexOf('"workspaceUris"');
  if (wsSection !== -1) {
    const tail = slice.slice(wsSection);
    let m;
    while ((m = uriRegex.exec(tail)) !== null && uris.length < 4) {
      uris.push(ownString(m[1]));
    }
  }
  return { conversationId: ownString(convMatch[1]), workspaceUris: uris };
}

/**
 * Parse a tool argument field which Antigravity sometimes stores as a JSON-encoded string.
 * @param {unknown} value
 * @returns {string}
 */
export function unwrapToolArgValue(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const unquoted = JSON.parse(trimmed);
      if (typeof unquoted === 'string') return unquoted;
    } catch {
      // Keep raw string.
    }
  }
  return trimmed;
}

const repoRootCache = new Map();

/**
 * Walk upward from a file/dir path (up to 6 levels) looking for a .git folder to identify repository root.
 * @param {string} targetPath
 * @returns {string | null}
 */
function findRepoRootSync(targetPath) {
  const normalized = normalizeWorkspacePath(targetPath);
  if (!normalized) return null;
  if (repoRootCache.has(normalized)) return repoRootCache.get(normalized);

  // Skip internal Antigravity metadata paths.
  if (/[\\/]\.gemini[\\/]/i.test(normalized)) {
    repoRootCache.set(normalized, null);
    return null;
  }

  let current = normalized;
  if (!existsSync(current)) {
    current = dirname(current);
  }
  if (!existsSync(current)) {
    repoRootCache.set(normalized, null);
    return null;
  }

  let found = null;
  for (let depth = 0; depth < 7; depth++) {
    if (existsSync(join(current, '.git'))) {
      found = current;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (repoRootCache.size > 512) repoRootCache.clear();
  repoRootCache.set(normalized, found);
  return found;
}

/**
 * Best-effort workspace inference for legacy conversations captured before hooks ran.
 * @param {Array<object>} steps
 * @param {Array<{ workspaceUris?: string[] }>} subagentLinks
 * @returns {string | null}
 */
export function inferWorkspaceFromSteps(steps, subagentLinks = []) {
  for (const link of subagentLinks) {
    for (const uri of link.workspaceUris ?? []) {
      const normalized = normalizeWorkspacePath(uri);
      if (normalized) return ownString(normalized);
    }
  }

  const counts = new Map();
  const vote = (candidate) => {
    const root = findRepoRootSync(candidate);
    if (!root) return;
    counts.set(root, (counts.get(root) ?? 0) + 1);
  };

  for (const step of steps) {
    if (Array.isArray(step?.tool_calls)) {
      for (const tc of step.tool_calls) {
        const args = tc?.args;
        if (!args || typeof args !== 'object') continue;
        for (const key of ['Path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'Cwd', 'cwd', 'path']) {
          if (args[key] !== undefined) {
            const val = unwrapToolArgValue(args[key]);
            if (val) vote(val);
          }
        }
      }
    }
  }

  let best = null;
  let bestCount = 0;
  for (const [root, count] of counts) {
    if (count > bestCount) {
      best = root;
      bestCount = count;
    }
  }
  return best ? ownString(best) : null;
}

function titleFromPrompt(prompt) {
  const singleLine = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!singleLine) return 'Untitled Conversation';
  return ownString(singleLine.length > MAX_TITLE_CHARS ? `${singleLine.slice(0, MAX_TITLE_CHARS).trimEnd()}…` : singleLine);
}

/**
 * Parse a single Antigravity transcript.jsonl into lightweight Turn summaries, paired tool skeletons,
 * token totals, and native Subagent DAG links.
 * @param {string} transcriptPath
 * @param {{ conversationId?: string, convDir?: string }} [options]
 */
export async function parseTranscriptFile(transcriptPath, options = {}) {
  const info = await stat(transcriptPath);
  const steps = [];

  const rl = createInterface({
    input: createReadStream(transcriptPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line || !line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (Number.isSafeInteger(parsed?.step_index)) {
        steps.push(parsed);
      }
    } catch {
      // Ignore partial trailing line while Antigravity is actively writing.
    }
  }

  const turns = [];
  const subagentLinks = [];
  let currentTurn = null;
  let pendingToolCalls = [];
  let firstUserPrompt = '';
  let lastTimestamp = null;
  let primaryModel = '';
  let hasExplicitUserInput = false;
  let subagentSenderId = null;
  let inferredBranchParent = null;

  const flushTurn = () => {
    if (!currentTurn) return;
    // Mark any leftover unpaired calls as pending (still executing or interrupted).
    for (const pending of pendingToolCalls) {
      currentTurn.process.push({
        index: currentTurn.process.length,
        callStepIndex: pending.callStepIndex,
        resultStepIndex: null,
        name: ownString(pending.name),
        status: 'pending',
        truncated: pending.callTruncated,
      });
    }
    pendingToolCalls = [];
    turns.push(currentTurn);
    currentTurn = null;
  };

  for (const step of steps) {
    if (typeof step.created_at === 'string') lastTimestamp = step.created_at;

    const isUserTurn = step.type === 'USER_INPUT' && (step.source === 'USER_EXPLICIT' || !step.source);
    let turnPrompt = '';
    let isSubagentTask = false;
    if (isUserTurn) {
      turnPrompt = extractUserPrompt(step.content ?? '');
      if (turnPrompt) {
        hasExplicitUserInput = true;
        const branchSeed = parseBranchSeedPrompt(turnPrompt);
        if (branchSeed) {
          inferredBranchParent ??= {
            parentConvId: branchSeed.parentConvId,
            anchorStepIndex: branchSeed.anchorStepIndex,
          };
          if (branchSeed.userPrompt) {
            turnPrompt = branchSeed.userPrompt;
          } else {
            const fullRaw = await readFullStepContent(transcriptPath, step.step_index);
            if (fullRaw) {
              const fullSeed = parseBranchSeedPrompt(extractUserPrompt(fullRaw));
              if (fullSeed?.userPrompt) {
                turnPrompt = fullSeed.userPrompt;
              }
            }
          }
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE' && !hasExplicitUserInput) {
      const subMsg = extractSubagentTaskPrompt(step.content ?? '');
      if (subMsg) {
        turnPrompt = subMsg.content;
        isSubagentTask = true;
        subagentSenderId ??= subMsg.sender;
      }
    }

    if (isUserTurn || isSubagentTask) {
      if (!turnPrompt) continue;
      flushTurn();
      if (!firstUserPrompt) firstUserPrompt = turnPrompt;

      const qExcerpt = excerptText(turnPrompt, EXCERPT_CHARS);
      const truncatedFields = Array.isArray(step.truncated_fields) ? step.truncated_fields : [];
      currentTurn = {
        stepIndex: step.step_index,
        turnIndex: turns.length,
        createdAt: ownString(step.created_at ?? ''),
        question: qExcerpt.text,
        questionLength: qExcerpt.length,
        questionTruncated: qExcerpt.truncated || truncatedFields.includes('content'),
        isSubagentTask,
        answer: '',
        answerLength: 0,
        answerTruncated: false,
        answerStepIndex: null,
        answerFileTruncated: false,
        hasThinking: false,
        thinkingPreview: '',
        thinkingStepIndex: null,
        model: '',
        tokens: { input: 0, cacheRead: 0, output: 0 },
        hasError: false,
        status: 'done',
        process: [],
      };
      continue;
    }

    if (!currentTurn) continue;

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.model === 'string' && step.model) {
        currentTurn.model = ownString(step.model);
        primaryModel = currentTurn.model;
      }
      if (Number.isFinite(step.input_tokens)) currentTurn.tokens.input += step.input_tokens;
      if (Number.isFinite(step.cache_read_tokens)) currentTurn.tokens.cacheRead += step.cache_read_tokens;
      if (Number.isFinite(step.output_tokens)) currentTurn.tokens.output += step.output_tokens;

      const truncatedFields = Array.isArray(step.truncated_fields) ? step.truncated_fields : [];
      if (typeof step.thinking === 'string' && step.thinking.trim() !== '') {
        currentTurn.hasThinking = true;
        currentTurn.thinkingStepIndex = step.step_index;
        currentTurn.thinkingPreview = excerptText(step.thinking, THINKING_EXCERPT_CHARS).text;
      } else if (truncatedFields.includes('thinking')) {
        currentTurn.hasThinking = true;
        currentTurn.thinkingStepIndex = step.step_index;
      }

      if (typeof step.content === 'string' && step.content.trim() !== '') {
        const aExcerpt = excerptText(step.content, EXCERPT_CHARS);
        currentTurn.answer = aExcerpt.text;
        currentTurn.answerLength = aExcerpt.length;
        currentTurn.answerTruncated = aExcerpt.truncated || truncatedFields.includes('content');
        currentTurn.answerStepIndex = step.step_index;
        currentTurn.answerFileTruncated = truncatedFields.includes('content');
      } else if (truncatedFields.includes('content')) {
        currentTurn.answerStepIndex = step.step_index;
        currentTurn.answerTruncated = true;
        currentTurn.answerFileTruncated = true;
      }

      if (step.status === 'ERROR') {
        currentTurn.hasError = true;
        currentTurn.status = 'failed';
      }

      if (Array.isArray(step.tool_calls)) {
        const tcTruncated = truncatedFields.includes('tool_calls');
        for (const tc of step.tool_calls) {
          if (!tc || typeof tc.name !== 'string') continue;
          pendingToolCalls.push({
            callStepIndex: step.step_index,
            name: tc.name,
            args: tc.args,
            callTruncated: tcTruncated,
          });
        }
      }
      continue;
    }

    if (step.type === 'GENERIC' && step.source === 'MODEL') {
      const pending = pendingToolCalls.shift();
      const truncatedFields = Array.isArray(step.truncated_fields) ? step.truncated_fields : [];
      const failed = step.status === 'ERROR';
      if (failed) currentTurn.hasError = true;

      const toolName = pending?.name ?? 'tool_result';
      currentTurn.process.push({
        index: currentTurn.process.length,
        callStepIndex: pending?.callStepIndex ?? null,
        resultStepIndex: step.step_index,
        name: ownString(toolName),
        status: failed ? 'failed' : 'done',
        truncated: Boolean(pending?.callTruncated || truncatedFields.includes('content')),
      });

      if (toolName === 'invoke_subagent') {
        const parsedSub = parseSubagentResult(step.content ?? '');
        if (parsedSub) {
          subagentLinks.push({
            childConversationId: parsedSub.conversationId,
            parentStepIndex: currentTurn.stepIndex,
            role: pending?.args?.Role ? ownString(unwrapToolArgValue(pending.args.Role)) : '',
            typeName: pending?.args?.TypeName ? ownString(unwrapToolArgValue(pending.args.TypeName)) : '',
            workspaceUris: parsedSub.workspaceUris,
          });
        }
      }
      continue;
    }

    if (step.status === 'ERROR') {
      currentTurn.hasError = true;
      currentTurn.status = 'failed';
    }
  }

  flushTurn();

  const lastTurn = turns.at(-1);
  const running = Boolean(lastTurn && !lastTurn.answer && lastTurn.process.some((p) => p.status === 'pending'));
  if (running && lastTurn) lastTurn.status = 'running';

  let swarmMembersCount = 0;
  if (options.convDir) {
    try {
      const swarmRaw = await readFile(join(options.convDir, '.system_generated', 'swarm', 'members.json'), 'utf8');
      const members = JSON.parse(swarmRaw);
      if (members?.members && typeof members.members === 'object') {
        swarmMembersCount = Object.keys(members.members).length;
      }
    } catch {
      // No swarm directory.
    }
  }

  const inferredWorkspace = inferWorkspaceFromSteps(steps, subagentLinks);

  return {
    conversationId: options.conversationId ?? '',
    title: titleFromPrompt(firstUserPrompt),
    model: primaryModel,
    turnCount: turns.length,
    stepCount: steps.length,
    lastTimestamp: ownString(lastTimestamp ?? new Date(info.mtimeMs).toISOString()),
    mtimeMs: info.mtimeMs,
    size: info.size,
    running,
    swarmMembersCount,
    inferredWorkspace,
    inferredBranchParent,
    subagentSenderId,
    subagentLinks,
    turns,
  };
}

/**
 * In-memory mtime/size-keyed cache of parsed transcript summaries.
 */
export class TranscriptIndexCache {
  constructor(maxEntries = 128) {
    this.maxEntries = maxEntries;
    this.cache = new Map();
  }

  /**
   * @param {{ conversationId: string, convDir: string, transcriptPath: string, mtimeMs: number, size: number }} entry
   */
  async get(entry) {
    const existing = this.cache.get(entry.conversationId);
    if (existing && existing.mtimeMs === entry.mtimeMs && existing.size === entry.size) {
      this.cache.delete(entry.conversationId);
      this.cache.set(entry.conversationId, existing);
      return existing.summary;
    }

    const summary = await parseTranscriptFile(entry.transcriptPath, {
      conversationId: entry.conversationId,
      convDir: entry.convDir,
    });
    if (this.cache.size >= this.maxEntries) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(entry.conversationId, {
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      summary,
    });
    return summary;
  }

  clear() {
    this.cache.clear();
  }
}
