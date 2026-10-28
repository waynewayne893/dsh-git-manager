import os from 'node:os';
import path from 'node:path';
import { loadRuntimeConfig } from './config.js';
import { createAuditLog } from './audit.js';
import { createGitRunner } from './git-runner.js';
import { createRepositoryService } from './repository.js';
import { createTools } from './tools.js';
import { createApprovalService } from './approval.js';
import { createWriteService } from './write-service.js';
import { createWriteTools } from './write-tools.js';
import { createAutonomousService } from './autonomous-service.js';
import { createAutonomousTools } from './autonomous-tools.js';
import { fail } from './errors.js';
import { assertAuditDirOutsideProjects, assertGitPath } from './policy.js';

export function applyGitManager(ctx, rawConfig) {
  const config = loadRuntimeConfig(rawConfig);
  if (!config.enabled) return [];

  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    fail('TOOLS_UNAVAILABLE', 'the tools service is required');
  }
  if (typeof ctx.effect !== 'function') {
    fail('EFFECT_UNAVAILABLE', 'the Cordis effect service is required');
  }

  assertGitPath(config.gitPath);
  assertAuditDirOutsideProjects(config.auditDir);

  const emptyHooksPath = path.win32.join(
    os.tmpdir(),
    `dsh-git-manager-empty-hooks-${process.pid}-${Date.now()}`,
  );

  const audit = createAuditLog({ dir: config.auditDir });
  const runGit = createGitRunner({ gitPath: config.gitPath });
  const repository = createRepositoryService({
    runGit,
    emptyHooksPath,
    config,
  });

  // The write service is always created: the approval service (and the HMAC
  // key it needs) is only required for the manual writeEnabled tools, while
  // the autonomous tools re-check autonomous.enabled at call time.
  let approvals;
  if (config.writeEnabled) {
    const secret = process.env.DSH_GIT_MANAGER_APPROVAL_KEY;
    if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
      fail('APPROVAL_KEY_REQUIRED', 'writeEnabled requires DSH_GIT_MANAGER_APPROVAL_KEY of at least 32 bytes');
    }
    assertAuditDirOutsideProjects(config.approvalDir);
    approvals = createApprovalService({ dir: config.approvalDir, secret });
  }
  if (config.autonomous.enabled) {
    // The write lock shares approvalDir with the HMAC tools.
    assertAuditDirOutsideProjects(config.approvalDir);
  }

  const writeService = createWriteService({
    runGit,
    config,
    emptyHooksPath,
    ...(approvals === undefined ? {} : { approvals }),
  });
  const writeTools = config.writeEnabled ? createWriteTools({ writeService, audit }) : [];
  const autonomousService = createAutonomousService({ writeService, config });
  const autonomousTools = createAutonomousTools({ autonomousService, audit });

  const tools = [...createTools({ config, repository, audit }), ...writeTools, ...autonomousTools];

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool));
  }

  return tools.map((tool) => tool.name);
}
