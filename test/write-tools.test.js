import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteTools } from '../src/write-tools.js';
import { makeAudit, removeTempDir } from './helpers.js';

function fakeWriteService() {
  return {
    async prepareCommit() {
      return { kind: 'commit', planDigest: 'a'.repeat(64), files: [], messageHash: 'b'.repeat(64), approvalStatus: 'NOT_AUTHORIZED', executable: false };
    },
    async applyCommit(_project, _workspace, { approvalId }) {
      return { kind: 'commit', approvalId, commitSha: 'c'.repeat(40), approvalStatus: 'CONSUMED' };
    },
    async preparePush() {
      return { kind: 'push', planDigest: 'd'.repeat(64), remoteRef: 'refs/heads/feature/test', expectedRemoteSha: 'e'.repeat(40), approvalStatus: 'NOT_AUTHORIZED', executable: false };
    },
    async applyPush(_project, _workspace, { approvalId }) {
      return { kind: 'push', approvalId, remoteSha: 'f'.repeat(40), remoteRef: 'refs/heads/feature/test', approvalStatus: 'CONSUMED' };
    },
  };
}

function setup() {
  const { dir, audit } = makeAudit();
  const tools = createWriteTools({ writeService: fakeWriteService(), audit });
  return { dir, audit, tools };
}

test('write tools expose prepare as read-only and apply as approval-gated write', async () => {
  const { dir, tools } = setup();
  try {
    assert.deepEqual(tools.map((tool) => tool.name), [
      'git_commit_prepare',
      'git_commit_apply',
      'git_push_prepare',
      'git_push_apply',
    ]);
    for (const tool of tools) assert.equal(tool.parameters.additionalProperties, false);

    const commitPlan = await tools[0].execute({ projectId: 'example-site', workspaceId: 'main', paths: ['a.txt'], message: 'test' });
    assert.equal(commitPlan.readOnly, true);
    assert.equal(commitPlan.writePolicy, 'none');
    assert.equal(commitPlan.approvalStatus, 'NOT_AUTHORIZED');

    const commit = await tools[1].execute({ projectId: 'example-site', workspaceId: 'main', approvalId: 'apr-00000000-0000-0000-0000-000000000000' });
    assert.equal(commit.readOnly, false);
    assert.equal(commit.writePolicy, 'approval_required');
    assert.equal(commit.commitSha, 'c'.repeat(40));

    const pushPlan = await tools[2].execute({ projectId: 'example-site', workspaceId: 'main' });
    assert.equal(pushPlan.readOnly, true);
    assert.equal(pushPlan.writePolicy, 'none');

    const push = await tools[3].execute({ projectId: 'example-site', workspaceId: 'main', approvalId: 'apr-00000000-0000-0000-0000-000000000000' });
    assert.equal(push.readOnly, false);
    assert.equal(push.writePolicy, 'approval_required');
    assert.equal(push.remoteSha, 'f'.repeat(40));
  } finally {
    removeTempDir(dir);
  }
});

test('write tools reject invalid arguments and audit denials', async () => {
  const { dir, audit, tools } = setup();
  try {
    await assert.rejects(
      () => tools[0].execute({ projectId: 'example-site', workspaceId: 'main', paths: ['a.txt'], message: 'test', cwd: 'D:/' }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () => tools[1].execute({ projectId: 'example-site', workspaceId: 'main', approvalId: 'apr-00000000-0000-0000-0000-000000000000', extra: true }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    const result = await audit.query({ projectId: 'example-site' });
    assert.ok(result.entries.some((entry) => entry.decision === 'denied' && entry.tool === 'git_commit_prepare'));
    assert.ok(result.entries.some((entry) => entry.decision === 'denied' && entry.tool === 'git_commit_apply'));
  } finally {
    removeTempDir(dir);
  }
});
