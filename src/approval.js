import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.js';
import { stableStringify } from './audit.js';

const APPROVAL_ID_RE = /^apr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function signature(secret, value) {
  return crypto.createHmac('sha256', secret).update(stableStringify(value), 'utf8').digest('hex');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function computePlanDigest(plan) {
  return sha256(stableStringify(plan));
}

export function approvalBinding(plan) {
  return {
    version: 1,
    kind: plan.kind,
    projectId: plan.projectId,
    workspaceId: plan.workspaceId,
    repositoryGroup: plan.repositoryGroup,
    branch: plan.branch,
    head: plan.head,
    planDigest: plan.planDigest,
    files: plan.files ?? null,
    message: plan.message ?? null,
    messageHash: plan.messageHash ?? null,
    remoteName: plan.remoteName ?? null,
    remoteUrl: plan.remoteUrl ?? null,
    remoteRef: plan.remoteRef ?? null,
    expectedRemoteSha: plan.expectedRemoteSha ?? null,
    newHead: plan.newHead ?? null,
  };
}

export function createApprovalService({
  dir,
  secret,
  now = () => new Date(),
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  if (typeof dir !== 'string' || dir.length === 0 || !path.isAbsolute(dir)) {
    fail('APPROVAL_DIR_INVALID', 'approvalDir must be an absolute path');
  }
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    fail('APPROVAL_KEY_REQUIRED', 'approval key must be at least 32 bytes');
  }
  const root = path.resolve(dir);
  const usedDir = path.join(root, 'used');
  fs.mkdirSync(root, { recursive: true });

  function approvalPath(approvalId) {
    if (!APPROVAL_ID_RE.test(approvalId)) fail('APPROVAL_ID_INVALID', 'approval id is invalid');
    return path.join(root, `${approvalId}.json`);
  }

  function issue(plan) {
    const binding = approvalBinding(plan);
    const approvalId = `apr-${crypto.randomUUID()}`;
    const issuedAt = now();
    const unsigned = {
      approvalId,
      ...binding,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + ttlMs).toISOString(),
    };
    const approval = {
      ...unsigned,
      signature: signature(secret, unsigned),
    };
    const target = approvalPath(approvalId);
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(temporary, `${JSON.stringify(approval, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, target);
    return approval;
  }

  function read(approvalId) {
    const target = approvalPath(approvalId);
    let text;
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch {
      fail('APPROVAL_NOT_FOUND', 'approval was not found');
    }
    let approval;
    try {
      approval = JSON.parse(text);
    } catch {
      fail('APPROVAL_INVALID', 'approval file is not valid JSON');
    }
    if (approval === null || typeof approval !== 'object' || Array.isArray(approval)) {
      fail('APPROVAL_INVALID', 'approval file is invalid');
    }
    if (approval.approvalId !== approvalId) {
      fail('APPROVAL_INVALID', 'approval id does not match its file');
    }
    return approval;
  }

  function verify(approvalId, expectedBinding) {
    const approval = read(approvalId);
    const { signature: supplied, ...unsigned } = approval;
    if (typeof supplied !== 'string' || !safeEqual(supplied, signature(secret, unsigned))) {
      fail('APPROVAL_SIGNATURE_INVALID', 'approval signature is invalid');
    }
    if (Date.parse(approval.expiresAt) <= now().getTime()) {
      fail('APPROVAL_EXPIRED', 'approval has expired');
    }
    if (fs.existsSync(path.join(usedDir, `${approvalId}.used`))) {
      fail('APPROVAL_REPLAY', 'approval has already been consumed');
    }
    if (stableStringify(approvalBinding(approval)) !== stableStringify(expectedBinding)) {
      fail('APPROVAL_STATE_MISMATCH', 'approval does not bind the current plan');
    }
    return approval;
  }

  function consume(approvalId) {
    fs.mkdirSync(usedDir, { recursive: true });
    const marker = path.join(usedDir, `${approvalId}.used`);
    let handle;
    try {
      handle = fs.openSync(marker, 'wx');
    } catch (error) {
      if (error?.code === 'EEXIST') fail('APPROVAL_REPLAY', 'approval has already been consumed');
      fail('APPROVAL_CONSUME_FAILED', 'approval could not be consumed');
    } finally {
      if (handle !== undefined) fs.closeSync(handle);
    }
  }

  return { issue, read, verify, consume };
}
