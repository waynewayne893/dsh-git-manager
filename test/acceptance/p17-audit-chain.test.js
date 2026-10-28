/**
 * P17 - hash-chained audit records for plan + upload (allowed AND denied)
 * are complete in fields and independently verifiable.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { AuditLog } from '../../src/audit.js';
import {
  callTool,
  captureRejection,
  createAcceptanceAudit,
  createAcceptanceToolset,
  makeAcceptanceFixture,
  readAuditRecords,
  skipIfSandboxBlocked,
  verifyAuditChains,
} from './support/fixture.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

test('P17 audit hash chain across plan+upload (allowed and denied) is complete', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    const audit = createAcceptanceAudit(fixture.auditDir);
    assert.ok(audit instanceof AuditLog);
    const toolset = await createAcceptanceToolset({
      autonomousService: fixture.autonomousService,
      writeService: fixture.writeService,
      audit,
      registry: fixture.registry,
    });
    const baseArgs = {
      projectId: fixture.projectId,
      workspaceId: fixture.workspaceId,
    };
    const message = 'feat: P17 audit chain';
    fixture.write('apps/app.txt', 'app v2 - P17 audit chain\n');

    let plan;
    try {
      plan = await callTool(toolset, 'git_upload_plan', { ...baseArgs, paths: ['apps/app.txt'], message });
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }
    assert.equal(plan.allowed, true);

    let upload;
    try {
      upload = await callTool(toolset, 'git_upload', { ...baseArgs, paths: ['apps/app.txt'], message });
    } catch (error) {
      if (skipIfSandboxBlocked(t, error)) return;
      throw error;
    }
    assert.equal(upload.ok, true);

    // denied pair: path outside configured prefixes (note: app.txt is now
    // committed, other.txt is the dirty out-of-prefix file)
    fixture.write('other.txt', 'other v2 - P17 denied path\n');
    const deniedArgs = { ...baseArgs, paths: ['other.txt'], message: 'chore: P17 denied' };
    const deniedPlan = await callTool(toolset, 'git_upload_plan', deniedArgs);
    assert.equal(deniedPlan.allowed, false);
    const deniedUpload = await captureRejection(() => callTool(toolset, 'git_upload', deniedArgs));
    assert.equal(deniedUpload.threw, true);
    if (skipIfSandboxBlocked(t, deniedUpload.error)) return;

    // 1) independent chain verification (re-implemented, not the implementation's own assertion)
    const chain = verifyAuditChains(fixture.auditDir);
    assert.deepEqual(chain.errors, [], 'P17: audit hash chain must be intact');
    assert.equal(chain.ok, true);
    assert.ok(chain.totalEntries >= 4, `P17: expected >=4 audit records (plan/upload allowed/denied), got ${chain.totalEntries}`);

    // 2) git_audit_query-style chain verification through the public AuditLog
    const queried = await audit.query({ projectId: fixture.projectId });
    assert.equal(queried.chainOk, true, 'P17: AuditLog.query must report chainOk');
    assert.deepEqual(queried.brokenAt, []);
    assert.ok(queried.totalMatched >= 4);

    // 3) record field completeness
    const { records } = readAuditRecords(fixture.auditDir);
    const entries = records.map((record) => record.entry);
    for (const entry of entries) {
      assert.equal(typeof entry.seq, 'number');
      assert.equal(typeof entry.prevHash, 'string');
      assert.match(entry.hash, /^[0-9a-f]{64}$/);
      assert.match(entry.ts, ISO_RE);
      assert.equal(entry.projectId, fixture.projectId);
      assert.equal(entry.autonomous, true, 'P17: every record must be marked autonomous:true');
      assert.equal(typeof entry.durationMs, 'number');
    }

    const planAllowed = entries.find((entry) => entry.tool === 'git_upload_plan' && entry.decision === 'allowed');
    assert.ok(planAllowed, 'P17: missing allowed git_upload_plan record');
    assert.equal(planAllowed.operation, 'autonomous-upload-plan');
    assert.equal(planAllowed.workspaceId, fixture.workspaceId);
    assert.equal(planAllowed.sessionId, 'acceptance-verifier');
    assert.equal(planAllowed.planDigest, plan.planDigest);

    const uploadAllowed = entries.find((entry) => entry.tool === 'git_upload' && entry.decision === 'allowed');
    assert.ok(uploadAllowed, 'P17: missing allowed git_upload record');
    assert.equal(uploadAllowed.operation, 'autonomous-upload');
    assert.equal(uploadAllowed.workspaceId, fixture.workspaceId);
    assert.equal(uploadAllowed.sessionId, 'acceptance-verifier');
    assert.equal(uploadAllowed.commitSha, upload.commitSha);
    assert.equal(uploadAllowed.remoteSha, upload.remoteShaAfter);
    assert.equal(uploadAllowed.pushed, true);

    const planDenied = entries.find((entry) => entry.tool === 'git_upload_plan' && entry.decision === 'denied');
    assert.ok(planDenied, 'P17: missing denied git_upload_plan record');
    assert.equal(planDenied.reason, 'AUTONOMOUS_PATH_NOT_ALLOWED');
    assert.equal(planDenied.operation, 'autonomous-upload-plan');

    const uploadDenied = entries.find((entry) => entry.tool === 'git_upload' && entry.decision === 'denied');
    assert.ok(uploadDenied, 'P17: missing denied git_upload record');
    assert.equal(uploadDenied.reason, 'AUTONOMOUS_PATH_NOT_ALLOWED');
    assert.equal(uploadDenied.operation, 'autonomous-upload');
  } finally {
    fixture.cleanup();
  }
});
