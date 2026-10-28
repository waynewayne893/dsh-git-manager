import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  AUTONOMOUS_DEFAULTS,
  SECRET_PATTERNS,
  assertPathPrefixes,
  buildUploadTrailer,
  createSecretScanner,
  describeAutonomousPolicy,
  evaluateAutonomousPolicy,
  matchedPathPrefixes,
  pathMatchesPrefix,
  scanSecretContent,
  validateAutonomousConfig,
} from '../src/autonomous-policy.js';
import { DEFAULT_GIT_PATH, loadRuntimeConfig } from '../src/config.js';
import { applyGitManager } from '../src/plugin.js';
import { makeTempDir, removeTempDir } from './helpers.js';

function expectInvalidConfig(raw, label) {
  assert.throws(
    () => validateAutonomousConfig(raw),
    (error) => error.code === 'INVALID_CONFIG',
    `expected INVALID_CONFIG for ${label}`,
  );
}

function fakeContext() {
  const registered = [];
  const disposers = [];
  const ctx = {
    tools: {
      register: (definition) => {
        registered.push(definition);
        return () => {};
      },
    },
    effect: (fn) => {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
    },
  };
  return { ctx, registered, disposers };
}

function withApprovalKey(fn) {
  const previous = process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
  process.env.DSH_GIT_MANAGER_APPROVAL_KEY = 'autonomous-config-test-key-'.padEnd(48, 'k');
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
    else process.env.DSH_GIT_MANAGER_APPROVAL_KEY = previous;
  }
}

function withoutApprovalKey(fn) {
  const previous = process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
  delete process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
  try {
    return fn();
  } finally {
    if (previous !== undefined) process.env.DSH_GIT_MANAGER_APPROVAL_KEY = previous;
  }
}

function autonomousRuntime(autonomous) {
  const root = makeTempDir('dsh-git-manager-autonomous-config-');
  return {
    root,
    config: loadRuntimeConfig({
      enabled: true,
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
      autonomous,
    }),
  };
}

function policyProject(overrides = {}) {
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

function policyWorkspace(project, overrides = {}) {
  return { ...project.workspaces[0], ...overrides };
}

function policyStatus(ahead = 0, behind = 0) {
  return {
    branch: { head: 'feature/test', oid: 'b'.repeat(40), upstream: 'origin/feature/test', ahead, behind },
    counts: { staged: 0, conflicted: 0 },
    entries: [],
    dirty: false,
  };
}

test('autonomous config is optional, disabled by default and frozen', () => {
  assert.equal(loadRuntimeConfig({}).autonomous.enabled, false);
  assert.deepEqual(validateAutonomousConfig(undefined), AUTONOMOUS_DEFAULTS);
  const config = loadRuntimeConfig({ enabled: false });
  assert.equal(config.autonomous.enabled, false);
  assert.equal(config.autonomous.requireUpstreamInSync, true);
  assert.equal(config.autonomous.secretScan, true);
  assert.equal(config.autonomous.commitTrailer, true);
  assert.equal(config.autonomous.maxTotalBytes, 26214400);
  assert.deepEqual(config.autonomous.projects, {});
  assert.equal(Object.isFrozen(config.autonomous), true);
  assert.equal(Object.isFrozen(config.autonomous.projects), true);
});

test('autonomous config normalizes a valid per-project block', () => {
  const normalized = validateAutonomousConfig({
    enabled: true,
    requireUpstreamInSync: false,
    secretScan: false,
    commitTrailer: false,
    maxTotalBytes: 4096,
    projects: {
      'example-site': {
        branches: ['feature/preview', 'test/example-site'],
        pathPrefixes: ['apps\\', 'docs/reports', 'tests/'],
        maxFiles: 5,
      },
      'example-app': {
        branches: ['feat/example-app-update-1'],
      },
    },
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.requireUpstreamInSync, false);
  assert.equal(normalized.secretScan, false);
  assert.equal(normalized.commitTrailer, false);
  assert.equal(normalized.maxTotalBytes, 4096);
  const siteProject = normalized.projects['example-site'];
  assert.deepEqual(siteProject.branches, ['feature/preview', 'test/example-site']);
  assert.deepEqual(siteProject.pathPrefixes, ['apps/', 'docs/reports', 'tests/']);
  assert.equal(siteProject.maxFiles, 5);
  assert.equal(normalized.projects['example-app'].pathPrefixes, null);
  assert.equal(normalized.projects['example-app'].maxFiles, 100);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(siteProject), true);
  assert.equal(Object.isFrozen(siteProject.branches), true);
  assert.equal(Object.isFrozen(siteProject.pathPrefixes), true);
});

test('autonomous config rejects malformed top-level fields', () => {
  for (const value of [[], 'enabled', 5, true]) {
    expectInvalidConfig(value, `autonomous=${JSON.stringify(value)}`);
  }
  expectInvalidConfig({ unknown: true }, 'unknown autonomous key');
  expectInvalidConfig({ enabled: 'yes' }, 'enabled type');
  expectInvalidConfig({ requireUpstreamInSync: 0 }, 'requireUpstreamInSync type');
  expectInvalidConfig({ secretScan: null }, 'secretScan type');
  expectInvalidConfig({ commitTrailer: 'true' }, 'commitTrailer type');
  expectInvalidConfig({ maxTotalBytes: 1023 }, 'maxTotalBytes low');
  expectInvalidConfig({ maxTotalBytes: 104857601 }, 'maxTotalBytes high');
  expectInvalidConfig({ maxTotalBytes: 1.5 }, 'maxTotalBytes non-integer');
  expectInvalidConfig({ projects: [] }, 'projects array');
  expectInvalidConfig({ projects: { unknown: { branches: ['feature/x'] } } }, 'unknown project id');
  expectInvalidConfig({ projects: { 'example-site': [] } }, 'project value array');
  expectInvalidConfig({ projects: { 'example-site': { unknown: true } } }, 'unknown project key');
  expectInvalidConfig({ projects: { 'example-site': {} } }, 'missing branches');
  assert.throws(
    () => loadRuntimeConfig({ autonomous: { unknown: true } }),
    (error) => error.code === 'INVALID_CONFIG',
  );
});

test('autonomous config hard-rejects example-paper', () => {
  const raw = { projects: { 'example-paper': { branches: ['feature/x'] } } };
  expectInvalidConfig(raw, 'example-paper project');
  expectInvalidConfig({ enabled: false, ...raw }, 'example-paper project while disabled');
  assert.throws(
    () => loadRuntimeConfig({ autonomous: raw }),
    (error) => error.code === 'INVALID_CONFIG',
  );
});

test('autonomous config rejects unsafe branch lists', () => {
  for (const branches of [
    [],
    'feature/x',
    [1],
    [''],
    ['feature/x', 'feature/x'],
    ['main'],
    ['master'],
    ['production'],
    ['prod'],
    ['gh-pages'],
    ['release/1.0'],
    ['deploy/site'],
    ['/leading'],
    ['trailing/'],
    ['double//slash'],
    ['has..dots'],
    ['refs.lock'],
    ['bad name'],
    ['bad~name'],
    ['a'.repeat(201)],
  ]) {
    expectInvalidConfig(
      { projects: { 'example-site': { branches } } },
      `branches=${JSON.stringify(branches)}`,
    );
  }
});

test('autonomous config rejects unsafe path prefixes and ranges', () => {
  for (const pathPrefixes of [
    'apps/',
    [],
    ['/absolute'],
    ['C:/windows'],
    ['C:\\windows'],
    ['..'],
    ['apps/../secrets'],
    ['.git'],
    ['.git/config'],
    ['a\u0000b'],
    ['a\u0001b'],
    [''],
    [1],
    ['apps//web'],
    ['.'],
    ['apps/', 'apps/'],
    new Array(51).fill('apps/'),
  ]) {
    expectInvalidConfig(
      { projects: { 'example-site': { branches: ['feature/x'], pathPrefixes } } },
      `pathPrefixes=${JSON.stringify(pathPrefixes)}`,
    );
  }
  for (const maxFiles of [0, 101, '5', 1.5]) {
    expectInvalidConfig(
      { projects: { 'example-site': { branches: ['feature/x'], maxFiles } } },
      `maxFiles=${maxFiles}`,
    );
  }
});

test('path prefix matcher enforces segment boundaries and case-insensitive paths', () => {
  assert.equal(pathMatchesPrefix('apps/web/src/a.ts', 'apps/'), true);
  assert.equal(pathMatchesPrefix('apps/web/src/a.ts', 'apps'), true);
  assert.equal(pathMatchesPrefix('apps', 'apps'), true);
  assert.equal(pathMatchesPrefix('apps2/a.ts', 'apps'), false);
  assert.equal(pathMatchesPrefix('web/apps/a.ts', 'apps'), false);
  assert.equal(pathMatchesPrefix('APPS/Web/a.ts', 'apps/'), true);
  assert.equal(pathMatchesPrefix('docs\\reports\\a.md', 'docs/reports/'), true);
  assert.deepEqual(
    matchedPathPrefixes(['apps/a', 'docs/reports/b'], ['apps/', 'tests/', 'docs/']),
    ['apps/', 'docs/'],
  );
  assert.deepEqual(matchedPathPrefixes(['src/a'], null), []);
  assert.deepEqual(assertPathPrefixes(['apps/a'], ['apps/']), ['apps/']);
  assert.deepEqual(assertPathPrefixes(['anything'], null), []);
  assert.throws(
    () => assertPathPrefixes(['src/a'], ['apps/', 'tests/']),
    (error) => error.code === 'AUTONOMOUS_PATH_NOT_ALLOWED'
      && error.details?.path === 'src/a',
  );
});

test('secret scanner reports only a pattern label and never the content', () => {
  const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----';
  assert.deepEqual(scanSecretContent(privateKey), { pattern: SECRET_PATTERNS[0].pattern });
  assert.ok(scanSecretContent('-----BEGIN OPENSSH PRIVATE KEY-----\nabc'));
  assert.equal(scanSecretContent('-----BEGIN CERTIFICATE-----\nabc'), null);

  const githubToken = `ghp_${'a'.repeat(36)}`;
  assert.ok(scanSecretContent(githubToken));
  assert.ok(scanSecretContent(`prefix ${githubToken} suffix`));
  assert.equal(scanSecretContent('ghp_'), null);
  assert.equal(scanSecretContent('ghp_...'), null);
  assert.equal(scanSecretContent(`ghp_${'a'.repeat(35)}`), null);
  assert.equal(scanSecretContent(`ghp_${'a'.repeat(37)}`), null);
  assert.equal(scanSecretContent('documented token format ghp_ is redacted'), null);

  assert.ok(scanSecretContent(`github_pat_${'a'.repeat(22)}`));
  assert.equal(scanSecretContent('github_pat_'), null);
  assert.ok(scanSecretContent(`AKIA${'ABCDEFGHIJKLMNOP'}`));
  assert.equal(scanSecretContent(`AKIA${'abcdefghijklmnop'}`), null);
  assert.ok(scanSecretContent(`AIza${'a'.repeat(35)}`));
  assert.ok(scanSecretContent('xoxb-1234567890'));
  assert.equal(scanSecretContent('xoxb-'), null);
  assert.equal(scanSecretContent('regular documentation text'), null);
  assert.equal(scanSecretContent(Buffer.from('regular bytes')), null);

  const scanner = createSecretScanner();
  assert.doesNotThrow(() => scanner('src/a.ts', Buffer.from('normal file')));
  assert.throws(
    () => scanner('docs/key.pem', Buffer.from(privateKey)),
    (error) => error.code === 'SECRET_CONTENT_DETECTED'
      && error.details?.path === 'docs/key.pem'
      && typeof error.details?.pattern === 'string'
      && Object.keys(error.details).sort().join(',') === 'path,pattern'
      && !error.message.includes('MIIEfake'),
  );
  assert.throws(
    () => scanner('src/token.js', Buffer.from(`const token = '${githubToken}';`)),
    (error) => error.code === 'SECRET_CONTENT_DETECTED'
      && error.details?.path === 'src/token.js'
      && !JSON.stringify(error.details).includes(githubToken)
      && !error.message.includes(githubToken),
  );
});

test('evaluateAutonomousPolicy enforces the ordered runtime guards', () => {
  const { root, config } = autonomousRuntime({
    enabled: true,
    projects: { 'example-site': { branches: ['feature/test'], pathPrefixes: ['apps/'] } },
  });
  const project = policyProject();
  const workspace = policyWorkspace(project);
  try {
    const decision = evaluateAutonomousPolicy(project, workspace, config, {
      branch: 'feature/test',
      status: policyStatus(0, 0),
    });
    assert.equal(Object.isFrozen(decision), true);
    assert.equal(decision.autonomous, true);
    assert.equal(decision.projectConfigured, true);
    assert.deepEqual(decision.configuredBranches, ['feature/test']);
    assert.deepEqual(decision.pathPrefixes, ['apps/']);
    assert.equal(decision.maxFiles, 100);
    assert.equal(decision.maxTotalBytes, 26214400);
    assert.equal(decision.secretScan, true);
    assert.equal(decision.commitTrailer, true);

    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, loadRuntimeConfig({}), {
        branch: 'feature/test',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'AUTONOMOUS_DISABLED',
    );
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, config, {
        branch: 'feature/test',
        status: policyStatus(1, 0),
      }),
      (error) => error.code === 'UNPUSHED_COMMITS_PRESENT',
    );
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, config, {
        branch: 'feature/test',
        status: policyStatus(0, 2),
      }),
      (error) => error.code === 'REMOTE_AHEAD',
    );
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, config, {
        branch: 'other/branch',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'BRANCH_MISMATCH',
    );

    const permissive = autonomousRuntime({
      enabled: true,
      requireUpstreamInSync: false,
      projects: { 'example-site': { branches: ['feature/test'] } },
    }).config;
    const aheadDecision = evaluateAutonomousPolicy(project, workspace, permissive, {
      branch: 'feature/test',
      status: policyStatus(3, 0),
    });
    assert.equal(aheadDecision.requireUpstreamInSync, false);

    const branchLimited = autonomousRuntime({
      enabled: true,
      projects: { 'example-site': { branches: ['other/branch'] } },
    }).config;
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, branchLimited, {
        branch: 'feature/test',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'AUTONOMOUS_BRANCH_NOT_ALLOWED',
    );

    const noProjectConfig = autonomousRuntime({
      enabled: true,
      projects: { 'example-app': { branches: ['feat/example-app-update'] } },
    }).config;
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, noProjectConfig, {
        branch: 'feature/test',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'AUTONOMOUS_PROJECT_NOT_ALLOWED',
    );

    const paperProject = policyProject({ id: 'example-paper' });
    const paperWorkspace = policyWorkspace(paperProject);
    assert.throws(
      () => evaluateAutonomousPolicy(paperProject, paperWorkspace, config, {
        branch: 'feature/test',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'PROJECT_WRITE_FORBIDDEN',
    );

    const protectedConfig = {
      autonomous: {
        enabled: true,
        requireUpstreamInSync: true,
        secretScan: true,
        commitTrailer: true,
        maxTotalBytes: 26214400,
        projects: { 'example-site': { branches: ['main'], pathPrefixes: null, maxFiles: 100 } },
      },
    };
    const mainProject = policyProject({ workspaces: [{ id: 'main', label: 'main', root: 'C:\\fixture', branch: 'main' }] });
    assert.throws(
      () => evaluateAutonomousPolicy(mainProject, policyWorkspace(mainProject), protectedConfig, {
        branch: 'main',
        status: policyStatus(0, 0),
      }),
      (error) => error.code === 'PROTECTED_BRANCH',
    );

    assert.throws(
      () => evaluateAutonomousPolicy(null, workspace, config, { branch: 'feature/test', status: policyStatus() }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => evaluateAutonomousPolicy(project, workspace, config, { branch: 'feature/test' }),
      (error) => error.code === 'INVALID_ARGUMENT',
    );
  } finally {
    removeTempDir(root);
  }
});

test('describeAutonomousPolicy and trailer helpers are non-sensitive views', () => {
  const { root, config } = autonomousRuntime({
    enabled: true,
    projects: { 'example-site': { branches: ['feature/test'] } },
  });
  try {
    const project = policyProject();
    const view = describeAutonomousPolicy(config, project);
    assert.deepEqual(view, {
      autonomous: true,
      projectConfigured: true,
      configuredBranches: ['feature/test'],
      matchedPathPrefixes: [],
      requireUpstreamInSync: true,
      secretScan: true,
      commitTrailer: true,
    });
    assert.deepEqual(describeAutonomousPolicy(loadRuntimeConfig({}), project), {
      autonomous: false,
      projectConfigured: false,
      configuredBranches: [],
      matchedPathPrefixes: [],
      requireUpstreamInSync: true,
      secretScan: true,
      commitTrailer: true,
    });
    assert.equal(
      buildUploadTrailer(project, project.workspaces[0], 'feature/test'),
      'DSH-Autonomous-Upload: project=example-site workspace=main branch=feature/test',
    );
  } finally {
    removeTempDir(root);
  }
});

test('plugin registers both autonomous tools even while autonomy is disabled', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const root = makeTempDir('dsh-git-manager-autonomous-apply-');
  try {
    withoutApprovalKey(() => {
      const { ctx, registered } = fakeContext();
      const result = applyGitManager(ctx, {
        enabled: true,
        auditDir: path.join(root, 'audit'),
      });
      assert.equal(result.length, 10);
      assert.deepEqual(result.slice(-2), ['git_upload_plan', 'git_upload']);
      assert.equal(registered.length, 10);
    });
  } finally {
    removeTempDir(root);
  }
});

test('plugin enables autonomous upload without writeEnabled or an approval key', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const root = makeTempDir('dsh-git-manager-autonomous-apply-');
  try {
    withoutApprovalKey(() => {
      const { ctx, registered } = fakeContext();
      const result = applyGitManager(ctx, {
        enabled: true,
        auditDir: path.join(root, 'audit'),
        approvalDir: path.join(root, 'approvals'),
        autonomous: {
          enabled: true,
          projects: { 'example-site': { branches: ['feature/preview'] } },
        },
      });
      assert.equal(result.length, 10);
      assert.deepEqual(result.slice(-2), ['git_upload_plan', 'git_upload']);
      assert.equal(registered.length, 10);
      assert.equal(fs.existsSync(path.join(root, 'approvals')), false);
    });
  } finally {
    removeTempDir(root);
  }
});

test('plugin adds the HMAC tools and keeps the autonomous tools when both modes are on', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const root = makeTempDir('dsh-git-manager-autonomous-apply-');
  try {
    withApprovalKey(() => {
      const { ctx } = fakeContext();
      const result = applyGitManager(ctx, {
        enabled: true,
        writeEnabled: true,
        auditDir: path.join(root, 'audit'),
        approvalDir: path.join(root, 'approvals'),
      });
      assert.equal(result.length, 14);
      assert.deepEqual(result.slice(-6), [
        'git_commit_prepare',
        'git_commit_apply',
        'git_push_prepare',
        'git_push_apply',
        'git_upload_plan',
        'git_upload',
      ]);
      assert.equal(fs.existsSync(path.join(root, 'approvals')), true);
    });
  } finally {
    removeTempDir(root);
  }
});

test('plugin load rejects a example-paper autonomous config', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const { ctx } = fakeContext();
  assert.throws(
    () => applyGitManager(ctx, {
      enabled: true,
      autonomous: { enabled: true, projects: { 'example-paper': { branches: ['feature/x'] } } },
    }),
    (error) => error.code === 'INVALID_CONFIG',
  );
});

test('plugin writeEnabled still requires the approval key', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const root = makeTempDir('dsh-git-manager-autonomous-apply-');
  try {
    withoutApprovalKey(() => {
      const { ctx } = fakeContext();
      assert.throws(
        () => applyGitManager(ctx, {
          enabled: true,
          writeEnabled: true,
          auditDir: path.join(root, 'audit'),
          approvalDir: path.join(root, 'approvals'),
        }),
        (error) => error.code === 'APPROVAL_KEY_REQUIRED',
      );
    });
  } finally {
    removeTempDir(root);
  }
});
