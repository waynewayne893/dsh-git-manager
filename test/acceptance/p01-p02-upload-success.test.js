/**
 * P1 - allowed config: modified tracked file gets committed and pushed; remote
 *      SHA equals the new commit SHA; audit hash chain stays valid.
 * P2 - untracked regular file explicitly listed is committed and pushed.
 *
 * Real temp repo + real local bare remote. Tool-layer entry (P1) and
 * service-layer entry (P2) are covered separately.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  callTool,
  createAcceptanceAudit,
  createAcceptanceToolset,
  makeAcceptanceFixture,
  skipIfSandboxBlocked,
  sha256Hex,
  verifyAuditChains,
} from './support/fixture.js';

function expectedTrailer(fixture) {
  return `DSH-Autonomous-Upload: project=${fixture.projectId} workspace=${fixture.workspaceId} branch=${fixture.branch}`;
}

test('P1 tracked modified file: git_upload commits + pushes, remote SHA == commit SHA, audit chain ok', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const audit = createAcceptanceAudit(fixture.auditDir);
    const toolset = await createAcceptanceToolset({
      autonomousService: fixture.autonomousService,
      writeService: fixture.writeService,
      audit,
      registry: fixture.registry,
    });

    const content = 'app v2 - P1 modified tracked file\n';
    fixture.write('apps/app.txt', content);
    fixture.write('other.txt', 'other v2 - must stay dirty and uncommitted\n');
    const before = fixture.snapshot();
    const message = 'feat: P1 autonomous upload';

    let result;
    try {
      result = await callTool(toolset, 'git_upload', {
        projectId: fixture.projectId,
        workspaceId: fixture.workspaceId,
        paths: ['apps/app.txt'],
        message,
      });
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }

    // Result contract (DESIGN 6.2)
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'autonomous-upload');
    assert.equal(result.projectId, fixture.projectId);
    assert.equal(result.workspaceId, fixture.workspaceId);
    assert.equal(result.branch, fixture.branch);
    assert.equal(result.autonomous, true);
    assert.equal(result.readOnly, false);
    assert.equal(result.writePolicy, 'autonomous');
    assert.equal(result.pushed, true);
    assert.equal(result.pushVerified, true);
    assert.match(result.parentHead, /^[0-9a-f]{40}$/);
    assert.match(result.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(result.parentHead, before.head);
    assert.equal(result.remoteShaBefore, before.remoteSha);
    assert.equal(result.remoteShaAfter, result.commitSha);
    assert.equal(result.aheadBefore, 0);

    const after = fixture.snapshot();
    assert.equal(after.head, result.commitSha, 'local HEAD must be the new commit');
    assert.equal(after.remoteSha, result.commitSha, 'remote branch SHA must equal the commit SHA');
    assert.equal(fixture.remoteRefSha(), result.commitSha, 'bare repo ref must point at the commit');
    assert.match(after.localRefs, new RegExp(result.commitSha));

    // exactly the listed file is committed
    assert.deepEqual(fixture.commitFiles(result.commitSha), ['apps/app.txt']);
    assert.equal(fixture.commitMessage(result.commitSha), `${message}\n\n${expectedTrailer(fixture)}`);

    // result.files hashes match the exact bytes
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].path, 'apps/app.txt');
    assert.equal(result.files[0].size, Buffer.byteLength(content));
    assert.equal(result.files[0].sha256, sha256Hex(content));

    // the unlisted dirty file stayed out of the commit and in the worktree
    assert.match(after.statusRaw, /other\.txt/);
    assert.equal(fixture.read('other.txt'), 'other v2 - must stay dirty and uncommitted\n');

    // post-write bookkeeping: index synced to HEAD, no staged leftovers
    assert.deepEqual(fixture.stagedPaths(), []);
    assert.doesNotMatch(after.statusRaw, /apps\/app\.txt/, 'committed file must not remain modified/untracked');
    assert.equal(fixture.aheadBehind().ahead, 0);

    // P1 also requires the audit hash chain to be intact
    const chain = verifyAuditChains(fixture.auditDir);
    assert.deepEqual(chain.errors, []);
    assert.equal(chain.ok, true, 'audit hash chain must verify after plan+upload');
    assert.ok(chain.totalEntries >= 1, 'git_upload must append an audit record');

    assert.ok(toolset.byName.git_upload);
  } finally {
    fixture.cleanup();
  }
});

test('P2 untracked regular file explicitly listed is committed + pushed', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const content = 'new acceptance note - P2 untracked\n';
    fixture.write('docs/reports/acceptance-note.md', content);
    const before = fixture.snapshot();
    const message = 'docs: P2 add acceptance note';

    let result;
    try {
      result = await fixture.autonomousService.upload({
        project: fixture.project,
        workspace: fixture.workspace,
        paths: ['docs/reports/acceptance-note.md'],
        message,
      });
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'autonomous-upload');
    assert.equal(result.parentHead, before.head);
    assert.equal(result.commitSha, fixture.head());
    assert.equal(fixture.remoteRefSha(), result.commitSha);
    assert.equal(result.remoteShaBefore, before.remoteSha);
    assert.equal(result.remoteShaAfter, result.commitSha);

    assert.deepEqual(fixture.commitFiles(result.commitSha), ['docs/reports/acceptance-note.md']);
    assert.equal(fixture.commitMessage(result.commitSha), `${message}\n\n${expectedTrailer(fixture)}`);
    assert.equal(result.files[0].sha256, sha256Hex(content));
    assert.equal(fixture.read('docs/reports/acceptance-note.md'), content);
    assert.deepEqual(fixture.stagedPaths(), []);
    assert.doesNotMatch(fixture.porcelain(), /acceptance-note\.md/);
  } finally {
    fixture.cleanup();
  }
});
