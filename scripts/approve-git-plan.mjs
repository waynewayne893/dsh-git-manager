import fs from 'node:fs';
import path from 'node:path';
import { createApprovalService } from '../src/approval.js';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const planPath = argument('--plan');
const approvalDir = argument('--approval-dir');
const ttlMinutes = Number(argument('--ttl-minutes') ?? '10');
const secret = process.env.DSH_GIT_MANAGER_APPROVAL_KEY;

if (!planPath || !approvalDir) {
  console.error('usage: node scripts/approve-git-plan.mjs --plan <plan.json> --approval-dir <dir> [--ttl-minutes 10]');
  process.exit(2);
}
if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
  console.error('DSH_GIT_MANAGER_APPROVAL_KEY must be set to at least 32 bytes');
  process.exit(2);
}
if (!Number.isInteger(ttlMinutes) || ttlMinutes < 0 || ttlMinutes > 60) {
  console.error('--ttl-minutes must be an integer between 0 and 60');
  process.exit(2);
}

let plan;
try {
  plan = JSON.parse(fs.readFileSync(path.resolve(planPath), 'utf8'));
} catch {
  console.error('plan file is not valid JSON');
  process.exit(2);
}

const approvals = createApprovalService({
  dir: path.resolve(approvalDir),
  secret,
  ttlMs: ttlMinutes * 60 * 1000,
});
const approval = approvals.issue(plan);
console.log(JSON.stringify({
  approvalId: approval.approvalId,
  kind: approval.kind,
  projectId: approval.projectId,
  workspaceId: approval.workspaceId,
  planDigest: approval.planDigest,
  expiresAt: approval.expiresAt,
}, null, 2));
