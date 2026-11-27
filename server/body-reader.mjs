import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import {
  extractSubagentTaskPrompt,
  extractUserPrompt,
  ownString,
  parseBranchSeedPrompt,
  unwrapToolArgValue,
} from './transcript-parser.mjs';

const KiB = 1024;
const MiB = 1024 * KiB;

export const BODY_LIMITS = Object.freeze({
  pageMessages: 20,
  selectors: 40,
  responseBytes: 512 * KiB,
  messageBytes: 128 * KiB,
  textBytes: 64 * KiB,
  thinkingBytes: 16 * KiB,
  toolFieldBytes: 8 * KiB,
  processBytes: 64 * KiB,
  processEntries: 12,
});

export const LOG_LIMITS = Object.freeze({
  lineBytes: 4 * MiB,
  scanBytes: 64 * MiB,
  cacheBytes: 8 * MiB,
  cacheEntries: 6,
  concurrency: 2,
  pendingReads: 16,
});

const TRUNCATED_SUFFIX = '\n——…（内容过长，已按预算截断）';
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * Cap serialized UTF-8 byte length safely without cutting surrogate pairs.
 * @param {string} value
 * @param {number} maxBytes
 * @param {boolean} [alreadyTruncated]
 * @returns {{ text: string, truncated: boolean }}
 */
export function boundedString(value, maxBytes, alreadyTruncated = false) {
  if (typeof value !== 'string') return { text: '', truncated: alreadyTruncated };
  if (value.length === 0) return { text: '', truncated: alreadyTruncated };

  const initialEnd = Math.min(value.length, maxBytes);
  const prefix = value.slice(0, initialEnd);
  if (!alreadyTruncated && initialEnd === value.length && jsonBytes(prefix) <= maxBytes) {
    return { text: ownString(prefix), truncated: false };
  }

  const budget = Math.max(2, maxBytes - jsonBytes(TRUNCATED_SUFFIX));
  let low = 0;
  let high = initialEnd;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }

  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1])) end -= 1;
  return {
    text: ownString(`${value.slice(0, end).trimEnd()}${TRUNCATED_SUFFIX}`),
    truncated: true,
  };
}

function formatToolArgs(args) {
  if (args == null) return null;
  if (typeof args === 'string') return boundedString(args, BODY_LIMITS.toolFieldBytes);
  if (typeof args !== 'object') return boundedString(String(args), BODY_LIMITS.toolFieldBytes);

  const normalized = {};
  for (const [k, v] of Object.entries(args)) {
    normalized[k] = unwrapToolArgValue(v);
  }
  return boundedString(JSON.stringify(normalized, null, 2), BODY_LIMITS.toolFieldBytes);
}

/**
 * Stream-read only the requested step_index records from a JSONL transcript with hard byte guards.
 * @param {string} filePath
 * @param {Set<number>} wantedSteps
 * @param {number} [maxScanBytes]
 * @returns {Promise<Map<number, object>>}
 */
async function readSelectedSteps(filePath, wantedSteps, maxScanBytes = LOG_LIMITS.scanBytes) {
  const result = new Map();
  if (wantedSteps.size === 0) return result;

  const info = await stat(filePath);
  if (info.size === 0) return result;

  let scannedBytes = 0;
  const stream = createReadStream(filePath, {
    encoding: 'utf8',
    end: Math.min(info.size - 1, maxScanBytes - 1),
  });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      scannedBytes += Buffer.byteLength(line, 'utf8') + 1;
      if (scannedBytes > maxScanBytes) break;
      if (Buffer.byteLength(line, 'utf8') > LOG_LIMITS.lineBytes) continue;
      if (!line.trim()) continue;

      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      if (!Number.isSafeInteger(step?.step_index) || !wantedSteps.has(step.step_index)) continue;

      // Immediately copy bounded fields via ownString() so large parsed objects are GC'd.
      const kept = {
        step_index: step.step_index,
        type: ownString(step.type ?? ''),
        source: ownString(step.source ?? ''),
        status: ownString(step.status ?? ''),
        created_at: ownString(step.created_at ?? ''),
        model: ownString(step.model ?? ''),
        truncated_fields: Array.isArray(step.truncated_fields) ? step.truncated_fields.map((f) => ownString(f)) : [],
      };

      if (typeof step.content === 'string') {
        const cap = kept.type === 'GENERIC' ? BODY_LIMITS.toolFieldBytes : BODY_LIMITS.textBytes;
        let rawText = step.content;
        if (kept.type === 'USER_INPUT') {
          const extracted = extractUserPrompt(step.content);
          rawText = parseBranchSeedPrompt(extracted)?.userPrompt || extracted;
        } else if (kept.type === 'SYSTEM_MESSAGE') {
          rawText = extractSubagentTaskPrompt(step.content)?.content ?? step.content;
        }
        const bounded = boundedString(rawText, cap);
        kept.content = bounded.text;
        kept.contentTruncated = bounded.truncated;
      }
      if (typeof step.thinking === 'string') {
        const boundedThinking = boundedString(step.thinking, BODY_LIMITS.thinkingBytes);
        kept.thinking = boundedThinking.text;
        kept.thinkingTruncated = boundedThinking.truncated;
      }
      if (Array.isArray(step.tool_calls)) {
        kept.tool_calls = step.tool_calls.slice(0, BODY_LIMITS.processEntries * 2).map((tc) => {
          const argRes = formatToolArgs(tc?.args);
          return {
            name: ownString(tc?.name ?? ''),
            argsText: argRes ? argRes.text : null,
            argsTruncated: Boolean(argRes?.truncated),
          };
        });
      }

      result.set(step.step_index, kept);
      if (result.size >= wantedSteps.size) {
        rl.close();
        stream.destroy();
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return result;
}

/**
 * Assemble bounded response page keeping total JSON under 512 KiB.
 */
export function buildTurnBodyPage(turns, payloads, cursor, total) {
  const response = { turns: {}, cursor, nextCursor: null, total };
  let size = jsonBytes(response) + 1024;
  let consumed = 0;

  for (const turn of turns) {
    const key = String(turn.stepIndex);
    const payload = payloads[key] ?? {
      question: turn.question,
      answer: turn.answer,
      thinking: turn.thinkingPreview || '',
      truncated: turn.answerTruncated || turn.questionTruncated,
      model: turn.model || '',
      tokens: turn.tokens,
      process: turn.process ?? [],
      previewOnly: true,
    };
    const bytes = jsonBytes(key) + jsonBytes(payload) + 2;
    if (consumed > 0 && size + bytes > BODY_LIMITS.responseBytes) break;
    response.turns[key] = payload;
    size += bytes;
    consumed += 1;
  }

  if (cursor + consumed < total) response.nextCursor = cursor + consumed;
  return response;
}

/**
 * Bounded, concurrency-gated, LRU-cached reader for full Turn bodies and tool call traces.
 */
export class BodyReader {
  constructor(options = {}) {
    this.limits = { ...LOG_LIMITS, ...options };
    this.cache = new Map();
    this.cacheBytes = 0;
    this.inflight = new Map();
    this.activeReads = 0;
    this.waiters = [];
  }

  async acquireSlot() {
    if (this.activeReads + this.waiters.length >= this.limits.pendingReads) {
      throw new Error('并发读取队列已满，请稍后重试');
    }
    if (this.activeReads >= this.limits.concurrency) {
      await new Promise((resolve) => this.waiters.push(resolve));
    } else {
      this.activeReads += 1;
    }
  }

  releaseSlot() {
    const next = this.waiters.shift();
    if (next) next();
    else this.activeReads = Math.max(0, this.activeReads - 1);
  }

  evict(key) {
    const entry = this.cache.get(key);
    if (entry) this.cacheBytes -= entry.bytes;
    this.cache.delete(key);
  }

  /**
   * Hydrate requested turns for a conversation on demand.
   * @param {{
   *   convEntry: { conversationId: string, transcriptPath: string, fullTranscriptPath: string | null, mtimeMs: number, size: number },
   *   summary: { turns: Array<object> },
   *   turnStepIndices?: number[] | null,
   *   cursor?: number,
   *   limit?: number
   * }} params
   */
  async readTurns({ convEntry, summary, turnStepIndices = null, cursor = 0, limit = BODY_LIMITS.pageMessages }) {
    const wantedSet = Array.isArray(turnStepIndices) ? new Set(turnStepIndices) : null;
    const candidates = (summary.turns ?? []).filter(
      (turn) => wantedSet === null || wantedSet.has(turn.stepIndex),
    );
    const boundedLimit = Math.max(1, Math.min(BODY_LIMITS.pageMessages, limit));
    const safeCursor = Math.max(0, cursor);
    const selected = candidates.slice(safeCursor, safeCursor + boundedLimit);

    if (selected.length === 0) {
      return buildTurnBodyPage([], {}, safeCursor, candidates.length);
    }

    const selectorKey = selected.map((t) => t.stepIndex).join(',');
    const cacheKey = JSON.stringify([convEntry.conversationId, convEntry.mtimeMs, convEntry.size, selectorKey]);

    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return buildTurnBodyPage(selected, cached.payloads, safeCursor, candidates.length);
    }

    if (this.inflight.has(cacheKey)) {
      const payloads = await this.inflight.get(cacheKey);
      return buildTurnBodyPage(selected, payloads, safeCursor, candidates.length);
    }

    const task = this.loadPayloads(convEntry, selected, cacheKey).finally(() => {
      this.inflight.delete(cacheKey);
    });
    this.inflight.set(cacheKey, task);
    const payloads = await task;
    return buildTurnBodyPage(selected, payloads, safeCursor, candidates.length);
  }

  async loadPayloads(convEntry, selectedTurns, cacheKey) {
    await this.acquireSlot();
    try {
      const wantedSteps = new Set();
      for (const turn of selectedTurns) {
        wantedSteps.add(turn.stepIndex);
        if (Number.isSafeInteger(turn.answerStepIndex)) wantedSteps.add(turn.answerStepIndex);
        if (Number.isSafeInteger(turn.thinkingStepIndex)) wantedSteps.add(turn.thinkingStepIndex);
        for (const proc of (turn.process ?? []).slice(0, BODY_LIMITS.processEntries)) {
          if (Number.isSafeInteger(proc.callStepIndex)) wantedSteps.add(proc.callStepIndex);
          if (Number.isSafeInteger(proc.resultStepIndex)) wantedSteps.add(proc.resultStepIndex);
        }
      }

      const compactMap = await readSelectedSteps(convEntry.transcriptPath, wantedSteps, this.limits.scanBytes);

      const fullNeeded = new Set();
      for (const [stepIdx, rec] of compactMap) {
        if (Array.isArray(rec.truncated_fields) && rec.truncated_fields.length > 0) {
          fullNeeded.add(stepIdx);
        }
      }
      // Also check if any answer/thinking/question step wasn't fully populated in compact transcript.
      if (convEntry.fullTranscriptPath && fullNeeded.size > 0) {
        const fullMap = await readSelectedSteps(convEntry.fullTranscriptPath, fullNeeded, this.limits.scanBytes);
        for (const [stepIdx, fullStep] of fullMap) {
          compactMap.set(stepIdx, fullStep);
        }
      }

      const payloads = {};
      for (const turn of selectedTurns) {
        const qStep = compactMap.get(turn.stepIndex);
        const aStep = Number.isSafeInteger(turn.answerStepIndex) ? compactMap.get(turn.answerStepIndex) : null;
        const tStep = Number.isSafeInteger(turn.thinkingStepIndex) ? compactMap.get(turn.thinkingStepIndex) : null;

        const questionText = qStep?.content || turn.question;
        const answerText = aStep?.content || turn.answer;
        const thinkingText = tStep?.thinking || turn.thinkingPreview || '';

        const process = [];
        let processBytes = 2;
        const originalProcess = Array.isArray(turn.process) ? turn.process : [];
        const callCursorByStep = new Map();

        for (const proc of originalProcess.slice(0, BODY_LIMITS.processEntries)) {
          let argsText = null;
          let argsTruncated = false;
          if (Number.isSafeInteger(proc.callStepIndex)) {
            const callStep = compactMap.get(proc.callStepIndex);
            const calls = Array.isArray(callStep?.tool_calls) ? callStep.tool_calls : [];
            const offset = callCursorByStep.get(proc.callStepIndex) ?? 0;
            // Find matching tool call starting from offset.
            let matchedCall = null;
            for (let i = offset; i < calls.length; i++) {
              if (calls[i].name === proc.name) {
                matchedCall = calls[i];
                callCursorByStep.set(proc.callStepIndex, i + 1);
                break;
              }
            }
            if (matchedCall) {
              argsText = matchedCall.argsText;
              argsTruncated = matchedCall.argsTruncated;
            }
          }

          let resultText = null;
          let resultTruncated = false;
          if (Number.isSafeInteger(proc.resultStepIndex)) {
            const resStep = compactMap.get(proc.resultStepIndex);
            if (typeof resStep?.content === 'string') {
              const capped = boundedString(resStep.content, BODY_LIMITS.toolFieldBytes, resStep.contentTruncated);
              resultText = capped.text;
              resultTruncated = capped.truncated;
            }
          }

          const entry = {
            index: proc.index,
            name: proc.name,
            status: proc.status,
            arguments: argsText,
            result: resultText,
            truncated: Boolean(proc.truncated || argsTruncated || resultTruncated),
          };
          const entrySize = jsonBytes(entry) + 1;
          if (processBytes + entrySize > BODY_LIMITS.processBytes - 1024) break;
          processBytes += entrySize;
          process.push(entry);
        }

        const omittedProcess = originalProcess.length - process.length;
        payloads[String(turn.stepIndex)] = {
          question: questionText,
          answer: answerText,
          thinking: thinkingText,
          truncated: Boolean(qStep?.contentTruncated || aStep?.contentTruncated || turn.answerTruncated),
          model: turn.model || '',
          tokens: turn.tokens,
          process,
          ...(omittedProcess > 0 || process.some((p) => p.truncated)
            ? { processTruncated: true, omittedProcess }
            : {}),
        };
      }

      const retainedBytes = Buffer.byteLength(cacheKey, 'utf8') * 2 + jsonBytes(payloads) * 2 + 512;
      if (retainedBytes <= this.limits.cacheBytes && this.limits.cacheEntries > 0) {
        while (this.cache.size >= this.limits.cacheEntries || this.cacheBytes + retainedBytes > this.limits.cacheBytes) {
          if (this.cache.size === 0) break;
          this.evict(this.cache.keys().next().value);
        }
        this.cache.set(cacheKey, { payloads, bytes: retainedBytes });
        this.cacheBytes += retainedBytes;
      }

      return payloads;
    } finally {
      this.releaseSlot();
    }
  }
}
