/**
 * P14 - the local branch already has unpushed commits (ahead > 0 with
 * requireUpstreamInSync default true) -> UNPUSHED_COMMITS_PRESENT, no commit.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertPlanAndUploadBlocked,
  makeAcceptanceFixture,
} from './support/fixture.js';

test('P14 local branch ahead of upstream -> UNPUSHED_COMMITS_PRESENT, no commit', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    // create a local-only commit (never pushed to the bare remote)
    fixture.write('docs/reports/local-only.md', 'local only commit\n');
    fixture.git(['add', '--', 'docs/reports/local-only.md']);
    fixture.git(['commit', '--no-verify', '-m', 'local: unpushed acceptance commit']);
    const localOnlyHead = fixture.head();
    assert.notEqual(localOnlyHead, fixture.initialHead);
    assert.equal(fixture.remoteSha(), fixture.initialHead, 'remote must still be behind');
    assert.deepEqual(fixture.aheadBehind(), { ahead: 1, behind: 0 });

    fixture.write('apps/app.txt', 'app v2 - P14 ahead of upstream\n');
    const before = fixture.snapshot();
    const args = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
      paths: ['apps/app.txt'],
      message: 'feat: P14 must be rejected while ahead',
    };

    const outcome = await assertPlanAndUploadBlocked({
      t,
      fixture,
      args,
      expectedCodes: ['UNPUSHED_COMMITS_PRESENT'],
      label: 'P14',
    });
    if (outcome.skipped) return;
    assert.equal(outcome.uploadError.code, 'UNPUSHED_COMMITS_PRESENT');
    assert.deepEqual(fixture.snapshot(), before, 'P14: denial must not create a commit or move any ref');
    assert.equal(fixture.head(), localOnlyHead);
    assert.equal(fixture.remoteSha(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});
