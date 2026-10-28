/**
 * P19 (per contract revision) - autonomous tools self-gate at
 * runtime; the plugin still registers them when autonomy is disabled.
 *   - default config (autonomous disabled): both tools registered; plan returns
 *     allowed:false + AUTONOMOUS_DISABLED with zero side effects and without
 *     any git/remote access; upload throws AUTONOMOUS_DISABLED with zero side
 *     effects and without taking the write lock;
 *   - explicit `autonomous.enabled: false` block is accepted and stays inert;
 *   - autonomous enabled + writeEnabled:false must not require the HMAC key.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadRuntimeConfig } from '../../src/config.js';
import { applyGitManager } from '../../src/plugin.js';
import {
  assertGitManagerError,
  callTool,
  captureRejection,
  createAcceptanceAudit,
  createAcceptanceToolset,
  makeAcceptanceFixture,
  skipIfSandboxBlocked,
} from './support/fixture.js';

const KEY_BACKUP = Symbol('key-backup');

function withoutApprovalKey(fn) {
  const hadKey = Object.hasOwn(process.env, 'DSH_GIT_MANAGER_APPROVAL_KEY');
  const previous = hadKey ? process.env.DSH_GIT_MANAGER_APPROVAL_KEY : KEY_BACKUP;
  delete process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
  try {
    return fn();
  } finally {
    if (hadKey) process.env.DSH_GIT_MANAGER_APPROVAL_KEY = previous;
  }
}

function makeFakeContext() {
  const registered = [];
  return {
    registered,
    ctx: {
      tools: {
        register(tool) {
          registered.push(tool);
          return () => {};
        },
      },
      effect(callback) {
        const disposer = callback();
        return typeof disposer === 'function' ? disposer : () => {};
      },
    },
  };
}

test('P19 default (disabled) config: both tools registered, plan blocked, upload throws, zero side effects', async (t) => {
  // (a) plugin registration: enabled plugin with autonomous disabled
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-accept-p19-'));
  try {
    const { ctx, registered } = makeFakeContext();
    const names = withoutApprovalKey(() => applyGitManager(ctx, {
      enabled: true,
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
    }));
    assert.equal(names.length, 10, `P19: enabled plugin must register 8 read-only + 2 autonomous tools, got ${JSON.stringify(names)}`);
    assert.ok(names.includes('git_upload_plan'), 'P19: git_upload_plan must be registered even when autonomy is disabled');
    assert.ok(names.includes('git_upload'), 'P19: git_upload must be registered even when autonomy is disabled');
    assert.equal(registered.length, 10);
    for (const hmacTool of ['git_commit_apply', 'git_push_apply']) {
      assert.equal(names.includes(hmacTool), false, 'P19: HMAC tools must stay conditional on writeEnabled');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // (b) runtime self-gating through the tool layer
  const fixture = await makeAcceptanceFixture({ autonomous: false });
  try {
    fixture.write('apps/app.txt', 'app v2 - P19 disabled\n');
    const before = fixture.snapshot();
    const audit = createAcceptanceAudit(fixture.auditDir);
    const toolset = await createAcceptanceToolset({
      autonomousService: fixture.autonomousService,
      writeService: fixture.writeService,
      audit,
      registry: fixture.registry,
    });
    const args = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
      paths: ['apps/app.txt'],
      message: 'feat: P19 must stay inert',
    };

    const plan = await callTool(toolset, 'git_upload_plan', args);
    assert.equal(plan.allowed, false);
    assert.equal(plan.readOnly, true);
    assert.deepEqual(plan.files, []);
    assert.equal(plan.planDigest, null);
    const codes = (plan.blockedReasons ?? []).map((reason) => reason?.code);
    assert.ok(codes.includes('AUTONOMOUS_DISABLED'), `P19: blockedReasons must include AUTONOMOUS_DISABLED, got ${JSON.stringify(codes)}`);
    assert.deepEqual(fixture.snapshot(), before, 'P19: disabled plan must not touch HEAD/refs/index/worktree/remote');

    const upload = await captureRejection(() => callTool(toolset, 'git_upload', args));
    assert.equal(upload.threw, true, 'P19: git_upload must throw AUTONOMOUS_DISABLED');
    if (skipIfSandboxBlocked(t, upload.error)) return;
    assertGitManagerError(upload.error, 'AUTONOMOUS_DISABLED', 'P19 git_upload');
    assert.deepEqual(fixture.snapshot(), before, 'P19: disabled upload must have zero side effects');

    // upload must be rejected before taking the shared write lock
    const locksDir = path.join(fixture.approvalDir, 'locks');
    assert.deepEqual(fs.existsSync(locksDir) ? fs.readdirSync(locksDir) : [], [], 'P19: disabled upload must not leave a write lock');

    // service entry parity
    const serviceUpload = await captureRejection(() => fixture.autonomousService.upload({
      project: fixture.project,
      workspace: fixture.workspace,
      paths: ['apps/app.txt'],
      message: args.message,
    }));
    assert.equal(serviceUpload.threw, true);
    assertGitManagerError(serviceUpload.error, 'AUTONOMOUS_DISABLED', 'P19 service upload');
    assert.deepEqual(fixture.snapshot(), before);

    // disabled plan must be gated before touching git: a non-existent repo
    // path would fail if any git command ran.
    const missingRoot = path.join(os.tmpdir(), `dsh-acceptance-p19-missing-${process.pid}-${Date.now()}`);
    const bogusProject = {
      ...fixture.project,
      commonRoot: missingRoot,
      workspace: missingRoot,
      workspaces: [{ ...fixture.workspace, root: missingRoot }],
    };
    const disabledPlan = await fixture.autonomousService.plan({
      project: bogusProject,
      workspace: bogusProject.workspaces[0],
      paths: ['apps/app.txt'],
      message: 'chore: P19 no git access',
    });
    assert.equal(disabledPlan.allowed, false);
    assert.ok(
      (disabledPlan.blockedReasons ?? []).map((reason) => reason?.code).includes('AUTONOMOUS_DISABLED'),
      'P19: disabled plan must be gated before any git access',
    );
  } finally {
    fixture.cleanup();
  }
});

test('P19 explicit autonomous.enabled:false block is accepted by config load and stays inert', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-accept-p19-config-'));
  try {
    const explicit = loadRuntimeConfig({
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
      autonomous: {
        enabled: false,
        projects: {
          'example-site': { branches: ['feature/preview'], pathPrefixes: ['apps/'] },
        },
      },
    });
    assert.equal(explicit.autonomous.enabled, false);
    assert.equal(explicit.autonomous.projects['example-site'].branches[0], 'feature/preview');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P19 autonomous enabled + writeEnabled:false does not require the HMAC approval key', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-accept-p19-key-'));
  try {
    const { ctx, registered } = makeFakeContext();
    const names = withoutApprovalKey(() => applyGitManager(ctx, {
      enabled: true,
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
      autonomous: {
        enabled: true,
        projects: {
          'example-site': { branches: ['feature/preview'], pathPrefixes: ['apps/'] },
        },
      },
    }));
    assert.equal(names.length, 10);
    assert.ok(names.includes('git_upload'));
    assert.ok(names.includes('git_upload_plan'));
    assert.equal(registered.length, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
