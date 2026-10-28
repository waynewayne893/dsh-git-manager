import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertAuditDirOutsideProjects,
  assertGitPath,
  assertPathInside,
  canonicalOrigin,
  isProtectedBranch,
  isPathInside,
  samePath,
  validateRelativeRepoPath,
  validateRevision,
} from '../src/policy.js';
import { PROJECTS } from '../src/project-registry.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('validateRelativeRepoPath accepts repo-relative paths and normalizes separators', () => {
  assert.equal(validateRelativeRepoPath('src/a.ts'), 'src/a.ts');
  assert.equal(validateRelativeRepoPath('src\\a.ts'), 'src/a.ts');
  assert.equal(validateRelativeRepoPath('docs/说明.md'), 'docs/说明.md');
});

test('validateRelativeRepoPath rejects absolute, traversal, .git and malformed paths', () => {
  for (const value of [
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    '/etc/passwd',
    '../outside',
    'a/../../outside',
    '.git/config',
    'a/.git/config',
    'a//b',
    'a/\0b',
  ]) {
    assert.throws(
      () => validateRelativeRepoPath(value),
      (error) => error.code === 'INVALID_PATH',
      `expected rejection for ${JSON.stringify(value)}`,
    );
  }
});

test('canonicalOrigin normalizes GitHub HTTPS URLs and rejects credentials or SSH', () => {
  assert.equal(
    canonicalOrigin('https://github.com/Example/Repo.git/'),
    'https://github.com/example/repo',
  );
  assert.equal(
    canonicalOrigin('https://github.com/example/repo'),
    'https://github.com/example/repo',
  );
  assert.throws(
    () => canonicalOrigin('https://user:pass@github.com/example/repo.git'),
    (error) => error.code === 'ORIGIN_HAS_CREDENTIALS',
  );
  assert.throws(
    () => canonicalOrigin('git@github.com:example/repo.git'),
    (error) => error.code === 'INVALID_ORIGIN',
  );
  assert.throws(
    () => canonicalOrigin('http://github.com/example/repo.git'),
    (error) => error.code === 'UNSUPPORTED_ORIGIN',
  );
});

test('protected branch and revision validation are fail closed', () => {
  assert.equal(isProtectedBranch('main'), true);
  assert.equal(isProtectedBranch('master'), true);
  assert.equal(isProtectedBranch('deploy/prod'), true);
  assert.equal(isProtectedBranch('release/1.0'), true);
  assert.equal(isProtectedBranch('gh-pages'), true);
  assert.equal(isProtectedBranch('feature/x'), false);
  assert.equal(validateRevision('HEAD'), 'HEAD');
  assert.equal(validateRevision('HEAD~3'), 'HEAD~3');
  assert.equal(validateRevision('a'.repeat(40)), 'a'.repeat(40));
  assert.throws(() => validateRevision('main'), (error) => error.code === 'INVALID_REVISION');
});

test('path helpers are case-insensitive on Windows', () => {
  assert.equal(samePath('D:\\Repo\\A', 'd:/repo/a/'), true);
  assert.equal(isPathInside('D:\\Repo', 'D:\\Repo\\sub'), true);
  assert.equal(isPathInside('D:\\Repo', 'D:\\Repository'), false);
  assertPathInside('D:\\Repo', 'D:\\Repo\\sub');
  assert.throws(
    () => assertPathInside('D:\\Repo', 'D:\\Other'),
    (error) => error.code === 'PATH_OUTSIDE_ALLOWLIST',
  );
});

test('audit directory must not be inside a registered project', () => {
  const projectRoot = PROJECTS['example-site'].workspaces[0].root;
  assert.throws(
    () => assertAuditDirOutsideProjects(path.join(projectRoot, 'audit')),
    (error) => error.code === 'UNSAFE_AUDIT_DIR',
  );
  const temp = makeTempDir('dsh-git-manager-safe-audit-');
  try {
    assert.doesNotThrow(() => assertAuditDirOutsideProjects(temp));
  } finally {
    removeTempDir(temp);
  }
});

test('assertGitPath accepts a Git-named file and rejects other files', () => {
  const dir = makeTempDir('dsh-git-manager-git-path-');
  try {
    const gitFile = path.join(dir, 'git.exe');
    fs.writeFileSync(gitFile, 'not a real executable');
    assert.doesNotThrow(() => assertGitPath(gitFile));
    const otherFile = path.join(dir, 'other.exe');
    fs.writeFileSync(otherFile, '');
    assert.throws(
      () => assertGitPath(otherFile),
      (error) => error.code === 'GIT_NOT_FOUND',
    );
  } finally {
    removeTempDir(dir);
  }
});
