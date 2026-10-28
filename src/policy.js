import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.js';
import { PROJECTS } from './project-registry.js';

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

function stripLongPathPrefix(value) {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

export function normalizePath(value) {
  const absolute = path.win32.resolve(stripLongPathPrefix(String(value)));
  return absolute.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export function canonicalExistingPath(value) {
  let real;
  try {
    real = fs.realpathSync.native(value);
  } catch {
    fail('PATH_NOT_FOUND', 'registered repository path does not exist');
  }
  return normalizePath(real);
}

export function samePath(left, right) {
  return normalizePath(left) === normalizePath(right);
}

export function isPathInside(parent, child) {
  const parentNorm = normalizePath(parent);
  const childNorm = normalizePath(child);
  return childNorm === parentNorm || childNorm.startsWith(`${parentNorm}\\`);
}

export function assertPathInside(parent, child, code = 'PATH_OUTSIDE_ALLOWLIST') {
  if (!isPathInside(parent, child)) {
    fail(code, 'path is outside the allowed root');
  }
}

export function assertAuditDirOutsideProjects(auditDir) {
  if (typeof auditDir !== 'string' || auditDir.length === 0 || auditDir.includes('\0')) {
    fail('INVALID_AUDIT_DIR', 'auditDir must be a non-empty path');
  }
  if (!path.win32.isAbsolute(auditDir)) {
    fail('INVALID_AUDIT_DIR', 'auditDir must be absolute');
  }

  const candidate = fs.existsSync(auditDir)
    ? canonicalExistingPath(auditDir)
    : normalizePath(auditDir);

  for (const project of Object.values(PROJECTS)) {
    for (const root of [project.commonRoot, ...project.workspaces.map((workspace) => workspace.root)]) {
      if (isPathInside(root, candidate)) {
        fail('UNSAFE_AUDIT_DIR', 'auditDir must not be inside a registered project');
      }
    }
  }
}

export function assertGitPath(gitPath) {
  if (typeof gitPath !== 'string' || !path.win32.isAbsolute(gitPath)) {
    fail('GIT_NOT_FOUND', 'gitPath must be absolute');
  }
  if (!fs.existsSync(gitPath)) {
    fail('GIT_NOT_FOUND', 'configured Git executable does not exist');
  }
  const stat = fs.statSync(gitPath);
  if (!stat.isFile()) {
    fail('GIT_NOT_FOUND', 'configured Git executable is not a file');
  }
  const base = path.win32.basename(gitPath).toLowerCase();
  if (base !== 'git.exe' && base !== 'git') {
    fail('GIT_NOT_FOUND', 'configured executable is not a Git binary');
  }
}

export function assertWorkspaceRoot(workspace) {
  if (!fs.existsSync(workspace.root)) {
    fail('REPO_NOT_FOUND', 'registered repository root does not exist');
  }
  const stat = fs.statSync(workspace.root);
  if (!stat.isDirectory()) {
    fail('REPO_NOT_FOUND', 'registered repository root is not a directory');
  }
  const dotGit = path.win32.join(workspace.root, '.git');
  if (!fs.existsSync(dotGit)) {
    fail('REPO_NOT_FOUND', 'registered root has no .git entry');
  }
}

export function canonicalOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('INVALID_ORIGIN', 'origin URL is empty');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail('INVALID_ORIGIN', 'origin URL is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    fail('UNSUPPORTED_ORIGIN', 'only https origins are supported');
  }
  if (url.username || url.password) {
    fail('ORIGIN_HAS_CREDENTIALS', 'origin URL must not contain credentials');
  }
  if (url.search || url.hash) {
    fail('INVALID_ORIGIN', 'origin URL must not contain query or fragment');
  }
  const pathname = url.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return `https://${url.host.toLowerCase()}${pathname}`;
}

export function isProtectedBranch(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  const normalized = name.toLowerCase();
  if (['main', 'master', 'production', 'prod', 'gh-pages'].includes(normalized)) return true;
  return normalized.startsWith('release/') || normalized.startsWith('deploy/');
}

export function validateRelativeRepoPath(value) {
  if (typeof value !== 'string') {
    fail('INVALID_PATH', 'paths must be strings');
  }
  if (value.length === 0 || value.length > 1024) {
    fail('INVALID_PATH', 'path length is invalid');
  }
  if (value.includes('\0')) {
    fail('INVALID_PATH', 'path contains NUL');
  }
  const normalized = value.replace(/\\/g, '/');
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(value) || WINDOWS_DRIVE.test(value)) {
    fail('INVALID_PATH', 'absolute paths are not accepted');
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      fail('INVALID_PATH', 'path traversal or empty segment is not accepted');
    }
    if (part.toLowerCase() === '.git') {
      fail('INVALID_PATH', '.git paths are not accepted');
    }
    if (/[\u0000-\u001f]/.test(part)) {
      fail('INVALID_PATH', 'control characters are not accepted');
    }
  }
  return normalized;
}

export function resolveRepoRelativePath(root, relativePath) {
  const normalized = validateRelativeRepoPath(relativePath);
  const candidate = path.win32.resolve(root, normalized.replace(/\//g, '\\'));
  if (!isPathInside(root, candidate)) {
    fail('INVALID_PATH', 'path escapes the repository root');
  }
  return { normalized, absolute: candidate };
}

export function validateRevision(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    fail('INVALID_REVISION', 'revision must be HEAD, HEAD~N, or a 7-64 character hex object id');
  }
  if (value === 'HEAD') return value;
  if (/^[0-9a-f]{7,64}$/i.test(value)) return value.toLowerCase();
  if (/^HEAD~[0-9]{1,4}$/.test(value)) return value;
  fail('INVALID_REVISION', 'revision must be HEAD, HEAD~N, or a 7-64 character hex object id');
}

export function safeAuditKey(value) {
  const text = String(value ?? '_system');
  return text.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || '_system';
}
