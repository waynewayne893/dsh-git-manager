import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.js';
import { safeAuditKey } from './policy.js';

export const GENESIS_HASH = '0'.repeat(64);

const SENSITIVE_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'github_token',
  'password',
  'passwd',
  'secret',
  'client_secret',
  'cookie',
  'authorization',
  'credential',
  'credentials',
  'pat',
  'privatekey',
  'private_key',
  'api_key',
  'apikey',
]);

function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/-/g, '_');
  return SENSITIVE_KEYS.has(normalized)
    || normalized.startsWith('credential')
    || normalized.endsWith('_token')
    || normalized.endsWith('_secret')
    || normalized.endsWith('_password');
}

export function redactText(value) {
  let text = String(value);
  text = text.replace(/https?:\/\/([^/\s:@]+):([^/\s@]+)@/gi, 'https://[REDACTED]@');
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  text = text.replace(/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  return text;
}

export function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactText(value).slice(0, 4096);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (depth >= 6) return '[MAX_DEPTH]';
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  }
  const result = {};
  for (const key of Object.keys(value).slice(0, 50)) {
    if (isSensitiveKey(key)) {
      result[key] = '[REDACTED]';
    } else if (value[key] !== undefined) {
      result[key] = redactValue(value[key], depth + 1);
    }
  }
  return result;
}

export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function verifyChain(entries) {
  let previous = GENESIS_HASH;
  let expectedSeq = 1;
  for (const entry of entries) {
    if (entry.seq !== expectedSeq) return { seq: expectedSeq, reason: 'SEQ_MISMATCH' };
    if (entry.prevHash !== previous) return { seq: entry.seq, reason: 'PREV_HASH_MISMATCH' };
    const { hash, ...unsigned } = entry;
    if (sha256(stableStringify(unsigned)) !== hash) return { seq: entry.seq, reason: 'HASH_MISMATCH' };
    previous = hash;
    expectedSeq += 1;
  }
  return null;
}

async function readJsonLines(file) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      fail('AUDIT_CORRUPT', 'audit log contains invalid JSON');
    }
  }
  return entries;
}

async function readLastRecord(file) {
  const entries = await readJsonLines(file);
  if (entries.length === 0) return null;
  const last = entries[entries.length - 1];
  if (!Number.isInteger(last.seq) || typeof last.hash !== 'string') {
    fail('AUDIT_CORRUPT', 'audit log has an invalid tail record');
  }
  return last;
}

export class AuditLog {
  constructor({ dir, now = () => new Date() }) {
    if (typeof dir !== 'string' || !path.win32.isAbsolute(dir)) {
      fail('INVALID_AUDIT_DIR', 'auditDir must be an absolute path');
    }
    this.dir = path.win32.normalize(dir);
    this.now = now;
    this.queue = Promise.resolve();
    this.lastByFile = new Map();
  }

  fileFor(projectId, date = this.now()) {
    return path.win32.join(
      this.dir,
      safeAuditKey(projectId),
      `${date.toISOString().slice(0, 7)}.jsonl`,
    );
  }

  append(projectId, record) {
    const operation = this.queue.then(() => this.#append(projectId, record));
    this.queue = operation.catch(() => {});
    return operation;
  }

  async #append(projectId, record) {
    const date = this.now();
    const file = this.fileFor(projectId, date);
    const dir = path.win32.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true });

    let state = this.lastByFile.get(file);
    if (!state) {
      const last = await readLastRecord(file);
      state = last
        ? { seq: last.seq, hash: last.hash }
        : { seq: 0, hash: GENESIS_HASH };
      this.lastByFile.set(file, state);
    }

    const payload = redactValue({
      ...record,
      projectId: safeAuditKey(projectId),
      ts: record?.ts ?? date.toISOString(),
    });
    delete payload.seq;
    delete payload.prevHash;
    delete payload.hash;

    const base = {
      seq: state.seq + 1,
      prevHash: state.hash,
      ...payload,
    };
    const hash = sha256(stableStringify(base));
    const entry = { ...base, hash };
    try {
      await fs.promises.appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flag: 'a' });
    } catch {
      fail('AUDIT_FAILED', 'failed to append the audit record');
    }
    state.seq = entry.seq;
    state.hash = entry.hash;
    this.lastByFile.set(file, state);
    return entry;
  }

  async #files(projectId) {
    const result = [];
    if (projectId !== undefined && projectId !== null) {
      const dir = path.win32.join(this.dir, safeAuditKey(projectId));
      let names;
      try {
        names = await fs.promises.readdir(dir);
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
      for (const name of names) {
        if (name.endsWith('.jsonl')) result.push(path.win32.join(dir, name));
      }
      return result.sort();
    }

    let entries;
    try {
      entries = await fs.promises.readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.win32.join(this.dir, entry.name);
      const names = await fs.promises.readdir(dir);
      for (const name of names) {
        if (name.endsWith('.jsonl')) result.push(path.win32.join(dir, name));
      }
    }
    return result.sort();
  }

  async query({ projectId, limit = 100, since } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      fail('INVALID_ARGUMENT', 'limit must be an integer between 1 and 500');
    }

    let sinceMs = null;
    if (since !== undefined) {
      const parsed = Date.parse(since);
      if (!Number.isFinite(parsed)) fail('INVALID_ARGUMENT', 'since must be an ISO date-time');
      sinceMs = parsed;
    }

    const files = await this.#files(projectId);
    const all = [];
    const brokenAt = [];

    for (const file of files) {
      const entries = await readJsonLines(file);
      const broken = verifyChain(entries);
      if (broken) {
        brokenAt.push({
          file: path.win32.relative(this.dir, file).replace(/\\/g, '/'),
          seq: broken.seq,
          reason: broken.reason,
        });
      }
      for (const entry of entries) {
        if (sinceMs !== null) {
          const time = Date.parse(entry.ts);
          if (!Number.isFinite(time) || time < sinceMs) continue;
        }
        all.push(entry);
      }
    }

    all.sort((left, right) => {
      const time = String(left.ts).localeCompare(String(right.ts));
      return time !== 0 ? time : left.seq - right.seq;
    });

    return {
      entries: all.slice(-limit),
      chainOk: brokenAt.length === 0,
      brokenAt,
      files: files.map((file) => path.win32.relative(this.dir, file).replace(/\\/g, '/')),
      totalMatched: all.length,
      readOnly: true,
    };
  }
}

export function createAuditLog(options) {
  return new AuditLog(options);
}
