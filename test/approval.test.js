import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  approvalBinding,
  computePlanDigest,
  createApprovalService,
} from '../src/approval.js';

const SECRET = 'approval-test-secret-'.padEnd(48, 'z');

function makePlan(overrides = {}) {
  const plan = {
    kind: 'commit',
    projectId: 'fixture',
    workspaceId: 'main',
    repositoryGroup: 'fixture',
    branch: 'feature/test',
    head: 'a'.repeat(40),
    files: [{ path: 'a.txt', size: 1, sha256: 'b'.repeat(64) }],
    message: 'test: approval',
    messageHash: 'c'.repeat(64),
    ...overrides,
  };
  plan.planDigest = computePlanDigest(plan);
  return plan;
}

function setup(ttlMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-manager-approval-'));
  const approvals = createApprovalService({ dir, secret: SECRET, ttlMs });
  return { dir, approvals };
}

test('approval signs plan binding and consumes exactly once', () => {
  const { dir, approvals } = setup();
  try {
    const plan = makePlan();
    const approval = approvals.issue(plan);
    assert.match(approval.approvalId, /^apr-/);
    assert.equal(approval.signature.length, 64);
    const verified = approvals.verify(approval.approvalId, approvalBinding(plan));
    assert.equal(verified.planDigest, plan.planDigest);
    approvals.consume(approval.approvalId);
    assert.throws(
      () => approvals.verify(approval.approvalId, approvalBinding(plan)),
      (error) => error.code === 'APPROVAL_REPLAY',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('approval rejects expiry, tampering and state mismatch', () => {
  const expired = setup(0);
  try {
    const plan = makePlan();
    const approval = expired.approvals.issue(plan);
    assert.throws(
      () => expired.approvals.verify(approval.approvalId, approvalBinding(plan)),
      (error) => error.code === 'APPROVAL_EXPIRED',
    );
  } finally {
    fs.rmSync(expired.dir, { recursive: true, force: true });
  }

  const { dir, approvals } = setup();
  try {
    const plan = makePlan();
    const approval = approvals.issue(plan);
    const file = path.join(dir, `${approval.approvalId}.json`);
    const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
    tampered.head = 'd'.repeat(40);
    fs.writeFileSync(file, JSON.stringify(tampered));
    assert.throws(
      () => approvals.verify(approval.approvalId, approvalBinding(plan)),
      (error) => error.code === 'APPROVAL_SIGNATURE_INVALID',
    );

    const approval2 = approvals.issue(plan);
    const changedPlan = makePlan({ head: 'e'.repeat(40) });
    assert.throws(
      () => approvals.verify(approval2.approvalId, approvalBinding(changedPlan)),
      (error) => error.code === 'APPROVAL_STATE_MISMATCH',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
