import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { acquireWriteLock } from '../src/write-lock.js';
import { makeWriteFixture, git } from './write-fixture.js';

function changeBase(fixture, text = 'base changed\n') {
  fs.writeFileSync(path.join(fixture.work, 'base.txt'), text);
}

test('commit prepare/apply commits only the approved allowlist', async () => {
  const fixture = makeWriteFixture();
  try {
    changeBase(fixture);
    fs.writeFileSync(path.join(fixture.work, 'new.txt'), 'new file\n');
    const plan = await fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
      paths: ['base.txt', 'new.txt'],
      message: 'test: commit approved files',
    });
    assert.equal(plan.kind, 'commit');
    assert.equal(plan.approvalStatus, 'NOT_AUTHORIZED');
    assert.equal(plan.executable, false);
    assert.equal(plan.files.length, 2);
    assert.equal(plan.files[0].sha256.length, 64);
    assert.equal(plan.files[1].sha256.length, 64);

    const approval = fixture.approvals.issue(plan);
    await assert.rejects(
      () => fixture.writeService.applyCommit(fixture.project, fixture.workspace, {
        approvalId: 'apr-00000000-0000-0000-0000-000000000000',
      }),
      (error) => error.code === 'APPROVAL_NOT_FOUND',
    );
    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['base.txt'],
        message: '   ',
      }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    const result = await fixture.writeService.applyCommit(fixture.project, fixture.workspace, {
      approvalId: approval.approvalId,
    });
    assert.equal(result.approvalStatus, 'CONSUMED');
    assert.equal(result.readOnly, false);
    assert.equal(result.parent, plan.head);
    assert.equal(result.commitSha, git(['rev-parse', 'HEAD'], fixture.work).trim());
    const names = git(['show', '--pretty=format:', '--name-only', result.commitSha], fixture.work)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepEqual(names, ['base.txt', 'new.txt']);
    assert.equal(git(['status', '--porcelain'], fixture.work).trim(), '');

    await assert.rejects(
      () => fixture.writeService.applyCommit(fixture.project, fixture.workspace, {
        approvalId: approval.approvalId,
      }),
      (error) => error.code === 'APPROVAL_REPLAY' || error.code === 'FILE_NOT_CHANGED',
    );
  } finally {
    fixture.cleanup();
  }
});

test('expired, drifted and concurrent approvals are rejected before writing', async () => {
  const expiredFixture = makeWriteFixture({ approvalTtlMs: 0 });
  try {
    changeBase(expiredFixture);
    const plan = await expiredFixture.writeService.prepareCommit(expiredFixture.project, expiredFixture.workspace, {
      paths: ['base.txt'],
      message: 'test: expired',
    });
    const approval = expiredFixture.approvals.issue(plan);
    await assert.rejects(
      () => expiredFixture.writeService.applyCommit(expiredFixture.project, expiredFixture.workspace, {
        approvalId: approval.approvalId,
      }),
      (error) => error.code === 'APPROVAL_EXPIRED',
    );
  } finally {
    expiredFixture.cleanup();
  }

  const driftFixture = makeWriteFixture();
  try {
    changeBase(driftFixture);
    const plan = await driftFixture.writeService.prepareCommit(driftFixture.project, driftFixture.workspace, {
      paths: ['base.txt'],
      message: 'test: drift',
    });
    const approval = driftFixture.approvals.issue(plan);
    changeBase(driftFixture, 'content changed after approval\n');
    await assert.rejects(
      () => driftFixture.writeService.applyCommit(driftFixture.project, driftFixture.workspace, {
        approvalId: approval.approvalId,
      }),
      (error) => error.code === 'APPROVAL_STATE_MISMATCH',
    );
  } finally {
    driftFixture.cleanup();
  }

  const lockFixture = makeWriteFixture();
  try {
    changeBase(lockFixture);
    const plan = await lockFixture.writeService.prepareCommit(lockFixture.project, lockFixture.workspace, {
      paths: ['base.txt'],
      message: 'test: lock',
    });
    const approval = lockFixture.approvals.issue(plan);
    const release = acquireWriteLock(lockFixture.approvalDir, 'fixture-write-main');
    try {
      await assert.rejects(
        () => lockFixture.writeService.applyCommit(lockFixture.project, lockFixture.workspace, {
          approvalId: approval.approvalId,
        }),
        (error) => error.code === 'WRITE_BUSY',
      );
    } finally {
      release();
    }
  } finally {
    lockFixture.cleanup();
  }
});

test('commit allowlist rejects sensitive, illegal, staged and directory paths', async () => {
  const fixture = makeWriteFixture();
  try {
    changeBase(fixture);
    fs.writeFileSync(path.join(fixture.work, '.env'), 'FAKE_SECRET\n');
    fs.mkdirSync(path.join(fixture.work, 'folder'));

    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['.env'],
        message: 'test: sensitive',
      }),
      (error) => error.code === 'SENSITIVE_PATH_BLOCKED',
    );
    for (const badPaths of [['../outside'], ['C:/Windows/win.ini'], ['folder/'], ['base.txt', 'base.txt']]) {
      await assert.rejects(
        () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
          paths: badPaths,
          message: 'test: bad path',
        }),
        (error) => error.code === 'INVALID_ARGUMENT' || error.code === 'INVALID_PATH',
      );
    }

    git(['add', 'other.txt'], fixture.work);
    fs.writeFileSync(path.join(fixture.work, 'other.txt'), 'changed staged\n');
    git(['add', 'other.txt'], fixture.work);
    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['base.txt'],
        message: 'test: staged',
      }),
      (error) => error.code === 'STAGED_CHANGES_PRESENT',
    );
  } finally {
    fixture.cleanup();
  }
});

test('symlink and junction allowlist entries are rejected without traversal', async (t) => {
  const fixture = makeWriteFixture();
  try {
    const fileLink = path.join(fixture.work, 'link.txt');
    try {
      fs.symlinkSync(path.join(fixture.work, 'base.txt'), fileLink, 'file');
    } catch (error) {
      t.skip(`symlink unavailable: ${error.code}`);
      return;
    }
    fs.mkdirSync(path.join(fixture.work, 'target-dir'));
    const junction = path.join(fixture.work, 'junction');
    try {
      fs.symlinkSync(path.join(fixture.work, 'target-dir'), junction, 'junction');
    } catch {
      // A junction is optional; the file symlink test already covers the
      // lstat/no-follow path.
    }
    for (const target of ['link.txt', 'junction']) {
      await assert.rejects(
        () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
          paths: [target],
          message: 'test: link',
        }),
        (error) => ['UNSAFE_FILE_TYPE', 'FILE_NOT_CHANGED', 'INVALID_PATH'].includes(error.code),
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test('junction allowlist entries are rejected without traversal', async (t) => {
  const fixture = makeWriteFixture();
  try {
    fs.mkdirSync(path.join(fixture.work, 'target-dir'));
    const junction = path.join(fixture.work, 'junction');
    try {
      fs.symlinkSync(path.join(fixture.work, 'target-dir'), junction, 'junction');
    } catch (error) {
      t.skip(`junction unavailable: ${error.code}`);
      return;
    }
    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['junction'],
        message: 'test: junction',
      }),
      (error) => ['UNSAFE_FILE_TYPE', 'FILE_NOT_CHANGED', 'INVALID_PATH'].includes(error.code),
    );
  } finally {
    fixture.cleanup();
  }
});

test('filter configuration blocks commit preparation', async () => {
  const fixture = makeWriteFixture();
  try {
    changeBase(fixture);
    git(['config', 'filter.test.clean', 'cat'], fixture.work);
    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['base.txt'],
        message: 'test: filter',
      }),
      (error) => error.code === 'FILTER_CONFIGURED',
    );
  } finally {
    fixture.cleanup();
  }
});

test('real project policies block frozen, protected and status-only writes', async () => {
  const cases = [
    { projectId: 'example-site', branch: 'feature/test', code: 'PROJECT_FROZEN' },
    { projectId: 'example-app', branch: 'main', code: 'PROTECTED_BRANCH' },
    { projectId: 'example-model', branch: 'main', code: 'PROTECTED_BRANCH' },
    { projectId: 'example-paper', branch: 'feature/test', code: 'PROJECT_STATUS_ONLY' },
  ];
  for (const item of cases) {
    const fixture = makeWriteFixture({
      projectId: item.projectId,
      branch: item.branch,
      useDefaultPolicy: true,
    });
    try {
      changeBase(fixture);
      await assert.rejects(
        () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
          paths: ['base.txt'],
          message: 'test: blocked policy',
        }),
        (error) => error.code === item.code,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test('push apply updates only the local bare remote and rejects replay and protected refs', async () => {
  const fixture = makeWriteFixture();
  try {
    changeBase(fixture);
    const commitPlan = await fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
      paths: ['base.txt'],
      message: 'test: push source',
    });
    const commitApproval = fixture.approvals.issue(commitPlan);
    const committed = await fixture.writeService.applyCommit(fixture.project, fixture.workspace, {
      approvalId: commitApproval.approvalId,
    });

    const pushPlan = await fixture.writeService.preparePush(fixture.project, fixture.workspace, {
      remoteRef: 'refs/heads/feature/test',
    });
    await assert.rejects(
      () => fixture.writeService.preparePush(fixture.project, fixture.workspace, {
        remoteRef: 'refs/heads/feature/test',
        expectedRemoteSha: '0'.repeat(40),
      }),
      (error) => error.code === 'REMOTE_SHA_MISMATCH',
    );
    assert.equal(pushPlan.remoteName, 'origin');
    assert.equal(pushPlan.remoteRef, 'refs/heads/feature/test');
    assert.equal(pushPlan.expectedRemoteSha, fixture.initialHead);
    assert.equal(pushPlan.head, committed.commitSha);
    const pushApproval = fixture.approvals.issue(pushPlan);
    await assert.rejects(
      () => fixture.writeService.applyPush(fixture.project, fixture.workspace, {
        approvalId: 'apr-00000000-0000-0000-0000-000000000000',
      }),
      (error) => error.code === 'APPROVAL_NOT_FOUND',
    );
    const pushed = await fixture.writeService.applyPush(fixture.project, fixture.workspace, {
      approvalId: pushApproval.approvalId,
    });
    assert.equal(pushed.remoteSha, committed.commitSha);
    assert.equal(git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test'], fixture.root).trim(), committed.commitSha);

    await assert.rejects(
      () => fixture.writeService.applyPush(fixture.project, fixture.workspace, {
        approvalId: pushApproval.approvalId,
      }),
      (error) => error.code === 'APPROVAL_REPLAY' || error.code === 'REMOTE_SHA_MISMATCH',
    );
    await assert.rejects(
      () => fixture.writeService.preparePush(fixture.project, fixture.workspace, {
        remoteRef: 'refs/heads/main',
      }),
      (error) => error.code === 'PROTECTED_BRANCH',
    );
    await assert.rejects(
      () => fixture.writeService.preparePush(fixture.project, fixture.workspace, {
        remoteRef: 'refs/tags/v1',
      }),
      (error) => error.code === 'INVALID_REMOTE_REF',
    );
  } finally {
    fixture.cleanup();
  }
});
