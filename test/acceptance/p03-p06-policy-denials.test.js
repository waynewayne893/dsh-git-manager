/**
 * P3 - upload path outside the configured pathPrefixes is denied.
 * P4 - current branch not in the configured branches is denied.
 * P5 - protected branches: rejected at config load and at runtime
 *      (defence-in-depth PROTECTED_BRANCH from evaluateAutonomousPolicy).
 * P6 - example-paper: rejected at config load and at runtime
 *      (PROJECT_WRITE_FORBIDDEN).
 *
 * Each denial is exercised through both contract entries
 * (`git_upload_plan` blockedReasons / `git_upload` throw) and asserts zero
 * side effects.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { loadRuntimeConfig } from '../../src/config.js';
import { isProtectedBranch } from '../../src/policy.js';
import {
  assertPlanAndUploadBlocked,
  capturePolicyOutcome,
  makeAcceptanceFixture,
  makeAutonomousBlock,
  makeStatusStub,
  policyCodes,
} from './support/fixture.js';

function rawConfigWithAutonomous(baseDir, autonomous, suffix = '') {
  return {
    auditDir: path.join(baseDir, `audit${suffix}`),
    approvalDir: path.join(baseDir, `approvals${suffix}`),
    autonomous,
  };
}

function assertInvalidConfig(fn, label) {
  assert.throws(
    fn,
    (error) => {
      assert.equal(error.name, 'GitManagerError', `${label}: expected GitManagerError, got ${error?.name}`);
      assert.equal(error.code, 'INVALID_CONFIG', `${label}: expected INVALID_CONFIG, got ${error.code}: ${error.message}`);
      return true;
    },
  );
}

test('P3 path outside configured pathPrefixes -> AUTONOMOUS_PATH_NOT_ALLOWED, no commit', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    fixture.write('other.txt', 'other v2 - outside every configured path prefix\n');
    const args = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
      paths: ['other.txt'],
      message: 'chore: P3 outside path prefix',
    };
    const outcome = await assertPlanAndUploadBlocked({
      t,
      fixture,
      args,
      expectedCodes: ['AUTONOMOUS_PATH_NOT_ALLOWED'],
      label: 'P3',
    });
    if (outcome.skipped) return;
    assert.equal(outcome.uploadError.code, 'AUTONOMOUS_PATH_NOT_ALLOWED');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('P4 branch not in configured branches -> AUTONOMOUS_BRANCH_NOT_ALLOWED, no commit', async (t) => {
  // repository is on feature/test, config only allows feature/allowed
  const fixture = await makeAcceptanceFixture({
    autonomous: makeAutonomousBlock({ projectId: 'example-site', branch: 'feature/allowed' }),
  });
  try {
    fixture.write('apps/app.txt', 'app v2 - P4 branch denied\n');
    const args = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
      paths: ['apps/app.txt'],
      message: 'feat: P4 branch not allowlisted',
    };
    const outcome = await assertPlanAndUploadBlocked({
      t,
      fixture,
      args,
      expectedCodes: ['AUTONOMOUS_BRANCH_NOT_ALLOWED'],
      label: 'P4',
    });
    if (outcome.skipped) return;
    assert.equal(outcome.uploadError.code, 'AUTONOMOUS_BRANCH_NOT_ALLOWED');
    assert.equal(fixture.branchOfHead(), 'feature/test');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('P5 protected branches: INVALID_CONFIG at load, PROTECTED_BRANCH at runtime, no commit', async (t) => {
  const protectedNames = ['main', 'master', 'production', 'prod', 'gh-pages', 'release/2026.10', 'deploy/prod', 'MAIN', 'Release/V1'];
  for (const name of protectedNames) {
    assert.equal(isProtectedBranch(name), true, `isProtectedBranch(${name}) must be true`);
  }
  assert.equal(isProtectedBranch('feature/test'), false);

  const fixture = await makeAcceptanceFixture({ branch: 'main', autonomous: false });
  try {
    // (a) config load rejects every protected branch
    for (const name of protectedNames) {
      assertInvalidConfig(
        () => loadRuntimeConfig(rawConfigWithAutonomous(
          fixture.root,
          makeAutonomousBlock({ projectId: fixture.projectId, branch: name }),
          `-${name.replace(/[^a-z0-9]/gi, '-')}`,
        )),
        `P5 config protected branch ${name}`,
      );
    }

    // (b) runtime defence-in-depth: protected branch reaches the policy check
    const protectedBlock = makeAutonomousBlock({ projectId: fixture.projectId, branch: 'main' });
    const stack = await fixture.makeStack(protectedBlock, { handcrafted: true });
    assert.equal(stack.config.autonomous.enabled, true);

    const direct = await capturePolicyOutcome(fixture.project, fixture.workspace, stack.config, {
      branch: 'main',
      status: makeStatusStub({ head: fixture.head() }),
    });
    assert.ok(
      policyCodes(direct).includes('PROTECTED_BRANCH'),
      `P5 runtime policy must produce PROTECTED_BRANCH, got ${JSON.stringify(policyCodes(direct))}`,
    );

    fixture.write('apps/app.txt', 'app v2 - P5 runtime protected branch\n');
    const args = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
      paths: ['apps/app.txt'],
      message: 'feat: P5 protected branch runtime',
    };
    const outcome = await assertPlanAndUploadBlocked({
      t,
      fixture,
      stack,
      args,
      expectedCodes: ['PROTECTED_BRANCH'],
      label: 'P5-runtime',
    });
    if (outcome.skipped) return;
    assert.equal(outcome.uploadError.code, 'PROTECTED_BRANCH');
    assert.equal(fixture.branchOfHead(), 'main');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('P6 example-paper: INVALID_CONFIG at load, PROJECT_WRITE_FORBIDDEN at runtime, no commit', async (t) => {
  const fixture = await makeAcceptanceFixture({
    projectId: 'example-paper',
    branch: 'feature/example-paper-model',
    autonomous: false,
  });
  try {
    // (a) config load hard-rejects the example-paper project
    assertInvalidConfig(
      () => loadRuntimeConfig(rawConfigWithAutonomous(
        fixture.root,
        makeAutonomousBlock({ projectId: 'example-paper', branch: 'feature/example-paper-model' }),
        '-example-paper',
      )),
      'P6 config example-paper',
    );

    // (b) runtime hard block even if a config object somehow bypasses the loader
    const block = makeAutonomousBlock({ projectId: 'example-paper', branch: 'feature/example-paper-model' });
    const stack = await fixture.makeStack(block, { handcrafted: true });

    const direct = await capturePolicyOutcome(fixture.project, fixture.workspace, stack.config, {
      branch: 'feature/example-paper-model',
      status: makeStatusStub({ head: fixture.head() }),
    });
    assert.ok(
      policyCodes(direct).includes('PROJECT_WRITE_FORBIDDEN'),
      `P6 runtime policy must produce PROJECT_WRITE_FORBIDDEN, got ${JSON.stringify(policyCodes(direct))}`,
    );

    fixture.write('apps/app.txt', 'app v2 - P6 example-paper runtime\n');
    const args = {
      projectId: 'example-paper',
      workspaceId: fixture.workspaceId,
      paths: ['apps/app.txt'],
      message: 'feat: P6 example-paper runtime',
    };
    const outcome = await assertPlanAndUploadBlocked({
      t,
      fixture,
      stack,
      args,
      expectedCodes: ['PROJECT_WRITE_FORBIDDEN'],
      label: 'P6-runtime',
    });
    if (outcome.skipped) return;
    assert.equal(outcome.uploadError.code, 'PROJECT_WRITE_FORBIDDEN');
    assert.equal(fixture.head(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});
