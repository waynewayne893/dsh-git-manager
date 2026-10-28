/**
 * P9 - the remote branch was advanced by another developer (non-fast-forward).
 *
 * Contract expectation (DESIGN 6.2 + contract clarification): the local commit is
 * created first, the push then fails, the local commit is kept for inspection
 * (no rollback/amend/retry), the remote is untouched, and the error is
 * PUSH_FAILED_AFTER_COMMIT with details.reason NON_FAST_FORWARD /
 * REMOTE_SHA_MISMATCH. The read-only plan entry must report the drift as a
 * blocked plan without writing anything.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  advanceRemoteWithNewCommit,
  captureRejection,
  makeAcceptanceFixture,
  skipIfSandboxBlocked,
  isSandboxBlocked,
} from './support/fixture.js';

test('P9 remote advanced by another commit -> push blocked, remote unchanged, local commit preserved', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const otherSha = advanceRemoteWithNewCommit(fixture.bare, fixture.branch, fixture.initialHead);
    assert.notEqual(otherSha, fixture.initialHead, 'fixture remote advance must create a new commit');
    assert.equal(fixture.remoteSha(), otherSha, 'fixture remote ref must point at the other developer commit');

    fixture.write('apps/app.txt', 'app v2 - P9 remote diverged\n');
    const before = fixture.snapshot();
    const paths = ['apps/app.txt'];
    const message = 'feat: P9 must not push over remote work';

    // read-only plan entry detects the drift without writing
    const planOutcome = await captureRejection(() => fixture.autonomousService.plan({
      project: fixture.project,
      workspace: fixture.workspace,
      paths,
      message,
    }));
    let planSandboxSkipped = false;
    if (planOutcome.threw) {
      if (isSandboxBlocked(planOutcome.error)) planSandboxSkipped = true;
      else throw planOutcome.error;
    } else {
      const plan = planOutcome.value;
      assert.equal(plan.allowed, false, 'P9: plan must not be executable against a diverged remote');
      const codes = (plan.blockedReasons ?? []).map((reason) => reason?.code);
      assert.ok(
        codes.includes('NON_FAST_FORWARD') || codes.includes('REMOTE_SHA_MISMATCH'),
        `P9: plan blockedReasons must identify the drift, got ${JSON.stringify(codes)}`,
      );
      assert.deepEqual(plan.files, []);
    }
    // the plan call itself must not have moved anything
    assert.equal(fixture.remoteSha(), otherSha);
    assert.equal(fixture.head(), before.head);

    const uploadOutcome = await captureRejection(() => fixture.autonomousService.upload({
      project: fixture.project,
      workspace: fixture.workspace,
      paths,
      message,
    }));
    assert.equal(uploadOutcome.threw, true, 'P9: upload must fail after the remote diverged');
    if (skipIfSandboxBlocked(t, uploadOutcome.error)) return;
    const error = uploadOutcome.error;
    assert.equal(error.name, 'GitManagerError');
    assert.equal(
      error.code,
      'PUSH_FAILED_AFTER_COMMIT',
      `P9: expected PUSH_FAILED_AFTER_COMMIT (commit then push failure), got ${error.code}: ${error.message}`,
    );
    assert.ok(
      ['NON_FAST_FORWARD', 'REMOTE_SHA_MISMATCH'].includes(error.details?.reason),
      `P9: details.reason must identify the drift, got ${JSON.stringify(error.details?.reason)}`,
    );
    assert.equal(error.details?.remoteShaBefore, otherSha, 'P9: details.remoteShaBefore must be the diverged remote SHA');
    assert.match(error.details?.commitSha ?? '', /^[0-9a-f]{40}$/, 'P9: details.commitSha must be reported');

    // remote ref untouched
    assert.equal(fixture.remoteSha(), otherSha, 'P9: failed push must leave the remote ref unchanged');
    const remoteRefs = fixture.remoteRefs();
    assert.match(remoteRefs, new RegExp(otherSha));

    // local commit kept for inspection (no rollback / amend / retry)
    const localHead = fixture.head();
    assert.equal(localHead, error.details.commitSha, 'P9: local HEAD must be the preserved failed-push commit');
    assert.notEqual(localHead, before.head);
    assert.equal(fixture.resolve('HEAD^'), before.head, 'P9: preserved commit parent must be the pre-upload HEAD');
    assert.equal(
      fixture.commitMessage(localHead),
      `${message}\n\nDSH-Autonomous-Upload: project=${fixture.projectId} workspace=${fixture.workspaceId} branch=${fixture.branch}`,
    );
    // nothing was staged/left dirty by the failure
    assert.deepEqual(fixture.stagedPaths(), []);
    assert.equal(fixture.read('apps/app.txt'), 'app v2 - P9 remote diverged\n');
    void planSandboxSkipped;
  } finally {
    fixture.cleanup();
  }
});
