import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateAutonomousConfig } from './autonomous-policy.js';
import { fail } from './errors.js';

// Git executable resolution for this public copy:
//   1. explicit override via DSH_GIT_MANAGER_GIT_PATH
//   2. common Git-for-Windows install locations
//   3. 'git.exe' is never assumed: the plugin fails closed with GIT_NOT_FOUND.
const GIT_PATH_CANDIDATES = [
  process.env.DSH_GIT_MANAGER_GIT_PATH,
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'D:\\Git\\cmd\\git.exe',
].filter((candidate) => typeof candidate === 'string' && candidate.length > 0);

function detectGitPath() {
  const found = GIT_PATH_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  return found ?? GIT_PATH_CANDIDATES[0] ?? 'git.exe';
}

export const DEFAULT_GIT_PATH = detectGitPath();

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

const ALLOWED_KEYS = new Set([
  'enabled',
  'writeEnabled',
  'auditDir',
  'approvalDir',
  'timeoutMs',
  'remoteTimeoutMs',
  'maxOutputBytes',
  'maxDiffBytes',
  'autonomous',
]);

function integer(value, key, min, max, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    fail('INVALID_CONFIG', `${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadRuntimeConfig(rawConfig) {
  const raw = rawConfig === undefined || rawConfig === null ? {} : rawConfig;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('INVALID_CONFIG', 'plugin config must be an object');
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      fail('INVALID_CONFIG', `unsupported config key: ${key}`);
    }
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    fail('INVALID_CONFIG', 'enabled must be a boolean');
  }
  if (raw.writeEnabled !== undefined && typeof raw.writeEnabled !== 'boolean') {
    fail('INVALID_CONFIG', 'writeEnabled must be a boolean');
  }

  const auditDir = raw.auditDir === undefined
    ? path.join(DSH_HOME, 'git-manager', 'audit')
    : path.isAbsolute(raw.auditDir)
      ? path.win32.normalize(raw.auditDir)
      : path.win32.join(DSH_HOME, raw.auditDir);

  const approvalDir = raw.approvalDir === undefined
    ? path.join(DSH_HOME, 'git-manager', 'approvals')
    : path.isAbsolute(raw.approvalDir)
      ? path.win32.normalize(raw.approvalDir)
      : path.win32.join(DSH_HOME, raw.approvalDir);

  return Object.freeze({
    enabled: raw.enabled ?? false,
    writeEnabled: raw.writeEnabled ?? false,
    autonomous: validateAutonomousConfig(raw.autonomous),
    auditDir,
    approvalDir,
    timeoutMs: integer(raw.timeoutMs, 'timeoutMs', 1000, 60000, 15000),
    remoteTimeoutMs: integer(raw.remoteTimeoutMs, 'remoteTimeoutMs', 5000, 120000, 30000),
    maxOutputBytes: integer(raw.maxOutputBytes, 'maxOutputBytes', 65536, 4194304, 1048576),
    maxDiffBytes: integer(raw.maxDiffBytes, 'maxDiffBytes', 1024, 2097152, 262144),
    gitPath: DEFAULT_GIT_PATH,
  });
}
