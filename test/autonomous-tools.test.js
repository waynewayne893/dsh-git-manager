import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GitManagerError } from '../src/errors.js';
import { createAutonomousTools } from '../src/autonomous-tools.js';
import { createAutonomousService } from '../src/autonomous-service.js';
import {
  makeAudit,
  makeAutonomousFixture,
  makeAutonomousRuntimeConfig,
  makeTempDir,
  removeTempDir,
} from './helpers.js';

const REMOTE_BEFORE = 'c'.repeat(40);
const COMMIT_SHA = 'd'.repeat(40);
const PLAN_DIGEST = 'a'.repeat(64);

function fakeRegistry(projectId = 'example-site') {
  const project = {
    id: projectId,
    label: 'Example Site',
    repositoryGroup: 'example-site',
    commonRoot: 'C:\\fixture\\example-site',
    workspace: 'C:\\fixture\\example-site',
    origin: 'https://github.com/example/repo.git',
    anchorCommit: 'e'.repeat(40),
    writePolicy: 'none',
    freeze: false,
    workspaces: [{ id: 'main', label: 'main', root: 'C:\\fixture\\example-site', branch: 'feature/test' }],
  };
  const workspace = project.workspaces[0];
  return {
    project,
    workspace,
    resolveWorkspace(id, workspaceId) {
      assert.equal(id, projectId);
      if (workspaceId !== undefined && workspaceId !== 'main') {
        throw new GitManagerError('UNKNOWN_WORKSPACE', 'unknown workspace');
      }
      return { project, workspace };
    },
  };
}

function allowedPlan() {
  return {
    ok: true,
    kind: 'autonomous-upload-plan',
    projectId: 'example-site',
    workspaceId: 'main',
    branch: 'feature/test',
    head: 'f'.repeat(40),
    origin: 'https://github.com/example/repo.git',
    allowed: true,
    blockedReasons: [],
    policy: { autonomous: true, projectConfigured: true, configuredBranches: ['feature/test'] },
    files: [{ path: 'base.txt', size: 5, sha256: 'b'.repeat(64) }],
    message: 'feat: plan',
    finalMessage: 'feat: plan\n\nDSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test',
    trailer: 'DSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test',
    upstream: { ahead: 0, behind: 0 },
    remoteSha: REMOTE_BEFORE,
    planDigest: PLAN_DIGEST,
    readOnly: true,
    writePolicy: 'autonomous',
    executable: false,
  };
}

function blockedPlan() {
  return {
    ...allowedPlan(),
    allowed: false,
    blockedReasons: [{ code: 'AUTONOMOUS_DISABLED', message: 'autonomous upload is disabled in the plugin config' }],
    files: [],
    planDigest: null,
    remoteSha: null,
  };
}

function uploadedResult() {
  return {
    ok: true,
    kind: 'autonomous-upload',
    projectId: 'example-site',
    workspaceId: 'main',
    branch: 'feature/test',
    parentHead: 'f'.repeat(40),
    commitSha: COMMIT_SHA,
    message: 'feat: upload',
    trailer: 'DSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test',
    files: [{ path: 'base.txt', size: 5, sha256: 'b'.repeat(64) }],
    remoteName: 'origin',
    remoteRef: 'refs/heads/feature/test',
    remoteShaBefore: REMOTE_BEFORE,
    remoteShaAfter: COMMIT_SHA,
    pushed: true,
    pushVerified: true,
    aheadBefore: 0,
    durationMs: 3,
    autonomous: true,
    readOnly: false,
    writePolicy: 'autonomous',
  };
}

function makeFakeService(overrides = {}) {
  const calls = [];
  const service = {
    calls,
    planResult: overrides.planResult ?? allowedPlan(),
    uploadResult: overrides.uploadResult ?? uploadedResult(),
    planError: overrides.planError,
    uploadError: overrides.uploadError,
    async plan(options) {
      calls.push({ method: 'plan', options });
      if (this.planError) throw this.planError;
      return this.planResult;
    },
    async upload(options) {
      calls.push({ method: 'upload', options });
      if (this.uploadError) throw this.uploadError;
      return this.uploadResult;
    },
  };
  return service;
}

function setup(overrides = {}) {
  const { dir, audit } = makeAudit();
  const service = overrides.service ?? makeFakeService(overrides.serviceOptions);
  const registry = overrides.registry ?? fakeRegistry();
  const tools = createAutonomousTools({ autonomousService: service, audit, registry });
  return { dir, audit, service, registry, tools };
}

test('autonomous tools expose the contract names, schema and timeouts', () => {
  const { dir, tools } = setup();
  try {
    assert.deepEqual(tools.map((tool) => tool.name), ['git_upload_plan', 'git_upload']);
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.deepEqual(tool.parameters.required, ['projectId', 'paths', 'message']);
      assert.deepEqual(tool.parameters.properties.projectId.enum, [
        'example-site',
        'example-app',
        'example-model',
        'example-paper',
      ]);
      assert.equal(tool.parameters.properties.paths.minItems, 1);
      assert.equal(tool.parameters.properties.paths.maxItems, 100);
      assert.equal(tool.parameters.properties.paths.items.type, 'string');
      assert.equal(tool.output.schema.type, 'object');
      assert.equal(typeof tool.execute, 'function');
    }
    assert.equal(tools[0].timeoutMs, 60000);
    assert.equal(tools[1].timeoutMs, 120000);
  } finally {
    removeTempDir(dir);
  }
});

test('git_upload_plan returns allowed plans with readOnly labels and an allowed audit record', async () => {
  const { dir, audit, service, tools } = setup();
  try {
    const plan = await tools[0].execute(
      { projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: plan' },
      { agent: { id: 'session-1' } },
    );
    assert.equal(plan.allowed, true);
    assert.equal(plan.readOnly, true);
    assert.equal(plan.writePolicy, 'autonomous');
    assert.equal(plan.executable, false);
    assert.equal(plan.projectLabel, 'Example Site');
    assert.equal(service.calls.length, 1);
    assert.deepEqual(service.calls[0].options.paths, ['base.txt']);

    const result = await audit.query({ projectId: 'example-site' });
    assert.equal(result.chainOk, true);
    assert.equal(result.entries.length, 1);
    const record = result.entries[0];
    assert.equal(record.tool, 'git_upload_plan');
    assert.equal(record.operation, 'autonomous-upload-plan');
    assert.equal(record.decision, 'allowed');
    assert.equal(record.autonomous, true);
    assert.equal(record.projectId, 'example-site');
    assert.equal(record.workspaceId, 'main');
    assert.equal(record.sessionId, 'session-1');
    assert.equal(Number.isInteger(record.durationMs), true);
    assert.equal(record.planDigest, PLAN_DIGEST);
    assert.equal(record.remoteSha, REMOTE_BEFORE);
    assert.equal(record.reason, undefined);
  } finally {
    removeTempDir(dir);
  }
});

test('git_upload_plan returns blocked plans without throwing and audits the denial', async () => {
  const { dir, audit, tools } = setup({ serviceOptions: { planResult: blockedPlan() } });
  try {
    const plan = await tools[0].execute(
      { projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: plan' },
    );
    assert.equal(plan.allowed, false);
    assert.equal(plan.blockedReasons[0].code, 'AUTONOMOUS_DISABLED');
    assert.equal(plan.readOnly, true);
    assert.equal(plan.writePolicy, 'autonomous');

    const result = await audit.query({ projectId: 'example-site' });
    assert.equal(result.chainOk, true);
    const record = result.entries[0];
    assert.equal(record.decision, 'denied');
    assert.equal(record.reason, 'AUTONOMOUS_DISABLED');
    assert.equal(record.autonomous, true);
    assert.equal(record.tool, 'git_upload_plan');
    assert.equal(record.planDigest, undefined);
  } finally {
    removeTempDir(dir);
  }
});

test('git_upload audits verified pushes with commitSha, remoteShaBefore and remoteSha', async () => {
  const { dir, audit, service, tools } = setup();
  try {
    const result = await tools[1].execute(
      { projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: upload' },
      { agent: { id: 'session-2' } },
    );
    assert.equal(result.pushed, true);
    assert.equal(result.pushVerified, true);
    assert.equal(result.commitSha, COMMIT_SHA);
    assert.equal(result.readOnly, false);
    assert.equal(result.writePolicy, 'autonomous');
    assert.equal(result.projectLabel, 'Example Site');
    assert.equal(service.calls[0].method, 'upload');

    const queried = await audit.query({ projectId: 'example-site' });
    assert.equal(queried.chainOk, true);
    const record = queried.entries[0];
    assert.equal(record.tool, 'git_upload');
    assert.equal(record.operation, 'autonomous-upload');
    assert.equal(record.decision, 'allowed');
    assert.equal(record.autonomous, true);
    assert.equal(record.commitSha, COMMIT_SHA);
    assert.equal(record.remoteShaBefore, REMOTE_BEFORE);
    assert.equal(record.remoteSha, COMMIT_SHA);
    assert.equal(record.pushed, true);
    assert.equal(record.sessionId, 'session-2');
  } finally {
    removeTempDir(dir);
  }
});

test('git_upload audits PUSH_FAILED_AFTER_COMMIT denials with the kept commit SHA', async () => {
  const pushFailure = new GitManagerError(
    'PUSH_FAILED_AFTER_COMMIT',
    'push failed after the commit was created; the local commit was kept',
    {
      commitSha: COMMIT_SHA,
      remoteShaBefore: REMOTE_BEFORE,
      exitCode: null,
      stderr: '',
      reason: 'NON_FAST_FORWARD',
    },
  );
  const { dir, audit, tools } = setup({ serviceOptions: { uploadError: pushFailure } });
  try {
    await assert.rejects(
      () => tools[1].execute(
        { projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: fail' },
      ),
      (error) => error === pushFailure,
    );
    const queried = await audit.query({ projectId: 'example-site' });
    assert.equal(queried.chainOk, true);
    const record = queried.entries[0];
    assert.equal(record.tool, 'git_upload');
    assert.equal(record.decision, 'denied');
    assert.equal(record.reason, 'PUSH_FAILED_AFTER_COMMIT');
    assert.equal(record.autonomous, true);
    assert.equal(record.commitSha, COMMIT_SHA);
    assert.equal(record.remoteShaBefore, REMOTE_BEFORE);
    assert.equal(record.localCommitKept, undefined);
  } finally {
    removeTempDir(dir);
  }
});

test('autonomous tools reject malformed arguments and audit the denial', async () => {
  const { dir, audit, tools } = setup();
  try {
    const cases = [
      [null],
      [[]],
      [{}],
      [{ projectId: 'example-site', paths: ['base.txt'], message: 'x', cwd: 'D:/' }],
      [{ projectId: 5, paths: ['base.txt'], message: 'x' }],
      [{ projectId: 'example-site', paths: [], message: 'x' }],
      [{ projectId: 'example-site', paths: ['base.txt'], message: '' }],
      [{ projectId: 'example-site', paths: [5], message: 'x' }],
      [{ projectId: 'example-site', paths: new Array(101).fill('a.txt'), message: 'x' }],
    ];
    for (const [args] of cases) {
      await assert.rejects(
        () => tools[0].execute(args),
        (error) => error.code === 'INVALID_ARGUMENT',
      );
    }
    const queried = await audit.query({});
    assert.equal(queried.chainOk, true);
    assert.equal(queried.entries.length, cases.length);
    for (const record of queried.entries) {
      assert.equal(record.decision, 'denied');
      assert.equal(record.reason, 'INVALID_ARGUMENT');
      assert.equal(record.tool, 'git_upload_plan');
    }
  } finally {
    removeTempDir(dir);
  }
});

test('autonomous audit records keep only the denial code, never secret match details', async () => {
  const secretError = new GitManagerError(
    'SECRET_CONTENT_DETECTED',
    'file content matches a high-confidence secret pattern',
    { path: 'apps/acceptance-notes.txt', pattern: '-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----' },
  );
  const { dir, audit, tools } = setup({ serviceOptions: { uploadError: secretError } });
  try {
    await assert.rejects(
      () => tools[1].execute(
        { projectId: 'example-site', workspaceId: 'main', paths: ['apps/acceptance-notes.txt'], message: 'feat: secret' },
      ),
      (error) => error.code === 'SECRET_CONTENT_DETECTED'
        && error.details?.path === 'apps/acceptance-notes.txt',
    );
    const queried = await audit.query({ projectId: 'example-site' });
    assert.equal(queried.chainOk, true);
    const record = queried.entries[0];
    assert.equal(record.decision, 'denied');
    assert.equal(record.reason, 'SECRET_CONTENT_DETECTED');
    assert.equal(record.path, undefined);
    assert.equal(record.pattern, undefined);
    assert.equal(record.details, undefined);
    assert.equal(JSON.stringify(record).includes('acceptance-notes.txt'), false);
  } finally {
    removeTempDir(dir);
  }
});

test('autonomous tool audit records keep a valid hash chain across plan and upload', async () => {
  const { dir, audit, tools } = setup();
  try {
    await tools[0].execute({ projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: plan' });
    await tools[1].execute({ projectId: 'example-site', workspaceId: 'main', paths: ['base.txt'], message: 'feat: upload' });
    const queried = await audit.query({ projectId: 'example-site' });
    assert.equal(queried.chainOk, true);
    assert.equal(queried.brokenAt.length, 0);
    assert.equal(queried.entries.length, 2);
    assert.deepEqual(queried.entries.map((entry) => entry.decision), ['allowed', 'allowed']);
    assert.equal(queried.entries[0].hash.length, 64);
    assert.equal(queried.entries[1].prevHash, queried.entries[0].hash);
  } finally {
    removeTempDir(dir);
  }
});

test('real temporary repository: tools preview without side effects then upload and audit', async (t) => {
  const fixture = makeAutonomousFixture();
  try {
    if (!fixture.remoteAccess) {
      t.skip('Git remote transport is unavailable under the current sandbox');
      return;
    }
    const config = makeAutonomousRuntimeConfig({
      auditDir: path.join(fixture.root, 'audit'),
      approvalDir: path.join(fixture.root, 'approvals'),
      autonomous: { projects: { 'example-site': { branches: ['feature/test'] } } },
    });
    const service = createAutonomousService({ writeService: fixture.writeService, config });
    const { dir, audit } = makeAudit(path.join(fixture.root, 'tool-audit'));
    const registry = {
      resolveWorkspace() {
        return { project: fixture.project, workspace: fixture.workspace };
      },
    };
    const tools = createAutonomousTools({ autonomousService: service, audit, registry });
    fs.writeFileSync(path.join(fixture.work, 'base.txt'), 'base changed\n');
    const headBefore = fixture.git(['rev-parse', 'HEAD']).trim();
    const remoteBefore = fixture.git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test']).trim();

    const plan = await tools[0].execute({
      projectId: 'example-site',
      workspaceId: 'main',
      paths: ['base.txt'],
      message: 'feat: tool integration',
    });
    assert.equal(plan.allowed, true);
    assert.equal(plan.remoteSha, remoteBefore);
    assert.equal(fixture.git(['rev-parse', 'HEAD']).trim(), headBefore);
    assert.equal(fixture.git(['status', '--porcelain']).trim(), 'M base.txt');
    assert.equal(fixture.git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test']).trim(), remoteBefore);

    const result = await tools[1].execute({
      projectId: 'example-site',
      workspaceId: 'main',
      paths: ['base.txt'],
      message: 'feat: tool integration',
    });
    assert.equal(result.pushed, true);
    assert.equal(
      fixture.git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test']).trim(),
      result.commitSha,
    );
    const queried = await audit.query({ projectId: 'example-site' });
    assert.equal(queried.chainOk, true);
    assert.deepEqual(queried.entries.map((entry) => entry.operation), [
      'autonomous-upload-plan',
      'autonomous-upload',
    ]);
    const uploadRecord = queried.entries[1];
    assert.equal(uploadRecord.decision, 'allowed');
    assert.equal(uploadRecord.commitSha, result.commitSha);
    assert.equal(uploadRecord.remoteSha, result.commitSha);
    assert.equal(uploadRecord.remoteShaBefore, remoteBefore);
    assert.equal(uploadRecord.pushed, true);
    removeTempDir(dir);
  } finally {
    fixture.cleanup();
  }
});

test('autonomous tools can be created with a temp audit dir only', () => {
  const root = makeTempDir('dsh-git-manager-tools-');
  try {
    const tools = createAutonomousTools({
      autonomousService: makeFakeService(),
      audit: makeAudit(path.join(root, 'audit')).audit,
    });
    assert.equal(tools.length, 2);
  } finally {
    removeTempDir(root);
  }
});
