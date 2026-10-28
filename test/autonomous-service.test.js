import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAutonomousService, isBlockingCode, BLOCKING_CODES } from '../src/autonomous-service.js';
import { createSecretScanner } from '../src/autonomous-policy.js';
import { loadRuntimeConfig } from '../src/config.js';
import { acquireWriteLock } from '../src/write-lock.js';
import {
  makeAutonomousFixture,
  makeAutonomousRuntimeConfig,
  makeTempDir,
  removeTempDir,
} from './helpers.js';

const HEAD = 'b'.repeat(40);
const REMOTE_SHA = 'd'.repeat(40);
const COMMIT_SHA = 'e'.repeat(40);
const PLAN_DIGEST = 'f'.repeat(64);

function makeStatus(ahead = 0, behind = 0) {
  return {
    branch: { head: 'feature/test', oid: HEAD, upstream: 'origin/feature/test', ahead, behind },
    counts: { staged: 0, conflicted: 0 },
    entries: [],
    dirty: false,
  };
}

function makeProject(overrides = {}) {
  return {
    id: 'example-site',
    label: 'Example Site',
    repositoryGroup: 'example-site',
    commonRoot: 'C:\\fixture\\example-site',
    workspace: 'C:\\fixture\\example-site',
    origin: 'https://github.com/example/repo.git',
    anchorCommit: 'a'.repeat(40),
    writePolicy: 'none',
    freeze: false,
    workspaces: [{ id: 'main', label: 'main', root: 'C:\\fixture\\example-site', branch: 'feature/test' }],
    ...overrides,
  };
}

function workspaceOf(project, overrides = {}) {
  return { ...project.workspaces[0], ...overrides };
}

function makeError(code, message = code, details = undefined) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function makeFakeWriteService(options = {}) {
  const calls = [];
  const state = { preparePushCount: 0 };
  const service = {
    calls,
    head: options.head ?? HEAD,
    remoteSha: options.remoteSha ?? REMOTE_SHA,
    commitSha: options.commitSha ?? COMMIT_SHA,
    async inspect(_project, workspace) {
      calls.push({ method: 'inspect' });
      if (options.inspectError) throw options.inspectError;
      return {
        branch: workspace.branch,
        head: options.head ?? HEAD,
        origin: 'https://github.com/example/repo.git',
        status: makeStatus(options.ahead ?? 0, options.behind ?? 0),
      };
    },
    async prepareCommit(_project, workspace, prepareOptions) {
      calls.push({ method: 'prepareCommit', options: prepareOptions });
      if (options.prepareCommitError) throw options.prepareCommitError;
      const files = prepareOptions.paths.map((item) => ({
        path: item,
        size: options.fileSize ?? 5,
        sha256: 'c'.repeat(64),
      }));
      return {
        kind: 'commit',
        head: options.head ?? HEAD,
        branch: workspace.branch,
        files,
        message: prepareOptions.message,
        messageHash: 'a'.repeat(64),
        planDigest: PLAN_DIGEST,
        approvalStatus: 'NOT_AUTHORIZED',
      };
    },
    async preparePush(_project, workspace, pushOptions) {
      const index = state.preparePushCount;
      state.preparePushCount += 1;
      calls.push({ method: 'preparePush', options: pushOptions });
      const queued = options.preparePushErrors?.[index];
      if (queued) throw queued;
      return {
        kind: 'push',
        head: options.commitSha ?? COMMIT_SHA,
        branch: workspace.branch,
        remoteName: 'origin',
        remoteRef: `refs/heads/${workspace.branch}`,
        expectedRemoteSha: options.remoteSha ?? REMOTE_SHA,
      };
    },
    async readRemoteRef(_project, workspace) {
      calls.push({ method: 'readRemoteRef' });
      if (options.readRemoteRefError) throw options.readRemoteRefError;
      return {
        remoteName: 'origin',
        remoteRef: `refs/heads/${workspace.branch}`,
        remoteSha: options.remoteSha ?? REMOTE_SHA,
      };
    },
    async executePreparedCommit(_project, workspace, plan) {
      calls.push({ method: 'executePreparedCommit', plan });
      if (options.executeCommitError) throw options.executeCommitError;
      return {
        kind: 'commit',
        parent: plan.head,
        commitSha: options.commitSha ?? COMMIT_SHA,
        files: plan.files,
        message: plan.message,
        branch: workspace.branch,
        readOnly: false,
      };
    },
    async executePreparedPush(_project, _workspace, plan) {
      calls.push({ method: 'executePreparedPush', plan });
      if (options.executePushError) throw options.executePushError;
      return {
        kind: 'push',
        remoteName: 'origin',
        remoteRef: plan.remoteRef,
        remoteSha: plan.head,
        head: plan.head,
        readOnly: false,
      };
    },
  };
  return service;
}

function enabledConfig(autonomous = {}) {
  const { projects, ...rest } = autonomous;
  return makeAutonomousRuntimeConfig({
    autonomous: {
      ...rest,
      projects: {
        'example-site': { branches: ['feature/test'] },
        ...(projects ?? {}),
      },
    },
  });
}

async function expectBlocked(service, project, workspace, paths, code) {
  const result = await service.plan({ project, workspace, paths, message: 'feat: blocked' });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'autonomous-upload-plan');
  assert.equal(result.allowed, false, `expected blocked plan with ${code}`);
  assert.equal(result.files.length, 0);
  assert.equal(result.planDigest, null);
  assert.equal(result.readOnly, true);
  assert.equal(result.writePolicy, 'autonomous');
  assert.equal(result.executable, false);
  assert.equal(result.blockedReasons.length, 1);
  assert.equal(result.blockedReasons[0].code, code);
  assert.equal(typeof result.blockedReasons[0].message, 'string');
  return result;
}

test('BLOCKING_CODES covers autonomous, repo and state-level plan denials', () => {
  assert.equal(Object.isFrozen(BLOCKING_CODES), true);
  for (const code of [
    'AUTONOMOUS_DISABLED',
    'AUTONOMOUS_BRANCH_NOT_ALLOWED',
    'PROJECT_WRITE_FORBIDDEN',
    'PROTECTED_BRANCH',
    'SECRET_CONTENT_DETECTED',
    'SENSITIVE_PATH_BLOCKED',
    'UNPUSHED_COMMITS_PRESENT',
    'REMOTE_AHEAD',
    'STAGED_CHANGES_PRESENT',
    'NON_FAST_FORWARD',
    'REMOTE_SHA_MISMATCH',
  ]) {
    assert.equal(isBlockingCode(code), true, code);
  }
  for (const code of ['INVALID_ARGUMENT', 'GIT_FAILED', 'ABORTED', 'INTERNAL_ERROR']) {
    assert.equal(isBlockingCode(code), false, code);
  }
  assert.equal(isBlockingCode('REPO_ROOT_MISMATCH'), true);
});

test('plan returns an allowed preview with trailer, hashes and policy overrides', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  {
    const writeService = makeFakeWriteService();
    const service = createAutonomousService({ writeService, config });
    const result = await service.plan({
      project,
      workspace,
      paths: ['base.txt', 'src/app.ts'],
      message: '  feat: autonomous upload  ',
    });

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'autonomous-upload-plan');
    assert.equal(result.projectId, 'example-site');
    assert.equal(result.workspaceId, 'main');
    assert.equal(result.branch, 'feature/test');
    assert.equal(result.head, HEAD);
    assert.equal(result.origin, 'https://github.com/example/repo.git');
    assert.equal(result.allowed, true);
    assert.deepEqual(result.blockedReasons, []);
    assert.deepEqual(result.files, [
      { path: 'base.txt', size: 5, sha256: 'c'.repeat(64) },
      { path: 'src/app.ts', size: 5, sha256: 'c'.repeat(64) },
    ]);
    assert.equal(result.message, 'feat: autonomous upload');
    assert.equal(
      result.trailer,
      'DSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test',
    );
    assert.equal(result.finalMessage, `feat: autonomous upload\n\n${result.trailer}`);
    assert.deepEqual(result.upstream, { ahead: 0, behind: 0 });
    assert.equal(result.remoteSha, REMOTE_SHA);
    assert.equal(result.planDigest, PLAN_DIGEST);
    assert.equal(result.readOnly, true);
    assert.equal(result.writePolicy, 'autonomous');
    assert.equal(result.executable, false);
    assert.equal(result.policy.autonomous, true);
    assert.equal(result.policy.projectConfigured, true);
    assert.deepEqual(result.policy.configuredBranches, ['feature/test']);
    assert.equal(result.policy.requireUpstreamInSync, true);
    assert.equal(result.policy.secretScan, true);
    assert.equal(result.policy.commitTrailer, true);
    assert.deepEqual(result.policy.matchedPathPrefixes, []);

    const methods = writeService.calls.map((call) => call.method);
    assert.deepEqual(methods, ['inspect', 'prepareCommit', 'preparePush']);
    const prepare = writeService.calls[1].options;
    assert.deepEqual(prepare.policyOverride, { mode: 'feature_only' });
    assert.equal(typeof prepare.contentScanner, 'function');
    assert.equal(prepare.message, result.finalMessage);
    assert.deepEqual(writeService.calls[2].options.policyOverride, { mode: 'feature_only' });
  }
});

test('plan answers AUTONOMOUS_DISABLED without any Git call', async () => {
  const root = makeTempDir('dsh-git-manager-autonomous-service-');
  try {
    const config = loadRuntimeConfig({ enabled: true, auditDir: path.join(root, 'audit'), approvalDir: path.join(root, 'approvals') });
    const writeService = makeFakeWriteService();
    const service = createAutonomousService({ writeService, config });
    const result = await expectBlocked(service, makeProject(), workspaceOf(makeProject()), ['base.txt'], 'AUTONOMOUS_DISABLED');
    assert.equal(result.policy.autonomous, false);
    assert.equal(result.branch, 'feature/test');
    assert.equal(writeService.calls.length, 0);
  } finally {
    removeTempDir(root);
  }
});

test('plan reports policy, state and content denials as blocked reasons', async () => {
  const project = makeProject();
  const workspace = workspaceOf(project);
  const paperProject = makeProject({ id: 'example-paper' });
  const paperWorkspace = workspaceOf(paperProject);
  const mainProject = makeProject({
    workspaces: [{ id: 'main', label: 'main', root: 'C:\\fixture\\example-site', branch: 'main' }],
  });
  const mainWorkspace = workspaceOf(mainProject);

  const cases = [
    {
      label: 'example-paper hard block',
      project: paperProject,
      workspace: paperWorkspace,
      paths: ['base.txt'],
      config: {
        approvalDir: path.join(makeTempDir('dsh-autonomous-cfg-'), 'approvals'),
        autonomous: {
          enabled: true,
          requireUpstreamInSync: true,
          secretScan: true,
          commitTrailer: true,
          maxTotalBytes: 26214400,
          projects: { 'example-paper': { branches: ['feature/test'], pathPrefixes: null, maxFiles: 100 } },
        },
      },
      code: 'PROJECT_WRITE_FORBIDDEN',
    },
    {
      label: 'project not configured',
      project: makeProject({ id: 'example-app' }),
      workspace: workspaceOf(makeProject({ id: 'example-app' })),
      paths: ['base.txt'],
      config: enabledConfig(),
      code: 'AUTONOMOUS_PROJECT_NOT_ALLOWED',
    },
    {
      label: 'branch not allowed',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig({ projects: { 'example-site': { branches: ['other/branch'] } } }),
      code: 'AUTONOMOUS_BRANCH_NOT_ALLOWED',
    },
    {
      label: 'protected branch',
      project: mainProject,
      workspace: mainWorkspace,
      paths: ['base.txt'],
      config: {
        approvalDir: path.join(makeTempDir('dsh-autonomous-cfg-'), 'approvals'),
        autonomous: {
          enabled: true,
          requireUpstreamInSync: true,
          secretScan: true,
          commitTrailer: true,
          maxTotalBytes: 26214400,
          projects: { 'example-site': { branches: ['main'], pathPrefixes: null, maxFiles: 100 } },
        },
      },
      code: 'PROTECTED_BRANCH',
    },
    {
      label: 'local ahead',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ ahead: 1 }),
      code: 'UNPUSHED_COMMITS_PRESENT',
    },
    {
      label: 'remote ahead',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ behind: 1 }),
      code: 'REMOTE_AHEAD',
    },
    {
      label: 'inspect state denial',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ inspectError: makeError('STAGED_CHANGES_PRESENT') }),
      code: 'STAGED_CHANGES_PRESENT',
    },
    {
      label: 'path prefix denial',
      project,
      workspace,
      paths: ['src/app.ts'],
      config: enabledConfig({ projects: { 'example-site': { branches: ['feature/test'], pathPrefixes: ['apps/'] } } }),
      code: 'AUTONOMOUS_PATH_NOT_ALLOWED',
    },
    {
      label: 'sensitive path',
      project,
      workspace,
      paths: ['.env'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ prepareCommitError: makeError('SENSITIVE_PATH_BLOCKED') }),
      code: 'SENSITIVE_PATH_BLOCKED',
    },
    {
      label: 'secret content',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({
        prepareCommitError: makeError('SECRET_CONTENT_DETECTED', 'secret', { path: 'base.txt', pattern: '\\bgh' }),
      }),
      code: 'SECRET_CONTENT_DETECTED',
    },
    {
      label: 'too many files',
      project,
      workspace,
      paths: ['base.txt', 'other.txt'],
      config: enabledConfig({ projects: { 'example-site': { branches: ['feature/test'], maxFiles: 1 } } }),
      code: 'AUTONOMOUS_TOO_MANY_FILES',
    },
    {
      label: 'total size',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig({ maxTotalBytes: 1024 }),
      writeService: makeFakeWriteService({ fileSize: 2048 }),
      code: 'AUTONOMOUS_TOTAL_SIZE_EXCEEDED',
    },
    {
      label: 'non fast forward',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ preparePushErrors: [makeError('NON_FAST_FORWARD')] }),
      code: 'NON_FAST_FORWARD',
    },
    {
      label: 'remote drift',
      project,
      workspace,
      paths: ['base.txt'],
      config: enabledConfig(),
      writeService: makeFakeWriteService({ preparePushErrors: [makeError('REMOTE_SHA_MISMATCH')] }),
      code: 'REMOTE_SHA_MISMATCH',
    },
  ];

  for (const item of cases) {
    const writeService = item.writeService ?? makeFakeWriteService();
    const service = createAutonomousService({ writeService, config: item.config });
    try {
      await expectBlocked(service, item.project, item.workspace, item.paths, item.code);
    } catch (error) {
      error.message = `${item.label}: ${error.message}`;
      throw error;
    }
  }
});

test('plan still throws INVALID_ARGUMENT and path errors for malformed input', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  const service = createAutonomousService({ writeService: makeFakeWriteService(), config });
  const bad = [
    { paths: [], code: 'INVALID_ARGUMENT' },
    { paths: ['base.txt', 'base.txt'], code: 'INVALID_ARGUMENT' },
    { paths: ['../outside'], code: 'INVALID_PATH' },
    { paths: ['C:/Windows/win.ini'], code: 'INVALID_PATH' },
    { paths: ['.git/config'], code: 'INVALID_PATH' },
    { message: '', code: 'INVALID_ARGUMENT' },
    { message: 'x'.repeat(2001), code: 'INVALID_ARGUMENT' },
    { message: 'bad\u0001message', code: 'INVALID_ARGUMENT' },
  ];
  for (const item of bad) {
    await assert.rejects(
      () => service.plan({
        project,
        workspace,
        paths: item.paths ?? ['base.txt'],
        message: item.message ?? 'feat: invalid',
      }),
      (error) => error.code === item.code,
    );
  }
  await assert.rejects(
    () => service.plan({ project: null, workspace, paths: ['base.txt'], message: 'feat: invalid' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
});

test('plan honors commitTrailer and secretScan off switches', async () => {
  const config = enabledConfig({ commitTrailer: false, secretScan: false });
  const project = makeProject();
  const workspace = workspaceOf(project);
  const writeService = makeFakeWriteService();
  const service = createAutonomousService({ writeService, config });
  const result = await service.plan({ project, workspace, paths: ['base.txt'], message: 'feat: no trailer' });
  {
    assert.equal(result.allowed, true);
    assert.equal(result.message, 'feat: no trailer');
    assert.equal(result.finalMessage, 'feat: no trailer');
    assert.equal(result.trailer, null);
    assert.equal(result.policy.secretScan, false);
    assert.equal(result.policy.commitTrailer, false);
    const prepare = writeService.calls.find((call) => call.method === 'prepareCommit').options;
    assert.equal(prepare.message, 'feat: no trailer');
    assert.equal(prepare.contentScanner, undefined);
  }
});

test('upload commits, pushes and verifies the remote SHA', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  const writeService = makeFakeWriteService();
  const service = createAutonomousService({ writeService, config });
  const result = await service.upload({
    project,
    workspace,
    paths: ['base.txt'],
    message: 'feat: autonomous upload',
  });
  {
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'autonomous-upload');
    assert.equal(result.branch, 'feature/test');
    assert.equal(result.parentHead, HEAD);
    assert.equal(result.commitSha, COMMIT_SHA);
    assert.equal(result.message, `feat: autonomous upload\n\n${result.trailer}`);
    assert.deepEqual(result.files, [{ path: 'base.txt', size: 5, sha256: 'c'.repeat(64) }]);
    assert.equal(result.remoteName, 'origin');
    assert.equal(result.remoteRef, 'refs/heads/feature/test');
    assert.equal(result.remoteShaBefore, REMOTE_SHA);
    assert.equal(result.remoteShaAfter, COMMIT_SHA);
    assert.equal(result.pushed, true);
    assert.equal(result.pushVerified, true);
    assert.equal(result.aheadBefore, 0);
    assert.equal(Number.isInteger(result.durationMs), true);
    assert.equal(result.autonomous, true);
    assert.equal(result.readOnly, false);
    assert.equal(result.writePolicy, 'autonomous');

    const methods = writeService.calls.map((call) => call.method);
    assert.deepEqual(methods, [
      'inspect',
      'prepareCommit',
      'readRemoteRef',
      'executePreparedCommit',
      'preparePush',
      'executePreparedPush',
    ]);
    assert.equal(writeService.calls[2].method, 'readRemoteRef');
    assert.equal(writeService.calls[4].options.expectedRemoteSha, REMOTE_SHA);
    assert.equal(writeService.calls[4].options.policyOverride.mode, 'feature_only');

    const second = await service.upload({
      project,
      workspace,
      paths: ['base.txt'],
      message: 'feat: second upload',
    });
    assert.equal(second.pushed, true);
  }
});

test('upload denies without any Git write or remote call when disabled', async () => {
  const root = makeTempDir('dsh-git-manager-autonomous-service-');
  try {
    const config = loadRuntimeConfig({ enabled: true, auditDir: path.join(root, 'audit'), approvalDir: path.join(root, 'approvals') });
    const writeService = makeFakeWriteService();
    const service = createAutonomousService({ writeService, config });
    await assert.rejects(
      () => service.upload({ project: makeProject(), workspace: workspaceOf(makeProject()), paths: ['base.txt'], message: 'feat: disabled' }),
      (error) => error.code === 'AUTONOMOUS_DISABLED',
    );
    assert.equal(writeService.calls.length, 0);
    assert.equal(fs.existsSync(path.join(root, 'approvals')), false);
  } finally {
    removeTempDir(root);
  }
});

test('upload propagates blocked plans before creating a commit', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  const writeService = makeFakeWriteService({ ahead: 1 });
  const service = createAutonomousService({ writeService, config });
  {
    await assert.rejects(
      () => service.upload({ project, workspace, paths: ['base.txt'], message: 'feat: ahead' }),
      (error) => error.code === 'UNPUSHED_COMMITS_PRESENT'
        && Array.isArray(error.details?.blockedReasons),
    );
    assert.equal(writeService.calls.some((call) => call.method === 'executePreparedCommit'), false);
  }
});

test('upload reports WRITE_BUSY when the shared project lock is held', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  const writeService = makeFakeWriteService();
  const service = createAutonomousService({ writeService, config });
  let release;
  try {
    release = acquireWriteLock(config.approvalDir, 'example-site-main');
    await assert.rejects(
      () => service.upload({ project, workspace, paths: ['base.txt'], message: 'feat: busy' }),
      (error) => error.code === 'WRITE_BUSY',
    );
    assert.equal(writeService.calls.length, 0);
  } finally {
    if (release) release();
  }
});

test('upload wraps post-commit push failures in PUSH_FAILED_AFTER_COMMIT', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);

  const nonFastForward = makeFakeWriteService({ preparePushErrors: [makeError('NON_FAST_FORWARD')] });
  const serviceOne = createAutonomousService({ writeService: nonFastForward, config });
  {
    await assert.rejects(
      () => serviceOne.upload({ project, workspace, paths: ['base.txt'], message: 'feat: push fail' }),
      (error) => error.code === 'PUSH_FAILED_AFTER_COMMIT'
        && error.details?.commitSha === COMMIT_SHA
        && error.details?.remoteShaBefore === REMOTE_SHA
        && error.details?.reason === 'NON_FAST_FORWARD'
        && !error.message.includes('fatal'),
    );
    assert.equal(nonFastForward.calls.some((call) => call.method === 'executePreparedCommit'), true);
    assert.equal(nonFastForward.calls.some((call) => call.method === 'executePreparedPush'), false);
  }

  const gitFailed = makeFakeWriteService({
    executePushError: makeError('GIT_FAILED', 'Git push failed', { exitCode: 7, stderr: 'remote rejected' }),
  });
  const serviceTwo = createAutonomousService({ writeService: gitFailed, config: enabledConfig() });
  {
    await assert.rejects(
      () => serviceTwo.upload({ project, workspace, paths: ['base.txt'], message: 'feat: push fail' }),
      (error) => error.code === 'PUSH_FAILED_AFTER_COMMIT'
        && error.details?.commitSha === COMMIT_SHA
        && error.details?.exitCode === 7
        && error.details?.stderr === 'remote rejected'
        && error.details?.reason === 'GIT_FAILED',
    );
  }

  const aborted = makeFakeWriteService({ executePushError: makeError('ABORTED') });
  const serviceThree = createAutonomousService({ writeService: aborted, config: enabledConfig() });
  {
    await assert.rejects(
      () => serviceThree.upload({ project, workspace, paths: ['base.txt'], message: 'feat: aborted' }),
      (error) => error.code === 'ABORTED',
    );
  }
});

test('upload preserves SECRET_CONTENT_DETECTED { path, pattern } details', async () => {
  const config = enabledConfig();
  const project = makeProject();
  const workspace = workspaceOf(project);
  const secretPattern = '-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----';
  const secretError = makeError('SECRET_CONTENT_DETECTED', 'file content matches a high-confidence secret pattern', {
    path: 'base.txt',
    pattern: secretPattern,
  });
  const writeService = makeFakeWriteService({ prepareCommitError: secretError });
  const service = createAutonomousService({ writeService, config });
  const fakeKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----';

  const plan = await service.plan({ project, workspace, paths: ['base.txt'], message: 'feat: secret' });
  assert.equal(plan.allowed, false);
  assert.equal(plan.blockedReasons[0].code, 'SECRET_CONTENT_DETECTED');
  assert.deepEqual(Object.keys(plan.blockedReasons[0]).sort(), ['code', 'message']);

  const error = await service.upload({ project, workspace, paths: ['base.txt'], message: 'feat: secret' })
    .then(() => { throw new Error('expected the upload to reject'); }, (rejection) => rejection);
  assert.equal(error.code, 'SECRET_CONTENT_DETECTED');
  assert.equal(error.details?.path, 'base.txt');
  assert.equal(typeof error.details?.pattern, 'string');
  assert.ok(error.details.pattern.length > 0);
  assert.deepEqual(error.details?.blockedReasons, [{
    code: 'SECRET_CONTENT_DETECTED',
    message: error.message,
  }]);
  assert.equal(JSON.stringify(error.details).includes('MIIEfake'), false);
  assert.equal(JSON.stringify(error.details).includes(fakeKey), false);
  assert.equal(error.message.includes('MIIEfake'), false);
});

test('real temporary repository: inspect/prepare/execute commit the exact allowlist', async () => {
  const fixture = makeAutonomousFixture();
  try {
    fs.writeFileSync(path.join(fixture.work, 'base.txt'), 'base changed\n');
    const inspect = await fixture.writeService.inspect(fixture.project, fixture.workspace);
    assert.equal(inspect.branch, 'feature/test');
    assert.equal(inspect.head, fixture.initialHead);
    assert.ok(inspect.status.entries.some((entry) => entry.path === 'base.txt'));

    const plan = await fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
      paths: ['base.txt'],
      message: 'test: direct executor',
      policyOverride: { mode: 'feature_only' },
      contentScanner: createSecretScanner(),
    });
    assert.equal(plan.files.length, 1);
    assert.equal(plan.files[0].path, 'base.txt');
    assert.equal(plan.files[0].sha256.length, 64);

    const committed = await fixture.writeService.executePreparedCommit(fixture.project, fixture.workspace, plan);
    assert.equal(committed.parent, fixture.initialHead);
    assert.equal(committed.commitSha, fixture.git(['rev-parse', 'HEAD']).trim());
    const names = fixture.git(['show', '--pretty=format:', '--name-only', committed.commitSha])
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(names, ['base.txt']);
    assert.equal(fixture.git(['status', '--porcelain']).trim(), '');
  } finally {
    fixture.cleanup();
  }
});

test('real temporary repository: secret scan blocks the exact commit bytes', async () => {
  const fixture = makeAutonomousFixture();
  try {
    const fakeKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----';
    fs.writeFileSync(path.join(fixture.work, 'base.txt'), `${fakeKey}\n`);
    await assert.rejects(
      () => fixture.writeService.prepareCommit(fixture.project, fixture.workspace, {
        paths: ['base.txt'],
        message: 'test: secret',
        policyOverride: { mode: 'feature_only' },
        contentScanner: createSecretScanner(),
      }),
      (error) => error.code === 'SECRET_CONTENT_DETECTED'
        && error.details?.path === 'base.txt'
        && !JSON.stringify(error.details).includes('MIIEfake'),
    );
    assert.equal(fixture.git(['rev-parse', 'HEAD']).trim(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('real temporary repository: upload secret scan keeps safe match details', async (t) => {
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
    const fakeKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----';
    fs.writeFileSync(path.join(fixture.work, 'base.txt'), `${fakeKey}\n`);

    const error = await service.upload({
      project: fixture.project,
      workspace: fixture.workspace,
      paths: ['base.txt'],
      message: 'feat: secret',
    }).then(() => { throw new Error('expected the upload to reject'); }, (rejection) => rejection);
    assert.equal(error.code, 'SECRET_CONTENT_DETECTED');
    assert.equal(error.details?.path, 'base.txt');
    assert.equal(typeof error.details?.pattern, 'string');
    assert.ok(error.details.pattern.length > 0);
    assert.equal(JSON.stringify(error.details).includes('MIIEfake'), false);
    assert.equal(error.message.includes('MIIEfake'), false);
    assert.equal(fixture.git(['rev-parse', 'HEAD']).trim(), fixture.initialHead);
  } finally {
    fixture.cleanup();
  }
});

test('real temporary repository: plan and upload commit then push and verify', async (t) => {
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
    fs.writeFileSync(path.join(fixture.work, 'base.txt'), 'base changed\n');
    fs.writeFileSync(path.join(fixture.work, 'new.txt'), 'new file\n');

    const plan = await service.plan({
      project: fixture.project,
      workspace: fixture.workspace,
      paths: ['base.txt', 'new.txt'],
      message: 'feat: autonomous integration',
    });
    assert.equal(plan.allowed, true);
    assert.equal(plan.remoteSha, fixture.initialHead);
    assert.equal(plan.files.length, 2);
    assert.ok(plan.finalMessage.includes('DSH-Autonomous-Upload: project=example-site'));

    const result = await service.upload({
      project: fixture.project,
      workspace: fixture.workspace,
      paths: ['base.txt', 'new.txt'],
      message: 'feat: autonomous integration',
    });
    assert.equal(result.pushed, true);
    assert.equal(result.pushVerified, true);
    assert.equal(result.remoteShaAfter, result.commitSha);
    assert.equal(
      fixture.git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test']).trim(),
      result.commitSha,
    );
    const message = fixture.git(['log', '-1', '--pretty=%B', result.commitSha]);
    assert.ok(message.includes('DSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test'));
  } finally {
    fixture.cleanup();
  }
});

test('real temporary repository: remote drift blocks the plan and keeps the commit', async (t) => {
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

    const second = path.join(fixture.root, 'second');
    fixture.git(['clone', '--branch', fixture.branch, fixture.bare, second], fixture.root);
    fixture.git(['config', 'user.name', 'Second Clone'], second);
    fixture.git(['config', 'user.email', 'second@example.invalid'], second);
    fs.writeFileSync(path.join(second, 'drift.txt'), 'drift\n');
    fixture.git(['add', 'drift.txt'], second);
    fixture.git(['commit', '-m', 'remote drift'], second);
    fixture.git(['push', 'origin', fixture.branch], second);
    const driftedSha = fixture.git(['rev-parse', 'HEAD'], second).trim();
    assert.notEqual(driftedSha, fixture.initialHead);

    fs.writeFileSync(path.join(fixture.work, 'base.txt'), 'base changed\n');
    const plan = await service.plan({
      project: fixture.project,
      workspace: fixture.workspace,
      paths: ['base.txt'],
      message: 'feat: drift',
    });
    assert.equal(plan.allowed, false);
    assert.equal(plan.blockedReasons[0].code, 'NON_FAST_FORWARD');

    await assert.rejects(
      () => service.upload({
        project: fixture.project,
        workspace: fixture.workspace,
        paths: ['base.txt'],
        message: 'feat: drift',
      }),
      (error) => error.code === 'PUSH_FAILED_AFTER_COMMIT'
        && error.details?.reason === 'NON_FAST_FORWARD'
        && typeof error.details?.commitSha === 'string',
    );
    const localHead = fixture.git(['rev-parse', 'HEAD']).trim();
    assert.notEqual(localHead, fixture.initialHead);
    assert.equal(
      fixture.git(['--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature/test']).trim(),
      driftedSha,
    );
  } finally {
    fixture.cleanup();
  }
});
