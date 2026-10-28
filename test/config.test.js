import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_GIT_PATH, loadRuntimeConfig } from '../src/config.js';
import { applyGitManager } from '../src/plugin.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('runtime config defaults to disabled and rejects project/write overrides', () => {
  const defaults = loadRuntimeConfig();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.writeEnabled, false);
  assert.ok(defaults.approvalDir.endsWith(path.join('git-manager', 'approvals')));
  assert.equal(defaults.timeoutMs, 15000);
  assert.equal(defaults.remoteTimeoutMs, 30000);
  assert.equal(defaults.gitPath, DEFAULT_GIT_PATH);

  assert.throws(
    () => loadRuntimeConfig({ projects: [] }),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => loadRuntimeConfig({ commit: true }),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => loadRuntimeConfig({ enabled: 'yes' }),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => loadRuntimeConfig({ timeoutMs: 1 }),
    (error) => error.code === 'INVALID_CONFIG',
  );
});

test('runtime config keeps auditDir outside a project and validates ranges', () => {
  const auditDir = path.join(makeTempDir('dsh-git-manager-config-'), 'audit');
  try {
    const config = loadRuntimeConfig({
      enabled: true,
      auditDir,
      timeoutMs: 5000,
      remoteTimeoutMs: 10000,
      maxDiffBytes: 4096,
    });
    assert.equal(config.enabled, true);
    assert.equal(config.auditDir, path.win32.normalize(auditDir));
    assert.equal(config.maxDiffBytes, 4096);
  } finally {
    removeTempDir(path.dirname(auditDir));
  }
});

test('apply registers no tools when disabled', () => {
  const registered = [];
  const ctx = {
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
    effect: (fn) => { fn(); },
  };
  const result = applyGitManager(ctx, { enabled: false });
  assert.deepEqual(result, []);
  assert.equal(registered.length, 0);
});

test('apply registers eight read-only and two autonomous tools when enabled', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const auditDir = path.join(makeTempDir('dsh-git-manager-apply-'), 'audit');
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

  try {
    const result = applyGitManager(ctx, { enabled: true, auditDir });
    assert.deepEqual(result, [
      'git_repo_inspect',
      'git_status',
      'git_remote_verify',
      'git_branch_verify',
      'git_diff',
      'git_audit_query',
      'git_update_prepare',
      'git_update_proposal_inspect',
      'git_upload_plan',
      'git_upload',
    ]);
    assert.equal(registered.length, 10);
    assert.equal(disposers.length, 10);
    assert.equal(fs.existsSync(auditDir), false);
  } finally {
    removeTempDir(path.dirname(auditDir));
  }
});

test('writeEnabled registers four approval-gated tools only with a key and keeps two autonomous tools', { skip: !fs.existsSync(DEFAULT_GIT_PATH) }, () => {
  const root = makeTempDir('dsh-git-manager-write-config-');
  const auditDir = path.join(root, 'audit');
  const approvalDir = path.join(root, 'approvals');
  const registered = [];
  const disposers = [];
  const ctx = {
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
    effect: (fn) => { const disposer = fn(); if (typeof disposer === 'function') disposers.push(disposer); },
  };
  const previous = process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
  process.env.DSH_GIT_MANAGER_APPROVAL_KEY = 'test-key-'.padEnd(48, 'k');
  try {
    const result = applyGitManager(ctx, {
      enabled: true,
      writeEnabled: true,
      auditDir,
      approvalDir,
    });
    assert.deepEqual(result.slice(-6), [
      'git_commit_prepare',
      'git_commit_apply',
      'git_push_prepare',
      'git_push_apply',
      'git_upload_plan',
      'git_upload',
    ]);
    assert.equal(registered.length, 14);
    assert.equal(disposers.length, 14);
    assert.equal(fs.existsSync(approvalDir), true);
  } finally {
    if (previous === undefined) delete process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
    else process.env.DSH_GIT_MANAGER_APPROVAL_KEY = previous;
    removeTempDir(root);
  }
});
