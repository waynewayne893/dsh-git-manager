import path from 'node:path';
import { fail } from './errors.js';
import { isProtectedBranch } from './policy.js';
import { PROJECT_IDS } from './project-registry.js';

const DEFAULT_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES_LIMIT = 100 * 1024 * 1024;
const DEFAULT_MAX_FILES = 100;
const MAX_FILES_LIMIT = 100;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f]/;

const AUTONOMOUS_KEYS = new Set([
  'enabled',
  'requireUpstreamInSync',
  'secretScan',
  'commitTrailer',
  'maxTotalBytes',
  'projects',
]);

const PROJECT_KEYS = new Set(['branches', 'pathPrefixes', 'maxFiles']);

export const AUTONOMOUS_DEFAULTS = Object.freeze({
  enabled: false,
  requireUpstreamInSync: true,
  secretScan: true,
  commitTrailer: true,
  maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
  projects: Object.freeze({}),
});

function configFail(message) {
  fail('INVALID_CONFIG', message);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function booleanOption(raw, key, fallback) {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') configFail(`autonomous.${key} must be a boolean`);
  return value;
}

function integerOption(raw, key, min, max, fallback) {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    configFail(`autonomous.${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function normalizeBranchName(value, projectId) {
  if (typeof value !== 'string' || value.length === 0 || !BRANCH_NAME_RE.test(value)) {
    configFail(`autonomous.projects.${projectId}.branches must match ${BRANCH_NAME_RE.source}`);
  }
  if (
    value.startsWith('/')
    || value.endsWith('/')
    || value.includes('//')
    || value.includes('..')
    || value.endsWith('.lock')
  ) {
    configFail(`autonomous.projects.${projectId}.branches contains an unsafe branch name`);
  }
  if (isProtectedBranch(value)) {
    configFail(`autonomous.projects.${projectId}.branches must not contain protected branches`);
  }
  return value;
}

function normalizePathPrefix(value, projectId) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    configFail(`autonomous.projects.${projectId}.pathPrefixes entries must be 1-1024 character strings`);
  }
  if (UNSAFE_CHARS_RE.test(value)) {
    configFail(`autonomous.projects.${projectId}.pathPrefixes entries must not contain control characters`);
  }
  const normalized = value.replaceAll('\\', '/');
  if (
    path.posix.isAbsolute(normalized)
    || path.win32.isAbsolute(value)
    || WINDOWS_DRIVE_RE.test(value)
  ) {
    configFail(`autonomous.projects.${projectId}.pathPrefixes entries must be repository-relative`);
  }
  const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      configFail(`autonomous.projects.${projectId}.pathPrefixes entries must not contain empty, . or .. segments`);
    }
    if (segment.toLowerCase() === '.git') {
      configFail(`autonomous.projects.${projectId}.pathPrefixes entries must not contain .git segments`);
    }
  }
  return normalized;
}

function normalizeStringArray(raw, key, projectId, { min, max, normalize, label }) {
  const value = raw[key];
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    configFail(`autonomous.projects.${projectId}.${label} must contain ${min}-${max} entries`);
  }
  const result = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      configFail(`autonomous.projects.${projectId}.${label} must contain non-empty strings`);
    }
    const normalized = normalize(item, projectId);
    if (seen.has(normalized)) {
      configFail(`autonomous.projects.${projectId}.${label} must not contain duplicates`);
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function normalizeProjectConfig(projectId, raw) {
  if (projectId === 'example-paper') {
    configFail('autonomous writes are forbidden for example-paper');
  }
  if (!PROJECT_IDS.includes(projectId)) {
    configFail(`autonomous.projects contains an unknown project id: ${projectId}`);
  }
  if (!isPlainObject(raw)) {
    configFail(`autonomous.projects.${projectId} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!PROJECT_KEYS.has(key)) {
      configFail(`unsupported autonomous.projects.${projectId} key: ${key}`);
    }
  }
  if (raw.branches === undefined) {
    configFail(`autonomous.projects.${projectId}.branches is required`);
  }

  const branches = normalizeStringArray(raw, 'branches', projectId, {
    min: 1,
    max: 200,
    label: 'branches',
    normalize: normalizeBranchName,
  });
  const pathPrefixes = raw.pathPrefixes === undefined
    ? null
    : Object.freeze(normalizeStringArray(raw, 'pathPrefixes', projectId, {
      min: 1,
      max: 50,
      label: 'pathPrefixes',
      normalize: normalizePathPrefix,
    }));
  const maxFiles = integerOption(raw, 'maxFiles', 1, MAX_FILES_LIMIT, DEFAULT_MAX_FILES);

  return Object.freeze({
    branches: Object.freeze(branches),
    pathPrefixes,
    maxFiles,
  });
}

export function validateAutonomousConfig(raw) {
  if (raw === undefined || raw === null) return AUTONOMOUS_DEFAULTS;
  if (!isPlainObject(raw)) configFail('autonomous must be an object');
  for (const key of Object.keys(raw)) {
    if (!AUTONOMOUS_KEYS.has(key)) configFail(`unsupported autonomous config key: ${key}`);
  }

  const enabled = booleanOption(raw, 'enabled', false);
  const requireUpstreamInSync = booleanOption(raw, 'requireUpstreamInSync', true);
  const secretScan = booleanOption(raw, 'secretScan', true);
  const commitTrailer = booleanOption(raw, 'commitTrailer', true);
  const maxTotalBytes = integerOption(
    raw,
    'maxTotalBytes',
    1024,
    MAX_TOTAL_BYTES_LIMIT,
    DEFAULT_MAX_TOTAL_BYTES,
  );

  const projectsRaw = raw.projects === undefined ? {} : raw.projects;
  if (!isPlainObject(projectsRaw)) configFail('autonomous.projects must be an object');
  const projects = {};
  for (const [projectId, projectConfig] of Object.entries(projectsRaw)) {
    projects[projectId] = normalizeProjectConfig(projectId, projectConfig);
  }

  return Object.freeze({
    enabled,
    requireUpstreamInSync,
    secretScan,
    commitTrailer,
    maxTotalBytes,
    projects: Object.freeze(projects),
  });
}

export function describeAutonomousPolicy(config, project) {
  const autonomous = config?.autonomous;
  const projectConfig = project !== null && typeof project === 'object'
    && typeof autonomous?.projects === 'object'
    ? autonomous.projects[project.id]
    : undefined;
  return {
    autonomous: autonomous?.enabled === true,
    projectConfigured: projectConfig !== undefined,
    configuredBranches: projectConfig ? [...projectConfig.branches] : [],
    matchedPathPrefixes: [],
    requireUpstreamInSync: autonomous?.requireUpstreamInSync ?? true,
    secretScan: autonomous?.secretScan ?? true,
    commitTrailer: autonomous?.commitTrailer ?? true,
  };
}

export function evaluateAutonomousPolicy(project, workspace, config, { branch, status } = {}) {
  if (project === null || typeof project !== 'object' || typeof project.id !== 'string') {
    fail('INVALID_ARGUMENT', 'project is required');
  }
  if (workspace === null || typeof workspace !== 'object' || typeof workspace.branch !== 'string') {
    fail('INVALID_ARGUMENT', 'workspace is required');
  }
  const autonomous = config?.autonomous;
  if (!autonomous || autonomous.enabled !== true) {
    fail('AUTONOMOUS_DISABLED', 'autonomous upload is disabled in the plugin config');
  }
  if (project.id === 'example-paper') {
    fail('PROJECT_WRITE_FORBIDDEN', 'autonomous writes are forbidden for example-paper');
  }
  const projectConfig = autonomous.projects?.[project.id];
  if (projectConfig === undefined) {
    fail('AUTONOMOUS_PROJECT_NOT_ALLOWED', 'autonomous upload is not configured for this project');
  }
  const currentBranch = branch ?? workspace.branch;
  if (typeof currentBranch !== 'string' || currentBranch.length === 0) {
    fail('INVALID_ARGUMENT', 'branch is required for the autonomous policy');
  }
  if (currentBranch !== workspace.branch) {
    fail('BRANCH_MISMATCH', 'current branch does not match the registered branch');
  }
  if (!projectConfig.branches.includes(currentBranch)) {
    fail('AUTONOMOUS_BRANCH_NOT_ALLOWED', 'current branch is not in the configured autonomous branches');
  }
  if (isProtectedBranch(currentBranch)) {
    fail('PROTECTED_BRANCH', 'protected branches cannot be used for autonomous upload');
  }
  if (status === null || typeof status !== 'object' || status.branch === null || typeof status.branch !== 'object') {
    fail('INVALID_ARGUMENT', 'status is required for the autonomous policy');
  }
  const ahead = Number.isInteger(status.branch.ahead) ? status.branch.ahead : 0;
  const behind = Number.isInteger(status.branch.behind) ? status.branch.behind : 0;
  if (autonomous.requireUpstreamInSync === true && ahead > 0) {
    fail('UNPUSHED_COMMITS_PRESENT', 'local branch is ahead of upstream; autonomous uploads require a clean upstream');
  }
  if (behind > 0) {
    fail('REMOTE_AHEAD', 'remote branch has commits that are not present locally');
  }
  return Object.freeze({
    autonomous: true,
    projectConfigured: true,
    configuredBranches: projectConfig.branches,
    pathPrefixes: projectConfig.pathPrefixes,
    maxFiles: projectConfig.maxFiles,
    maxTotalBytes: autonomous.maxTotalBytes,
    requireUpstreamInSync: autonomous.requireUpstreamInSync,
    secretScan: autonomous.secretScan,
    commitTrailer: autonomous.commitTrailer,
    branch: currentBranch,
  });
}

function normalizePathForMatch(value) {
  return String(value).replaceAll('\\', '/').toLowerCase();
}

export function pathMatchesPrefix(relativePath, prefix) {
  const target = normalizePathForMatch(relativePath);
  const normalizedPrefix = normalizePathForMatch(prefix);
  if (normalizedPrefix.endsWith('/')) return target.startsWith(normalizedPrefix);
  return target === normalizedPrefix || target.startsWith(`${normalizedPrefix}/`);
}

export function matchedPathPrefixes(paths, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return [];
  const matched = [];
  for (const prefix of prefixes) {
    if (paths.some((item) => pathMatchesPrefix(item, prefix))) matched.push(prefix);
  }
  return matched;
}

export function assertPathPrefixes(paths, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return [];
  const denied = paths.filter((item) => !prefixes.some((prefix) => pathMatchesPrefix(item, prefix)));
  if (denied.length > 0) {
    fail('AUTONOMOUS_PATH_NOT_ALLOWED', 'upload path does not match any configured pathPrefixes entry', {
      path: denied[0],
    });
  }
  return matchedPathPrefixes(paths, prefixes);
}

export const SECRET_PATTERNS = Object.freeze([
  Object.freeze({
    name: 'private-key',
    pattern: '-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  }),
  Object.freeze({
    name: 'github-token',
    pattern: '\\bgh[pousr]_[A-Za-z0-9]{36}\\b',
    regex: /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
  }),
  Object.freeze({
    name: 'github-pat',
    pattern: '\\bgithub_pat_[A-Za-z0-9_]{22,255}\\b',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/,
  }),
  Object.freeze({
    name: 'aws-access-key',
    pattern: '\\bAKIA[0-9A-Z]{16}\\b',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  }),
  Object.freeze({
    name: 'google-api-key',
    pattern: '\\bAIza[0-9A-Za-z_-]{35}\\b',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  }),
  Object.freeze({
    name: 'slack-token',
    pattern: '\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  }),
]);

export function scanSecretContent(content) {
  let text;
  if (Buffer.isBuffer(content)) text = content.toString('utf8');
  else if (typeof content === 'string') text = content;
  else fail('INVALID_ARGUMENT', 'secret scan requires a string or Buffer');
  for (const entry of SECRET_PATTERNS) {
    if (entry.regex.test(text)) return { pattern: entry.pattern };
  }
  return null;
}

export function createSecretScanner() {
  return function contentScanner(relativePath, content) {
    const match = scanSecretContent(content);
    if (match !== null) {
      fail(
        'SECRET_CONTENT_DETECTED',
        'file content matches a high-confidence secret pattern',
        { path: relativePath, pattern: match.pattern },
      );
    }
  };
}

export function buildUploadTrailer(project, workspace, branch) {
  const projectId = project !== null && typeof project === 'object' ? project.id : 'unknown';
  const workspaceId = workspace !== null && typeof workspace === 'object' ? workspace.id : 'unknown';
  return `DSH-Autonomous-Upload: project=${projectId} workspace=${workspaceId} branch=${branch}`;
}
