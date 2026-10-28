import assert from 'node:assert/strict';
import test from 'node:test';
import { createRepositoryService } from '../src/repository.js';
import {
  makeFakeGit,
  makeFixtureRepo,
  makeProject,
  makeWorkspace,
  removeTempDir,
} from './helpers.js';

const baseConfig = {
  timeoutMs: 5000,
  remoteTimeoutMs: 5000,
  maxOutputBytes: 1048576,
  maxDiffBytes: 262144,
};

function setup(overrides = {}) {
  const fixture = makeFixtureRepo(overrides);
  const runGit = makeFakeGit(fixture);
  const project = makeProject(fixture, overrides.project);
  const workspace = makeWorkspace(fixture);
  const service = createRepositoryService({
    runGit,
    emptyHooksPath: 'C:\\Temp\\dsh-git-manager-empty-hooks',
    config: baseConfig,
  });
  return { fixture, runGit, project, workspace, service };
}

test('inspect validates identity and reports worktree metadata', async () => {
  const { fixture, project, workspace, service } = setup();
  try {
    const result = await service.inspect(project, workspace);
    assert.equal(result.ok, true);
    assert.equal(result.branch, 'main');
    assert.equal(result.boundBranch, 'main');
    assert.equal(result.branchMatches, true);
    assert.equal(result.worktreeMatches, true);
    assert.equal(result.locks.length, 0);
    assert.equal(result.inProgress.length, 0);
    assert.equal(result.writePolicy, 'none');
    assert.equal(result.readOnly, true);
    assert.equal(result.worktrees.length, 1);
    assert.equal(result.checks.anchor, true);
    assert.equal(result.checks.origin, true);
  } finally {
    removeTempDir(fixture.root);
  }
});

test('status parses branch and dirty counts', async () => {
  const { fixture, project, workspace, service } = setup();
  try {
    const result = await service.status(project, workspace);
    assert.equal(result.ok, true);
    assert.equal(result.branch, 'main');
    assert.equal(result.counts.modified, 1);
    assert.equal(result.counts.untracked, 1);
    assert.equal(result.branchInfo.ahead, 1);
    assert.equal(result.dirty, true);
  } finally {
    removeTempDir(fixture.root);
  }
});

test('branchVerify compares the bound branch and reports upstream state', async () => {
  const { fixture, project, workspace, service } = setup();
  try {
    const result = await service.branchVerify(project, workspace);
    assert.equal(result.ok, true);
    assert.equal(result.branchMatches, true);
    assert.equal(result.localRef, fixture.head);
    assert.equal(result.upstream, 'origin/main');
    assert.equal(result.ahead, 1);
    assert.equal(result.behind, 0);
  } finally {
    removeTempDir(fixture.root);
  }
});

test('remoteVerify reports in-sync and out-of-sync remote refs', async () => {
  const inSync = setup({ remote: 'b'.repeat(40) });
  try {
    const result = await inSync.service.remoteVerify(inSync.project, inSync.workspace);
    assert.equal(result.branchExists, true);
    assert.equal(result.inSync, true);
    assert.equal(result.remoteSha, 'b'.repeat(40));
    assert.equal(result.remoteTagCount, 0);
  } finally {
    removeTempDir(inSync.fixture.root);
  }

  const outOfSync = setup();
  try {
    const result = await outOfSync.service.remoteVerify(outOfSync.project, outOfSync.workspace);
    assert.equal(result.branchExists, true);
    assert.equal(result.inSync, false);
    assert.equal(result.remoteSha, 'c'.repeat(40));
  } finally {
    removeTempDir(outOfSync.fixture.root);
  }
});

test('diff disables external diff and textconv and honors path allowlist', async () => {
  const { fixture, runGit, project, workspace, service } = setup();
  try {
    const result = await service.diff(project, workspace, {
      mode: 'range',
      from: 'HEAD~1',
      to: 'HEAD',
      paths: ['src/a.ts'],
      maxBytes: 1024,
    });
    assert.match(result.diff, /diff --git/);
    assert.equal(result.truncated, false);
    const diffCall = [...runGit.calls].reverse().find((call) => call.args.includes('diff'));
    assert.ok(diffCall);
    assert.ok(diffCall.args.includes('--no-ext-diff'));
    assert.ok(diffCall.args.includes('--no-textconv'));
    assert.ok(diffCall.args.includes('src/a.ts'));
  } finally {
    removeTempDir(fixture.root);
  }
});

test('diff truncates output at the configured byte cap', async () => {
  const { fixture, project, workspace, service } = setup({ diffOutput: 'x'.repeat(2048) });
  try {
    const result = await service.diff(project, workspace, {
      mode: 'unstaged',
      maxBytes: 1024,
    });
    assert.equal(result.truncated, true);
    assert.equal(result.bytes, 2048);
    assert.equal(result.diff.length, 1024);
  } finally {
    removeTempDir(fixture.root);
  }
});

test('identity rejects origin mismatch and branch binding rejects a different branch', async () => {
  const mismatch = setup({ configValues: { 'remote.origin.url': 'https://github.com/other/repo.git' } });
  try {
    await assert.rejects(
      () => mismatch.service.inspect(mismatch.project, mismatch.workspace),
      (error) => error.code === 'ORIGIN_MISMATCH',
    );
  } finally {
    removeTempDir(mismatch.fixture.root);
  }

  const branchMismatch = setup({ branch: 'feature/other' });
  try {
    const workspace = { ...branchMismatch.workspace, branch: 'main' };
    await assert.rejects(
      () => branchMismatch.service.diff(branchMismatch.project, workspace, { mode: 'unstaged' }),
      (error) => error.code === 'BRANCH_MISMATCH',
    );
  } finally {
    removeTempDir(branchMismatch.fixture.root);
  }
});
