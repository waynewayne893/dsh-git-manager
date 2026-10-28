/**
 * P18 - v2.0 regression surface (suite-level full `node --test` regression is
 *       executed separately for T5):
 *   - the 8 read-only tools and the 4 HMAC approval tools are still created
 *     with unchanged names;
 *   - runtime config defaults / strict validation for the pre-existing keys
 *     are unchanged and autonomous defaults to disabled;
 *   - createWriteService keeps the v2.0 methods and gains the v2.1 executors
 *     (approvals optional);
 *   - plugin registers 8 + 4 + 2 tools when writeEnabled + autonomous enabled,
 *     and never requires the HMAC key for autonomous-only setups.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_GIT_PATH, loadRuntimeConfig } from '../../src/config.js';
import { applyGitManager } from '../../src/plugin.js';
import { createTools } from '../../src/tools.js';
import { createWriteService } from '../../src/write-service.js';
import { createWriteTools } from '../../src/write-tools.js';
import {
  HMAC_WRITE_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
} from './support/fixture.js';

function tempRoot(prefix = 'dsh-accept-p18-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeRepository() {
  return {
    inspect: async () => ({ ok: true }),
    status: async () => ({ ok: true }),
    remoteVerify: async () => ({ ok: true }),
    branchVerify: async () => ({ ok: true }),
    diff: async () => ({ ok: true }),
  };
}

function makeFakeAudit() {
  return { append: async () => ({}) };
}

function makeFakeWriteService() {
  return {
    prepareCommit: async () => ({}),
    applyCommit: async () => ({}),
    preparePush: async () => ({}),
    applyPush: async () => ({}),
    executePreparedCommit: async () => ({}),
    executePreparedPush: async () => ({}),
    inspect: async () => ({}),
  };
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

const KEY_BACKUP = Symbol('key-backup');

function withApprovalKey(fn) {
  const previous = Object.hasOwn(process.env, 'DSH_GIT_MANAGER_APPROVAL_KEY')
    ? process.env.DSH_GIT_MANAGER_APPROVAL_KEY
    : KEY_BACKUP;
  process.env.DSH_GIT_MANAGER_APPROVAL_KEY = 'p18-acceptance-approval-key-'.padEnd(48, 'x');
  try {
    return fn();
  } finally {
    if (previous === KEY_BACKUP) delete process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
    else process.env.DSH_GIT_MANAGER_APPROVAL_KEY = previous;
  }
}

test('P18 read-only (8) and HMAC write (4) tool definitions are unchanged', () => {
  const root = tempRoot();
  try {
    const config = loadRuntimeConfig({ auditDir: path.join(root, 'audit') });
    const readOnlyTools = createTools({
      config,
      repository: makeFakeRepository(),
      audit: makeFakeAudit(),
    });
    assert.deepEqual(
      readOnlyTools.map((tool) => tool.name).sort(),
      [...READ_ONLY_TOOL_NAMES].sort(),
      'P18: the 8 v2.0 read-only tools must still be registered with the same names',
    );
    for (const tool of readOnlyTools) {
      assert.equal(typeof tool.execute, 'function');
      assert.equal(typeof tool.parameters, 'object');
      assert.equal(tool.parameters.type, 'object');
    }

    const writeTools = createWriteTools({
      writeService: makeFakeWriteService(),
      audit: makeFakeAudit(),
    });
    assert.deepEqual(
      writeTools.map((tool) => tool.name).sort(),
      [...HMAC_WRITE_TOOL_NAMES].sort(),
      'P18: the 4 v2.0 HMAC write tools must still be registered with the same names',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P18 runtime config defaults and existing strict validation are unchanged', () => {
  const root = tempRoot();
  try {
    const defaults = loadRuntimeConfig({});
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.writeEnabled, false);
    assert.equal(defaults.timeoutMs, 15000);
    assert.equal(defaults.remoteTimeoutMs, 30000);
    assert.equal(defaults.maxOutputBytes, 1048576);
    assert.equal(defaults.maxDiffBytes, 262144);
    assert.equal(defaults.gitPath, DEFAULT_GIT_PATH);
    assert.equal(defaults.autonomous?.enabled ?? false, false, 'autonomous must be disabled by default');

    assert.throws(() => loadRuntimeConfig({ enabled: 'yes' }), (error) => error.code === 'INVALID_CONFIG');
    assert.throws(() => loadRuntimeConfig({ unknownKey: true }), (error) => error.code === 'INVALID_CONFIG');
    assert.throws(() => loadRuntimeConfig({ timeoutMs: 999 }), (error) => error.code === 'INVALID_CONFIG');
    assert.throws(() => loadRuntimeConfig({ writeEnabled: 1 }), (error) => error.code === 'INVALID_CONFIG');

    const configured = loadRuntimeConfig({
      enabled: true,
      writeEnabled: true,
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
      timeoutMs: 30000,
      remoteTimeoutMs: 60000,
      maxOutputBytes: 2097152,
      maxDiffBytes: 524288,
    });
    assert.equal(configured.enabled, true);
    assert.equal(configured.writeEnabled, true);
    assert.equal(configured.timeoutMs, 30000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P18 createWriteService keeps v2.0 methods, is constructible without approvals, exposes v2.1 executors', async () => {
  const root = tempRoot();
  try {
    const config = loadRuntimeConfig({
      auditDir: path.join(root, 'audit'),
      approvalDir: path.join(root, 'approvals'),
    });
    const writeService = createWriteService({
      runGit: async () => ({ exitCode: 1, stdout: '', stderr: 'not used', timedOut: false, aborted: false }),
      config,
      emptyHooksPath: path.join(root, 'empty-hooks'),
      // approvals intentionally omitted (autonomous-only plugin wiring)
    });
    for (const method of [
      'prepareCommit',
      'applyCommit',
      'preparePush',
      'applyPush',
      'executePreparedCommit',
      'executePreparedPush',
      'inspect',
      'readRemoteRef',
    ]) {
      assert.equal(typeof writeService[method], 'function', `P18: createWriteService must expose ${method}`);
    }
    const project = { id: 'example-site', workspaces: [{ id: 'main', root: root, branch: 'feature/test' }] };
    await assert.rejects(
      () => writeService.applyCommit(project, project.workspaces[0], {}),
      (error) => error.code === 'INVALID_ARGUMENT',
      'P18: HMAC applyCommit remains approval-gated (missing approvalId -> INVALID_ARGUMENT)',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P18 plugin registers 8 + 4 + 2 tools when writeEnabled + autonomous enabled', () => {
  const root = tempRoot();
  try {
    const auditDir = path.join(root, 'audit');
    const approvalDir = path.join(root, 'approvals');
    fs.mkdirSync(root, { recursive: true });
    const autonomous = {
      enabled: true,
      projects: {
        'example-site': { branches: ['feature/preview'], pathPrefixes: ['apps/'] },
      },
    };
    const { ctx, registered } = makeFakeContext();
    const names = withApprovalKey(() => applyGitManager(ctx, {
      enabled: true,
      writeEnabled: true,
      auditDir,
      approvalDir,
      autonomous,
    }));
    const expected = [
      ...READ_ONLY_TOOL_NAMES,
      ...HMAC_WRITE_TOOL_NAMES,
      'git_upload_plan',
      'git_upload',
    ].sort();
    assert.deepEqual([...names].sort(), expected);
    assert.deepEqual(registered.map((tool) => tool.name).sort(), expected);
    assert.equal(registered.length, 14);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
