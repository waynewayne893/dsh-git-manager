import assert from 'node:assert/strict';
import test from 'node:test';
import { createTools } from '../src/tools.js';
import {
  makeAudit,
  makeFakeRepository,
  removeTempDir,
} from './helpers.js';

const config = { maxDiffBytes: 262144 };

function makeFakeProposalService() {
  const proposalId = 'gitprop-test';
  return {
    async prepare(project, workspace) {
      return {
        proposalId,
        digest: 'a'.repeat(64),
        projectId: project.id,
        workspaceId: workspace.id,
        kind: 'update_proposal',
        approvalStatus: 'NOT_AUTHORIZED',
        executable: false,
        risk: { level: 'low', notes: [] },
      };
    },
    async inspect(id) {
      if (id !== proposalId) {
        const error = new Error('proposal is not available in this process');
        error.code = 'PROPOSAL_NOT_FOUND';
        throw error;
      }
      return {
        proposal: {
          proposalId,
          digest: 'a'.repeat(64),
          projectId: 'example-site',
          workspaceId: 'main',
          approvalStatus: 'NOT_AUTHORIZED',
          executable: false,
          risk: { level: 'low', notes: [] },
        },
        valid: true,
        stale: false,
        reasons: [],
        approvalStatus: 'NOT_AUTHORIZED',
        executable: false,
      };
    },
  };
}

function setup() {
  const repository = makeFakeRepository();
  const { dir, audit } = makeAudit();
  const tools = createTools({
    config,
    repository,
    audit,
    proposalService: makeFakeProposalService(),
  });
  return { repository, dir, audit, tools };
}

test('tool surface is exactly the eight read-only tools', () => {
  const { tools, dir } = setup();
  try {
    assert.deepEqual(tools.map((tool) => tool.name), [
      'git_repo_inspect',
      'git_status',
      'git_remote_verify',
      'git_branch_verify',
      'git_diff',
      'git_audit_query',
      'git_update_prepare',
      'git_update_proposal_inspect',
    ]);
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.equal(typeof tool.output.render, 'function');
      assert.ok(!/commit|push|reset|clean|fetch|pull/i.test(tool.name));
    }
  } finally {
    removeTempDir(dir);
  }
});

test('inspect, status, remote and branch tools delegate to the repository service', async () => {
  const { repository, dir, tools } = setup();
  try {
    const inspect = await tools[0].execute({ projectId: 'example-site', workspaceId: 'main' });
    assert.equal(inspect.projectLabel, 'Example Site');
    assert.equal(repository.calls.at(-1).method, 'inspect');

    const status = await tools[1].execute({ projectId: 'example-site', workspaceId: 'preview' });
    assert.equal(status.readOnly, true);
    assert.equal(repository.calls.at(-1).method, 'status');

    const remote = await tools[2].execute({ projectId: 'example-app' });
    assert.equal(remote.inSync, true);
    assert.equal(repository.calls.at(-1).method, 'remoteVerify');

    const branch = await tools[3].execute({ projectId: 'example-model' });
    assert.equal(branch.branchMatches, true);
    assert.equal(repository.calls.at(-1).method, 'branchVerify');
  } finally {
    removeTempDir(dir);
  }
});

test('diff validates mode, revision, paths and forwards only safe paths', async () => {
  const { repository, dir, tools } = setup();
  try {
    const result = await tools[4].execute({
      projectId: 'example-site',
      workspaceId: 'main',
      mode: 'range',
      from: 'HEAD~1',
      to: 'HEAD',
      paths: ['src/a.ts'],
    });
    assert.equal(result.paths[0], 'src/a.ts');
    const call = repository.calls.at(-1);
    assert.equal(call.method, 'diff');
    assert.deepEqual(call.options.paths, ['src/a.ts']);
    assert.equal(call.options.mode, 'range');

    await assert.rejects(
      () => tools[4].execute({
        projectId: 'example-site',
        workspaceId: 'main',
        mode: 'range',
      }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () => tools[4].execute({
        projectId: 'example-site',
        workspaceId: 'main',
        mode: 'unstaged',
        paths: ['C:\\Windows\\win.ini'],
      }),
      (error) => error.code === 'INVALID_PATH',
    );
  } finally {
    removeTempDir(dir);
  }
});

test('all successful tool results expose readOnly and writePolicy', async () => {
  const { tools, dir } = setup();
  try {
    const calls = [
      [0, { projectId: 'example-site', workspaceId: 'main' }],
      [1, { projectId: 'example-site', workspaceId: 'main' }],
      [2, { projectId: 'example-site', workspaceId: 'main' }],
      [3, { projectId: 'example-site', workspaceId: 'main' }],
      [4, { projectId: 'example-site', workspaceId: 'main', mode: 'unstaged' }],
      [5, { projectId: 'example-site', limit: 10 }],
      [6, { projectId: 'example-site', workspaceId: 'main' }],
      [7, { proposalId: 'gitprop-test' }],
    ];
    for (const [index, args] of calls) {
      const result = await tools[index].execute(args);
      assert.equal(result.readOnly, true, `${tools[index].name} readOnly`);
      assert.equal(result.writePolicy, 'none', `${tools[index].name} writePolicy`);
    }
  } finally {
    removeTempDir(dir);
  }
});

test('schema-level extra argument denial is audited', async () => {
  const { tools, audit, dir } = setup();
  try {
    await assert.rejects(
      () => tools[0].execute({
        projectId: 'example-site',
        workspaceId: 'main',
        cwd: 'D:/',
      }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );

    const result = await audit.query({ projectId: 'example-site' });
    assert.equal(result.chainOk, true);
    const denied = result.entries.find((entry) => (
      entry.decision === 'denied'
      && entry.tool === 'git_repo_inspect'
      && entry.reason === 'INVALID_ARGUMENT'
    ));
    assert.ok(denied, 'schema-level denial must be audited');
  } finally {
    removeTempDir(dir);
  }
});

test('proposal tools reject malformed calls and audit denials', async () => {
  const { tools, audit, dir } = setup();
  try {
    await assert.rejects(
      () => tools[6].execute({
        projectId: 'example-site',
        workspaceId: 'main',
        cwd: 'D:/',
      }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () => tools[7].execute({ proposalId: 'not-a-proposal' }),
      (error) => error.code === 'PROPOSAL_NOT_FOUND',
    );

    const projectAudit = await audit.query({ projectId: 'example-site' });
    assert.ok(projectAudit.entries.some((entry) => (
      entry.decision === 'denied'
      && entry.tool === 'git_update_prepare'
      && entry.reason === 'INVALID_ARGUMENT'
    )));

    const systemAudit = await audit.query({ projectId: '_system' });
    assert.ok(systemAudit.entries.some((entry) => (
      entry.decision === 'denied'
      && entry.tool === 'git_update_proposal_inspect'
      && entry.reason === 'PROPOSAL_NOT_FOUND'
    )));
  } finally {
    removeTempDir(dir);
  }
});

test('default proposal service is wired into createTools', async () => {
  const head = 'a'.repeat(40);
  const repository = {
    async inspect() {
      return { ok: true, branchMatches: true, head, branch: 'main' };
    },
    async status() {
      return {
        ok: true,
        branchMatches: true,
        head,
        branch: 'main',
        dirty: true,
        counts: {
          modified: 1,
          added: 0,
          deleted: 0,
          renamed: 0,
          copied: 0,
          typeChanged: 0,
          staged: 0,
          unstaged: 1,
          untracked: 0,
          conflicted: 0,
        },
        entries: [{ path: 'src/a.ts', kind: 'modified', xy: '.M' }],
        branchInfo: { ahead: 0, behind: 0 },
      };
    },
    async remoteVerify() {
      return { ok: true, branchExists: true, remoteSha: head };
    },
    async diff() {
      return { diff: 'diff --git a/src/a.ts b/src/a.ts\n+hello\n', bytes: 36, truncated: false };
    },
  };
  const { dir, audit } = makeAudit();
  try {
    const tools = createTools({ config, repository, audit });
    const proposal = await tools[6].execute({ projectId: 'example-site', workspaceId: 'main' });
    assert.equal(proposal.kind, 'update_proposal');
    assert.equal(proposal.suggested.operation, 'review_only');
    assert.equal(proposal.approvalStatus, 'NOT_AUTHORIZED');
    assert.equal(proposal.executable, false);
    assert.equal(proposal.readOnly, true);
    assert.equal(proposal.writePolicy, 'none');
  } finally {
    removeTempDir(dir);
  }
});

test('proposal audit records contain only identifiers, digest and risk', async () => {
  const { tools, audit, dir } = setup();
  try {
    const prepared = await tools[6].execute({ projectId: 'example-site', workspaceId: 'main' });
    const inspected = await tools[7].execute({ proposalId: prepared.proposalId });
    assert.equal(inspected.valid, true);

    const result = await audit.query({ projectId: 'example-site' });
    const prepareEntry = result.entries.find((entry) => entry.tool === 'git_update_prepare');
    assert.equal(prepareEntry.proposalId, prepared.proposalId);
    assert.equal(prepareEntry.proposalDigest, prepared.digest);
    assert.equal(prepareEntry.riskLevel, 'low');
    assert.equal(prepareEntry.diff, undefined);

    const inspectEntry = result.entries.find((entry) => entry.tool === 'git_update_proposal_inspect');
    assert.equal(inspectEntry.proposalId, prepared.proposalId);
    assert.equal(inspectEntry.proposalValid, true);
    assert.equal(inspectEntry.proposal, undefined);
  } finally {
    removeTempDir(dir);
  }
});

test('audit query returns a bounded read-only result and appends its own record', async () => {
  const { dir, tools } = setup();
  try {
    await tools[0].execute({ projectId: 'example-site', workspaceId: 'main' });
    const result = await tools[5].execute({ projectId: 'example-site', limit: 10 });
    assert.equal(result.readOnly, true);
    assert.equal(result.chainOk, true);
    assert.ok(result.entries.length >= 1);
    assert.ok(result.entries.every((entry) => entry.tool !== undefined));
  } finally {
    removeTempDir(dir);
  }
});

test('unknown arguments, unknown projects and arbitrary cwd are rejected', async () => {
  const { dir, tools } = setup();
  try {
    await assert.rejects(
      () => tools[0].execute({ projectId: 'example-site', cwd: 'D:\\' }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () => tools[0].execute({ projectId: 'not-registered' }),
      (error) => error.code === 'UNKNOWN_PROJECT',
    );
    await assert.rejects(
      () => tools[1].execute({ projectId: 'example-site', workspaceId: 'not-registered' }),
      (error) => error.code === 'UNKNOWN_WORKSPACE',
    );
  } finally {
    removeTempDir(dir);
  }
});

test('output renderer returns a text content block', () => {
  const { tools, dir } = setup();
  try {
    const output = tools[0].output.render({}, { ok: true });
    assert.equal(output[0].type, 'text');
    assert.match(output[0].text, /"ok": true/);
  } finally {
    removeTempDir(dir);
  }
});
