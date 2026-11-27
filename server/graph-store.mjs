import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DEFAULT_QUICK_PHRASES = Object.freeze(['展开说明', '举例', '通俗易懂', '对比解释']);
export const DEFAULT_PREFERENCES = Object.freeze({
  zoomSpeed: 'standard',
  wheelBehavior: 'pan',
  sendShortcut: 'modifier-enter',
  readingSize: 'standard',
  layoutDirection: 'vertical',
  allowCardDrag: false,
});

const LOCK_STALE_MS = 60_000;
const SAVE_DEBOUNCE_MS = 400;
const SAVE_RETRY_MS = 1500;
const MAX_POSITIONS = 10_000;
const MAX_QUICK_PHRASES = 12;
const MAX_QUICK_PHRASE_LENGTH = 24;

function defaultState() {
  return {
    version: 1,
    revision: 1,
    cardPositions: {},
    collapsedCardIds: [],
    logicalBranches: [],
    archivedConvIds: [],
    manualWorkspaceOverrides: {},
    quickPhrases: [...DEFAULT_QUICK_PHRASES],
    preferences: { ...DEFAULT_PREFERENCES },
  };
}

function normalizePosition(pos) {
  const x = Number(pos?.x);
  const y = Number(pos?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(Math.max(-20_000, Math.min(50_000, x))),
    y: Math.round(Math.max(-20_000, Math.min(50_000, y))),
  };
}

function normalizePreferences(raw) {
  const next = { ...DEFAULT_PREFERENCES };
  if (raw && typeof raw === 'object') {
    if (['slow', 'standard', 'fast'].includes(raw.zoomSpeed)) next.zoomSpeed = raw.zoomSpeed;
    if (['pan', 'zoom'].includes(raw.wheelBehavior)) next.wheelBehavior = raw.wheelBehavior;
    if (['modifier-enter', 'enter'].includes(raw.sendShortcut)) next.sendShortcut = raw.sendShortcut;
    if (['compact', 'standard', 'relaxed'].includes(raw.readingSize)) next.readingSize = raw.readingSize;
    if (['vertical', 'horizontal'].includes(raw.layoutDirection)) next.layoutDirection = raw.layoutDirection;
    if (typeof raw.allowCardDrag === 'boolean') next.allowCardDrag = raw.allowCardDrag;
  }
  return next;
}

function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
    throw new Error('Unsupported graph-state.json schema version');
  }
  const base = defaultState();
  base.revision = Number.isSafeInteger(parsed.revision) && parsed.revision > 0 ? parsed.revision : 1;

  if (parsed.cardPositions && typeof parsed.cardPositions === 'object') {
    let count = 0;
    for (const [k, v] of Object.entries(parsed.cardPositions)) {
      if (count >= MAX_POSITIONS) break;
      const pos = normalizePosition(v);
      if (pos) {
        base.cardPositions[k] = pos;
        count += 1;
      }
    }
  }
  if (Array.isArray(parsed.collapsedCardIds)) {
    base.collapsedCardIds = [...new Set(parsed.collapsedCardIds.filter((id) => typeof id === 'string' && id))];
  }
  if (Array.isArray(parsed.logicalBranches)) {
    base.logicalBranches = parsed.logicalBranches.filter(
      (b) => b && typeof b.parentConvId === 'string' && Number.isSafeInteger(b.anchorStepIndex) && typeof b.childConvId === 'string',
    );
  }
  if (Array.isArray(parsed.archivedConvIds)) {
    base.archivedConvIds = [...new Set(parsed.archivedConvIds.filter((id) => typeof id === 'string' && id))];
  }
  if (parsed.manualWorkspaceOverrides && typeof parsed.manualWorkspaceOverrides === 'object') {
    for (const [k, v] of Object.entries(parsed.manualWorkspaceOverrides)) {
      if (typeof k === 'string' && typeof v === 'string' && v.trim()) {
        base.manualWorkspaceOverrides[k] = v.trim();
      }
    }
  }
  if (Array.isArray(parsed.quickPhrases)) {
    const cleaned = parsed.quickPhrases
      .filter((p) => typeof p === 'string')
      .map((p) => p.trim().slice(0, MAX_QUICK_PHRASE_LENGTH))
      .filter(Boolean);
    if (cleaned.length > 0) base.quickPhrases = [...new Set(cleaned)].slice(0, MAX_QUICK_PHRASES);
  }
  base.preferences = normalizePreferences(parsed.preferences);
  return base;
}

/**
 * Atomic, cross-process locked JSON store for Synapse Map UI metadata and logical branches.
 */
export class GraphStore {
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new Error('synapse-map: dataDir must be a non-empty path');
    }
    this.dataDir = dataDir.trim();
    this.stateFile = join(this.dataDir, 'graph-state.json');
    this.indexFile = join(this.dataDir, 'sessions-index.jsonl');
    this.activeFile = join(this.dataDir, 'active-conversation.json');

    this.state = undefined;
    this.serial = Promise.resolve();
    this.ready = this.load();
    this.lockOwner = null;
    this.dirty = false;
    this.flushTimer = null;
    this.retryTimer = null;
  }

  async load() {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      this.state = normalizeState(JSON.parse(raw));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Keep corrupt file backed up instead of silently destroying user layout.
        await copyFile(this.stateFile, `${this.stateFile}.corrupt-${Date.now()}.bak`).catch(() => {});
        throw new Error(`synapse-map: cannot read ${this.stateFile}: ${error.message}`);
      }
      this.state = defaultState();
      await this.save();
    }
  }

  async getState() {
    await this.ready;
    return structuredClone(this.state);
  }

  /**
   * Read Hook-populated sessions-index.jsonl and active-conversation.json.
   */
  async readHookIndex() {
    const byConvId = new Map();
    let indexMtimeMs = 0;
    try {
      const info = await stat(this.indexFile);
      indexMtimeMs = info.mtimeMs;
      const content = await readFile(this.indexFile, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          if (typeof item?.conversationId !== 'string' || !item.conversationId) continue;
          const prev = byConvId.get(item.conversationId) ?? {};
          const workspacePaths = Array.isArray(item.workspacePaths) && item.workspacePaths.length > 0
            ? item.workspacePaths
            : prev.workspacePaths ?? [];
          byConvId.set(item.conversationId, {
            conversationId: item.conversationId,
            workspacePaths,
            cwd: item.cwd || prev.cwd || '',
            modelName: item.modelName || prev.modelName || '',
            updatedAt: item.updatedAt || prev.updatedAt || '',
            lastUserInputPreview: item.lastUserInputPreview || prev.lastUserInputPreview || '',
          });
        } catch {
          // Ignore malformed line.
        }
      }
    } catch {
      // Hook index may not exist yet before first conversation hook triggers.
    }

    let active = null;
    try {
      active = JSON.parse(await readFile(this.activeFile, 'utf8'));
    } catch {
      // Optional.
    }

    return { byConvId, indexMtimeMs, active };
  }

  async mutate(action, { deferred = false } = {}) {
    await this.ready;
    const task = this.serial.then(async () => {
      const changed = await action(this.state);
      if (changed) {
        this.state.revision = (this.state.revision || 0) + 1;
        if (deferred) this.markDirty();
        else await this.save();
      }
      return structuredClone(this.state);
    });
    this.serial = task.catch(() => undefined);
    return task;
  }

  async applyUiMutation(mutation) {
    const deferred = Boolean(mutation?.deferred);
    return this.mutate((state) => {
      let changed = false;

      if (mutation?.cardPositions && typeof mutation.cardPositions === 'object') {
        for (const [cardId, pos] of Object.entries(mutation.cardPositions)) {
          if (pos === null) {
            if (Object.hasOwn(state.cardPositions, cardId)) {
              delete state.cardPositions[cardId];
              changed = true;
            }
            continue;
          }
          const norm = normalizePosition(pos);
          if (norm) {
            const prev = state.cardPositions[cardId];
            if (!prev || prev.x !== norm.x || prev.y !== norm.y) {
              state.cardPositions[cardId] = norm;
              changed = true;
            }
          }
        }
      }

      if (mutation?.resetPositions === true) {
        if (Object.keys(state.cardPositions).length > 0) {
          state.cardPositions = {};
          changed = true;
        }
      }

      if (Array.isArray(mutation?.collapsedCardIds)) {
        const next = [...new Set(mutation.collapsedCardIds.filter((id) => typeof id === 'string' && id))];
        if (JSON.stringify(next) !== JSON.stringify(state.collapsedCardIds)) {
          state.collapsedCardIds = next;
          changed = true;
        }
      }

      if (typeof mutation?.archiveConvId === 'string' && mutation.archiveConvId) {
        if (!state.archivedConvIds.includes(mutation.archiveConvId)) {
          state.archivedConvIds.push(mutation.archiveConvId);
          changed = true;
        }
      }

      if (typeof mutation?.unarchiveConvId === 'string' && mutation.unarchiveConvId) {
        const next = state.archivedConvIds.filter((id) => id !== mutation.unarchiveConvId);
        if (next.length !== state.archivedConvIds.length) {
          state.archivedConvIds = next;
          changed = true;
        }
      }

      if (mutation?.manualWorkspace && typeof mutation.manualWorkspace.conversationId === 'string') {
        const { conversationId, workspacePath } = mutation.manualWorkspace;
        if (!workspacePath) {
          if (Object.hasOwn(state.manualWorkspaceOverrides, conversationId)) {
            delete state.manualWorkspaceOverrides[conversationId];
            changed = true;
          }
        } else if (state.manualWorkspaceOverrides[conversationId] !== workspacePath) {
          state.manualWorkspaceOverrides[conversationId] = String(workspacePath);
          changed = true;
        }
      }

      if (Array.isArray(mutation?.quickPhrases)) {
        const next = [...new Set(
          mutation.quickPhrases
            .filter((p) => typeof p === 'string')
            .map((p) => p.trim().slice(0, MAX_QUICK_PHRASE_LENGTH))
            .filter(Boolean),
        )].slice(0, MAX_QUICK_PHRASES);
        if (next.length > 0 && JSON.stringify(next) !== JSON.stringify(state.quickPhrases)) {
          state.quickPhrases = next;
          changed = true;
        }
      }

      if (mutation?.preferences && typeof mutation.preferences === 'object') {
        const next = normalizePreferences({ ...state.preferences, ...mutation.preferences });
        if (JSON.stringify(next) !== JSON.stringify(state.preferences)) {
          state.preferences = next;
          changed = true;
        }
      }

      return changed;
    }, { deferred });
  }

  async recordBranch({ parentConvId, anchorStepIndex, childConvId, promptPreview = '' }) {
    if (typeof parentConvId !== 'string' || !parentConvId || !Number.isSafeInteger(anchorStepIndex) || typeof childConvId !== 'string' || !childConvId) {
      throw new Error('Invalid branch parameters');
    }
    return this.mutate((state) => {
      const exists = state.logicalBranches.some(
        (b) => b.parentConvId === parentConvId && b.anchorStepIndex === anchorStepIndex && b.childConvId === childConvId,
      );
      if (exists) return false;
      state.logicalBranches.push({
        id: randomUUID(),
        parentConvId,
        anchorStepIndex,
        childConvId,
        promptPreview: String(promptPreview).slice(0, 120),
        createdAt: new Date().toISOString(),
      });
      return true;
    });
  }

  markDirty() {
    this.dirty = true;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  flush() {
    if (!this.dirty) return Promise.resolve();
    this.dirty = false;
    const task = this.serial.then(() => this.save());
    this.serial = task.catch(() => {
      this.dirty = true;
      this.scheduleRetry();
    });
    return task;
  }

  scheduleRetry() {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush().catch(() => {});
    }, SAVE_RETRY_MS);
    this.retryTimer.unref?.();
  }

  async save() {
    await mkdir(dirname(this.stateFile), { recursive: true });
    if (!(await this.acquireLock())) {
      this.dirty = true;
      this.scheduleRetry();
      const error = new Error(`synapse-map: ${this.stateFile} is locked by another process`);
      error.code = 'SYNAPSE_STORE_LOCKED';
      throw error;
    }
    try {
      const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      await renameWithRetry(tmp, this.stateFile);
    } finally {
      await this.releaseLock();
    }
  }

  async acquireLock() {
    const lockFile = `${this.stateFile}.lock`;
    const owner = `${process.pid}:${randomUUID()}`;
    if (await tryWriteExclusive(lockFile, owner)) {
      this.lockOwner = owner;
      return true;
    }
    if (await isLockStale(lockFile)) {
      await unlink(lockFile).catch(() => {});
      if (await tryWriteExclusive(lockFile, owner)) {
        this.lockOwner = owner;
        return true;
      }
    }
    return false;
  }

  async releaseLock() {
    const owner = this.lockOwner;
    this.lockOwner = null;
    if (!owner) return;
    const lockFile = `${this.stateFile}.lock`;
    try {
      const content = await readFile(lockFile, 'utf8');
      if (content.trim() === owner) await unlink(lockFile);
    } catch {
      // Lock already removed.
    }
  }
}

async function renameWithRetry(src, dest, retries = 4) {
  for (let i = 0; i <= retries; i++) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      if (i === retries || (error?.code !== 'EPERM' && error?.code !== 'EBUSY')) throw error;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
}

async function tryWriteExclusive(file, owner) {
  try {
    await writeFile(file, `${owner}\n`, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

async function isLockStale(lockFile) {
  try {
    const [content, info] = await Promise.all([readFile(lockFile, 'utf8'), stat(lockFile)]);
    const tooOld = Date.now() - info.mtimeMs > LOCK_STALE_MS;
    const pid = Number.parseInt(content, 10);
    if (!Number.isInteger(pid)) return tooOld;
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return tooOld;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}
