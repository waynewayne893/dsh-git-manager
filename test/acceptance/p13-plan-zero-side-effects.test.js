/**
 * P13 - `git_upload_plan` is a read-only diagnostic:
 *   - enabled config: full allowed plan, readOnly:true, executable:false,
 *     zero changes to HEAD/refs/index/worktree/remote;
 *   - disabled config (new P19 requirement): AUTONOMOUS_DISABLED blocked plan,
 *     already gated before any git access (verified with a non-existent repo
 *     path), zero side effects.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  callTool,
  captureRejection,
  createAcceptanceAudit,
  createAcceptanceToolset,
  isSandboxBlocked,
  makeAcceptanceFixture,
  sha256Hex,
  skipIfSandboxBlocked,
  verifyAuditChains,
} from './support/fixture.js';

const TRAILER_TEMPLATE = (fixture) => `DSH-Autonomous-Upload: project=${fixture.projectId} workspace=${fixture.workspaceId} branch=${fixture.branch}`;

test('P13 (enabled) git_upload_plan reports a full read-only plan with zero side effects', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const content = 'app v2 - P13 plan only\n';
    fixture.write('apps/app.txt', content);
    fixture.write('other.txt', 'other v2 - P13 stays dirty\n');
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
      message: 'chore: P13 plan only',
    };

    let plan;
    try {
      plan = await callTool(toolset, 'git_upload_plan', args);
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }

    assert.equal(plan.ok, true);
    assert.equal(plan.kind, 'autonomous-upload-plan');
    assert.equal(plan.projectId, fixture.projectId);
    assert.equal(plan.workspaceId, fixture.workspaceId);
    assert.equal(plan.branch, fixture.branch);
    assert.equal(plan.head, before.head);
    assert.equal(plan.origin, fixture.bare);
    assert.equal(plan.allowed, true);
    assert.deepEqual(plan.blockedReasons, []);
    assert.equal(plan.readOnly, true);
    assert.equal(plan.writePolicy, 'autonomous');
    assert.equal(plan.executable, false);
    assert.equal(plan.authorizationStatus ?? 'NOT_AUTHORIZED', 'NOT_AUTHORIZED');

    // policy view
    assert.equal(plan.policy.autonomous, true);
    assert.equal(plan.policy.projectConfigured, true);
    assert.ok(plan.policy.configuredBranches.includes(fixture.branch));
    assert.ok(plan.policy.matchedPathPrefixes.includes('apps/'));
    assert.equal(plan.policy.requireUpstreamInSync, true);
    assert.equal(plan.policy.secretScan, true);
    assert.equal(plan.policy.commitTrailer, true);

    // files / message / trailer
    assert.equal(plan.files.length, 1);
    assert.equal(plan.files[0].path, 'apps/app.txt');
    assert.equal(plan.files[0].size, Buffer.byteLength(content));
    assert.equal(plan.files[0].sha256, sha256Hex(content));
    assert.equal(plan.message, args.message);
    assert.equal(plan.trailer, TRAILER_TEMPLATE(fixture));
    assert.equal(plan.finalMessage, `${args.message}\n\n${plan.trailer}`);
    assert.deepEqual(plan.upstream, { ahead: 0, behind: 0 });
    assert.equal(plan.remoteSha, before.remoteSha);
    assert.match(plan.planDigest, /^[0-9a-f]{64}$/);
    if (plan.messageHash !== undefined && plan.messageHash !== null) {
      assert.match(String(plan.messageHash), /^[0-9a-f]{64}$/);
    }

    // zero side effects
    assert.deepEqual(fixture.snapshot(), before, 'P13: git_upload_plan must not change HEAD/refs/index/worktree/remote');

    // deterministic digest when nothing changed
    const secondPlan = await callTool(toolset, 'git_upload_plan', args);
    assert.equal(secondPlan.planDigest, plan.planDigest, 'P13: repeated plan on unchanged state must be deterministic');
    assert.deepEqual(fixture.snapshot(), before, 'P13: second plan call must also have zero side effects');

    // audit: allowed plan record appended, chain intact
    const chain = verifyAuditChains(fixture.auditDir);
    assert.equal(chain.ok, true);
    assert.deepEqual(chain.errors, []);
  } finally {
    fixture.cleanup();
  }
});

test('P13 (disabled) git_upload_plan returns AUTONOMOUS_DISABLED with zero side effects and no git access', async (t) => {
  const fixture = await makeAcceptanceFixture({ autonomous: false });
  try {
    fixture.write('apps/app.txt', 'app v2 - P13 disabled\n');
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
      message: 'chore: P13 disabled plan',
    };

    const plan = await callTool(toolset, 'git_upload_plan', args);
    assert.equal(plan.allowed, false);
    assert.equal(plan.readOnly, true);
    assert.deepEqual(plan.files, []);
    assert.equal(plan.planDigest, null);
    const codes = (plan.blockedReasons ?? []).map((reason) => reason?.code);
    assert.ok(codes.includes('AUTONOMOUS_DISABLED'), `P13-disabled: blockedReasons must include AUTONOMOUS_DISABLED, got ${JSON.stringify(codes)}`);
    assert.deepEqual(fixture.snapshot(), before, 'P13-disabled: plan must not touch the repository');

    // stronger: a disabled plan must be gated before any git access at all.
    // Point the service at a project/repo that does not exist; if it touched
    // git it would fail, but the disabled check must fire first.
    const missingRoot = path.join(os.tmpdir(), `dsh-acceptance-missing-${process.pid}-${Date.now()}`);
    const bogusProject = {
      ...fixture.project,
      commonRoot: missingRoot,
      workspace: missingRoot,
      workspaces: [{ ...fixture.workspace, root: missingRoot }],
    };
    const bogusWorkspace = bogusProject.workspaces[0];
    const disabledPlan = await fixture.autonomousService.plan({
      project: bogusProject,
      workspace: bogusWorkspace,
      paths: ['apps/app.txt'],
      message: 'chore: P13 disabled no git',
    });
    assert.equal(disabledPlan.allowed, false);
    assert.ok(
      (disabledPlan.blockedReasons ?? []).map((reason) => reason?.code).includes('AUTONOMOUS_DISABLED'),
      'P13-disabled: plan must return AUTONOMOUS_DISABLED without touching the repository',
    );
    assert.deepEqual(fixture.snapshot(), before);
  } finally {
    fixture.cleanup();
  }
});
