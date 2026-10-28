/**
 * P10 - a concurrent write holds the shared project/workspace write lock.
 * P11 - the real index already contains staged changes.
 * P12 - the repository has active Git state (index.lock / MERGE_HEAD).
 *
 * All three must deny with the documented code and leave HEAD/refs/index/
 * remote unchanged.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  acquireWriteLock,
  assertGitManagerError,
  captureRejection,
  makeAcceptanceFixture,
  skipIfSandboxBlocked,
} from './support/fixture.js';

function uploadArgs(fixture, { paths = ['apps/app.txt'], message = 'feat: state guard' } = {}) {
  return {
    project: fixture.project,
    workspace: fixture.workspace,
    paths,
    message,
  };
}

test('P10 concurrent upload while the write lock is held -> WRITE_BUSY, no second commit', async (t) => {
  const fixture = await makeAcceptanceFixture();
  const release = acquireWriteLock(fixture.approvalDir, `${fixture.projectId}-${fixture.workspaceId}`);
  try {
    fixture.write('apps/app.txt', 'app v2 - P10 lock held\n');
    const before = fixture.snapshot();

    const outcome = await captureRejection(() => fixture.autonomousService.upload(
      uploadArgs(fixture, { message: 'feat: P10 blocked by lock' }),
    ));
    assert.equal(outcome.threw, true, 'P10: upload must fail while the write lock is held');
    if (skipIfSandboxBlocked(t, outcome.error)) return;
    assertGitManagerError(outcome.error, 'WRITE_BUSY', 'P10 upload');
    assert.deepEqual(fixture.snapshot(), before, 'P10: WRITE_BUSY must not touch HEAD/refs/index/worktree/remote');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    release();
    fixture.cleanup();
  }
});

test('P10 (retry) upload succeeds once the write lock is released', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    fixture.write('apps/app.txt', 'app v2 - P10 retry after lock release\n');
    let result;
    try {
      result = await fixture.autonomousService.upload(
        uploadArgs(fixture, { message: 'feat: P10 retry after lock release' }),
      );
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }
    assert.equal(result.commitSha, fixture.head());
    assert.equal(fixture.remoteSha(), result.commitSha);
  } finally {
    fixture.cleanup();
  }
});

test('P11 staged changes in the real index -> STAGED_CHANGES_PRESENT, no commit', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    fixture.write('other.txt', 'other v2 - staged in the real index\n');
    fixture.git(['add', '--', 'other.txt']);
    fixture.write('apps/app.txt', 'app v2 - P11 not staged\n');
    const before = fixture.snapshot();
    assert.deepEqual(fixture.stagedPaths(), ['other.txt']);

    const outcome = await captureRejection(() => fixture.autonomousService.upload(
      uploadArgs(fixture, { message: 'feat: P11 must reject dirty index' }),
    ));
    assert.equal(outcome.threw, true, 'P11: upload must reject an index with staged changes');
    if (skipIfSandboxBlocked(t, outcome.error)) return;
    assertGitManagerError(outcome.error, 'STAGED_CHANGES_PRESENT', 'P11 upload');
    assert.deepEqual(fixture.snapshot(), before, 'P11: denial must not touch the repository');
    assert.deepEqual(fixture.stagedPaths(), ['other.txt'], 'P11: original staged change must remain staged');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('P12 index.lock / MERGE_HEAD -> REPOSITORY_BUSY, no commit', async (t) => {
  for (const marker of ['index.lock', 'MERGE_HEAD']) {
    const fixture = await makeAcceptanceFixture();
    try {
      fixture.write('apps/app.txt', `app v2 - P12 ${marker}\n`);
      const before = fixture.snapshot();
      const gitFile = path.join(fixture.work, '.git', marker);
      fs.writeFileSync(gitFile, marker === 'MERGE_HEAD' ? `${before.head}\n` : '');
      try {
        const outcome = await captureRejection(() => fixture.autonomousService.upload(
          uploadArgs(fixture, { message: `feat: P12 ${marker}` }),
        ));
        assert.equal(outcome.threw, true, `P12 ${marker}: upload must fail while ${marker} is present`);
        if (skipIfSandboxBlocked(t, outcome.error)) return;
        assertGitManagerError(outcome.error, 'REPOSITORY_BUSY', `P12 ${marker} upload`);
        assert.equal(fixture.head(), before.head, `P12 ${marker}: no commit may be created`);
        assert.equal(fixture.remoteSha(), before.remoteSha, `P12 ${marker}: remote must stay unchanged`);
        assert.equal(fixture.localRefs(), before.localRefs, `P12 ${marker}: local refs must stay unchanged`);
        assert.equal(fixture.read('apps/app.txt'), `app v2 - P12 ${marker}\n`);
      } finally {
        fs.rmSync(gitFile, { force: true });
      }
    } finally {
      fixture.cleanup();
    }
  }
});
