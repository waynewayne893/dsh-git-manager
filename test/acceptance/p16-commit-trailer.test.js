/**
 * P16 - commit trailer correctness:
 *   - default `commitTrailer: true`: final commit message is exactly
 *     `<message>\n\nDSH-Autonomous-Upload: project=... workspace=... branch=...`;
 *   - `commitTrailer: false`: the trailer is NOT appended;
 *   - message/trailer binding is reported consistently between plan and upload.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  makeAcceptanceFixture,
  makeAutonomousBlock,
  sha256Hex,
  skipIfSandboxBlocked,
} from './support/fixture.js';

const EXPECTED_TRAILER = (fixture) => `DSH-Autonomous-Upload: project=${fixture.projectId} workspace=${fixture.workspaceId} branch=${fixture.branch}`;

async function runUpload(fixture, message, t) {
  fixture.write('apps/app.txt', `app v2 - ${message}\n`);
  const planOutcome = await (async () => {
    try {
      return { threw: false, value: await fixture.autonomousService.plan({
        project: fixture.project,
        workspace: fixture.workspace,
        paths: ['apps/app.txt'],
        message,
      }) };
    } catch (error) {
      return { threw: true, error };
    }
  })();
  try {
    const plan = planOutcome.threw ? null : planOutcome.value;
    return {
      plan,
      planError: planOutcome.threw ? planOutcome.error : null,
      upload: await fixture.autonomousService.upload({
        project: fixture.project,
        workspace: fixture.workspace,
        paths: ['apps/app.txt'],
        message,
      }),
    };
  } catch (error) {
    if (skipIfSandboxBlocked(t, error)) return { skipped: true };
    if (planOutcome.threw && skipIfSandboxBlocked(t, planOutcome.error)) return { skipped: true };
    throw error;
  }
}

test('P16 commitTrailer enabled -> exact trailer appended, message binding consistent', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const message = 'feat: P16 trailer enabled';
    // Contract-named helper, checked independently of the service.
    const policyModule = await import('../../src/autonomous-policy.js');
    assert.equal(typeof policyModule.buildUploadTrailer, 'function', 'autonomous-policy.js must export buildUploadTrailer');
    assert.equal(
      policyModule.buildUploadTrailer(fixture.project, fixture.workspace, fixture.branch),
      EXPECTED_TRAILER(fixture),
    );

    const outcome = await runUpload(fixture, message, t);
    if (outcome.skipped) return;
    if (outcome.planError) {
      if (skipIfSandboxBlocked(t, outcome.planError)) return;
      throw outcome.planError;
    }
    const { plan, upload: result } = outcome;
    const trailer = EXPECTED_TRAILER(fixture);
    const finalMessage = `${message}\n\n${trailer}`;

    // plan-side binding
    assert.equal(plan.trailer, trailer);
    assert.equal(plan.message, message);
    assert.equal(plan.finalMessage, finalMessage);
    if (plan.messageHash !== undefined && plan.messageHash !== null) {
      assert.match(String(plan.messageHash), /^[0-9a-f]{64}$/);
    }

    // upload-side binding
    assert.equal(result.trailer, trailer);
    assert.equal(result.message, finalMessage);
    if (result.messageHash !== undefined && result.messageHash !== null) {
      assert.match(String(result.messageHash), /^[0-9a-f]{64}$/);
    }

    // the actual git commit message is exactly the final message
    assert.equal(fixture.commitMessage(result.commitSha), finalMessage);
    const logBody = fixture.gitOut(['log', '-1', '--format=%B', result.commitSha]);
    assert.match(logBody, new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\nDSH-Autonomous-Upload: project=`));
    assert.deepEqual(fixture.commitFiles(result.commitSha), ['apps/app.txt']);
    assert.equal(fixture.remoteSha(), result.commitSha);
    void sha256Hex;
  } finally {
    fixture.cleanup();
  }
});

test('P16 commitTrailer:false -> no trailer appended', async (t) => {
  const fixture = await makeAcceptanceFixture({
    autonomous: makeAutonomousBlock({ projectId: 'example-site', branch: 'feature/test', commitTrailer: false }),
  });
  try {
    const message = 'feat: P16 no trailer';
    const outcome = await runUpload(fixture, message, t);
    if (outcome.skipped) return;
    if (outcome.planError) {
      if (skipIfSandboxBlocked(t, outcome.planError)) return;
      throw outcome.planError;
    }
    const { plan, upload: result } = outcome;
    assert.equal(plan.finalMessage, message, 'commitTrailer:false plan must not append a trailer');
    assert.ok(plan.trailer === null || plan.trailer === undefined, 'commitTrailer:false plan must not report a trailer');
    assert.equal(result.message, message);
    assert.ok(result.trailer === null || result.trailer === undefined, 'commitTrailer:false upload must not report a trailer');
    assert.equal(fixture.commitMessage(result.commitSha), message);
    assert.doesNotMatch(fixture.commitMessage(result.commitSha), /DSH-Autonomous-Upload:/);
  } finally {
    fixture.cleanup();
  }
});
