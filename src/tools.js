import { fail } from './errors.js';
import { PROJECT_IDS, getProject, resolveWorkspace } from './project-registry.js';
import { normalizeDiffInput } from './repository.js';
import { validateRelativeRepoPath } from './policy.js';
import { createProposalService } from './proposal.js';

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
});

function objectOutput() {
  return {
    schema: OUTPUT_SCHEMA,
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    },
  };
}

function toolDefinition(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: objectOutput(),
    execute: definition.execute,
    timeoutMs: definition.timeoutMs,
  };
}

function ensureObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_ARGUMENT', 'arguments must be an object');
  }
  return value;
}

function assertOnlyKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) fail('INVALID_ARGUMENT', `unknown argument: ${key}`);
  }
}

function requireString(args, key) {
  if (typeof args[key] !== 'string' || args[key].length === 0) {
    fail('INVALID_ARGUMENT', `${key} must be a non-empty string`);
  }
  return args[key];
}

function optionalString(args, key) {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== 'string') fail('INVALID_ARGUMENT', `${key} must be a string`);
  return args[key];
}

function optionalInteger(args, key, min, max) {
  if (args[key] === undefined) return undefined;
  if (!Number.isInteger(args[key]) || args[key] < min || args[key] > max) {
    fail('INVALID_ARGUMENT', `${key} must be an integer between ${min} and ${max}`);
  }
  return args[key];
}

function optionalStringArray(args, key, maxItems) {
  if (args[key] === undefined) return [];
  if (!Array.isArray(args[key]) || args[key].length > maxItems) {
    fail('INVALID_ARGUMENT', `${key} must be an array of at most ${maxItems} strings`);
  }
  for (const item of args[key]) {
    if (typeof item !== 'string') fail('INVALID_ARGUMENT', `${key} must contain only strings`);
  }
  return args[key];
}

function argumentHint(rawArgs) {
  const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? rawArgs
    : {};
  return {
    projectId: typeof args.projectId === 'string' && args.projectId.length > 0
      ? args.projectId
      : '_system',
    workspaceId: typeof args.workspaceId === 'string' ? args.workspaceId : null,
  };
}

function projectSchema({ required = true } = {}) {
  return {
    type: 'string',
    enum: [...PROJECT_IDS],
    description: required
      ? 'Registered project id. Required; no arbitrary repository path is accepted.'
      : 'Optional registered project id.',
  };
}

function workspaceSchema() {
  return {
    type: 'string',
    description: 'Worktree id. Required for example-site, which has main and preview worktrees.',
  };
}

const COMMON_PROJECT_ARGUMENTS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['projectId'],
  properties: {
    projectId: projectSchema(),
    workspaceId: workspaceSchema(),
  },
});

export function createTools({
  config,
  repository,
  audit,
  registry = { resolveWorkspace },
  proposalService,
}) {
  const proposals = proposalService ?? createProposalService({ repository, config });

  async function audited({
    tool,
    projectId,
    workspaceId,
    operation,
    exec,
    run,
  }) {
    const started = Date.now();
    const auditProject = typeof projectId === 'string' && projectId.length > 0 ? projectId : '_system';
    const sessionId = exec?.agent?.id ?? null;
    try {
      const value = await run();
      const result = {
        ...(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}),
        readOnly: true,
        writePolicy: 'none',
      };
      const proposalMeta = {};
      if (value !== null && typeof value === 'object') {
        if (typeof value.proposalId === 'string') proposalMeta.proposalId = value.proposalId;
        if (typeof value.digest === 'string') proposalMeta.proposalDigest = value.digest;
        if (typeof value.risk?.level === 'string') proposalMeta.riskLevel = value.risk.level;
        if (value.proposal !== null && typeof value.proposal === 'object') {
          if (typeof value.proposal.proposalId === 'string') proposalMeta.proposalId = value.proposal.proposalId;
          if (typeof value.proposal.digest === 'string') proposalMeta.proposalDigest = value.proposal.digest;
          if (typeof value.proposal.risk?.level === 'string') proposalMeta.riskLevel = value.proposal.risk.level;
        }
        if (typeof value.valid === 'boolean') proposalMeta.proposalValid = value.valid;
      }
      const auditRecordProject = auditProject === '_system'
        && value?.proposal !== null
        && typeof value?.proposal === 'object'
        && typeof value.proposal.projectId === 'string'
        ? value.proposal.projectId
        : auditProject;
      const auditRecordWorkspace = workspaceId
        ?? (typeof value?.proposal?.workspaceId === 'string' ? value.proposal.workspaceId : null);
      await audit.append(auditRecordProject, {
        tool,
        operation,
        decision: 'allowed',
        projectId: auditRecordProject,
        workspaceId: auditRecordWorkspace,
        sessionId,
        durationMs: Date.now() - started,
        ...proposalMeta,
      });
      return result;
    } catch (error) {
      const code = error?.code ?? 'INTERNAL_ERROR';
      try {
        await audit.append(auditProject, {
          tool,
          operation,
          decision: 'denied',
          reason: code,
          projectId: auditProject,
          workspaceId: workspaceId ?? null,
          sessionId,
          durationMs: Date.now() - started,
        });
      } catch (auditError) {
        throw auditError;
      }
      throw error;
    }
  }

  const repoInspect = toolDefinition({
    name: 'git_repo_inspect',
    description: 'Read-only repository inspection: root, origin, HEAD, branch, worktrees, locks, state markers and config warnings. Accepts only a registered projectId, never a cwd or path.',
    parameters: COMMON_PROJECT_ARGUMENTS,
    timeoutMs: 30000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_repo_inspect',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'inspect',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const result = await repository.inspect(project, workspace, { signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  });

  const repoStatus = toolDefinition({
    name: 'git_status',
    description: 'Read-only Git status in porcelain v2 form, including branch, ahead/behind, dirty counts and a bounded path list. Accepts only a registered projectId.',
    parameters: COMMON_PROJECT_ARGUMENTS,
    timeoutMs: 30000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_status',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'status',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const result = await repository.status(project, workspace, { signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  });

  const remoteVerify = toolDefinition({
    name: 'git_remote_verify',
    description: 'Read-only origin binding and remote ref verification. Checks the configured origin, alternate write URL absence, anchor revision, bound branch and ls-remote heads/tags. No remote ref update and no write.',
    parameters: COMMON_PROJECT_ARGUMENTS,
    timeoutMs: 60000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_remote_verify',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'remote-verify',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const result = await repository.remoteVerify(project, workspace, { signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  });

  const branchVerify = toolDefinition({
    name: 'git_branch_verify',
    description: 'Read-only branch binding verification: current branch, bound branch, detached state, protected branch status, local ref, upstream and ahead/behind.',
    parameters: COMMON_PROJECT_ARGUMENTS,
    timeoutMs: 30000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_branch_verify',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'branch-verify',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const result = await repository.branchVerify(project, workspace, { signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  });

  const diffInspect = toolDefinition({
    name: 'git_diff',
    description: 'Read-only diff inspection for unstaged, staged or a bounded revision range. External diff, textconv and colors are disabled; paths are repo-relative and validated.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId'],
      properties: {
        projectId: projectSchema(),
        workspaceId: workspaceSchema(),
        mode: {
          type: 'string',
          enum: ['unstaged', 'staged', 'range'],
          default: 'unstaged',
        },
        from: { type: 'string', description: 'Range start; only with mode=range. HEAD, HEAD~N or 7-64 hex.' },
        to: { type: 'string', description: 'Range end; only with mode=range. HEAD, HEAD~N or 7-64 hex.' },
        paths: {
          type: 'array',
          maxItems: 100,
          items: { type: 'string' },
          description: 'Optional repo-relative paths. Absolute paths, .. and .git are rejected.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1024,
          maximum: config.maxDiffBytes,
        },
      },
    },
    timeoutMs: 30000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_diff',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'diff',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId', 'mode', 'from', 'to', 'paths', 'maxBytes']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const mode = optionalString(args, 'mode') ?? 'unstaged';
          const from = optionalString(args, 'from');
          const to = optionalString(args, 'to');
          const paths = optionalStringArray(args, 'paths', 100);
          const maxBytes = optionalInteger(args, 'maxBytes', 1024, config.maxDiffBytes);

          const normalized = normalizeDiffInput({ mode, from, to, paths, maxBytes });
          const safePaths = normalized.paths.map((item) => validateRelativeRepoPath(item));
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const result = await repository.diff(project, workspace, {
            ...normalized,
            paths: safePaths,
            signal: exec?.signal,
          });
          return {
            ...result,
            projectLabel: project.label,
            paths: safePaths,
          };
        },
      });
    },
  });

  const auditQuery = toolDefinition({
    name: 'git_audit_query',
    description: 'Read-only query of the Git Manager audit log. Returns hash-chain status and bounded records; never returns tokens or file contents.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: projectSchema({ required: false }),
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        since: { type: 'string', description: 'Optional ISO date-time lower bound.' },
      },
    },
    timeoutMs: 30000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_audit_query',
        projectId: hint.projectId,
        operation: 'audit-query',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'limit', 'since']));
          const projectId = optionalString(args, 'projectId');
          const limit = optionalInteger(args, 'limit', 1, 500) ?? 100;
          const since = optionalString(args, 'since');
          if (projectId !== undefined) getProject(projectId);
          const result = await audit.query({ projectId, limit, since });
          return { ...result, projectId: projectId ?? null };
        },
      });
    },
  });

  const updatePrepare = toolDefinition({
    name: 'git_update_prepare',
    description: 'Generate a read-only update proposal for a registered worktree. Returns identity, HEAD, live remote verification, change digest, suggested message/target and risks. The proposal is advisory, non-executable and NOT_AUTHORIZED; it never stages, commits, pushes, fetches or changes refs. example-paper returns a status-only report.',
    parameters: COMMON_PROJECT_ARGUMENTS,
    timeoutMs: 60000,
    async execute(rawArgs, exec) {
      const hint = argumentHint(rawArgs);
      return audited({
        tool: 'git_update_prepare',
        projectId: hint.projectId,
        workspaceId: hint.workspaceId,
        operation: 'update-prepare',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
          const proposal = await proposals.prepare(project, workspace, { signal: exec?.signal });
          return { ...proposal, projectLabel: project.label };
        },
      });
    },
  });

  const proposalInspect = toolDefinition({
    name: 'git_update_proposal_inspect',
    description: 'Revalidate a previously generated read-only update proposal against current state. Returns valid/stale, digest comparison and reasons. A valid result is still advisory and NOT_AUTHORIZED; this tool never applies the proposal.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['proposalId'],
      properties: {
        proposalId: {
          type: 'string',
          description: 'Proposal ID returned by git_update_prepare. Proposals are process-local and expire.',
        },
      },
    },
    timeoutMs: 60000,
    async execute(rawArgs, exec) {
      return audited({
        tool: 'git_update_proposal_inspect',
        projectId: '_system',
        operation: 'update-proposal-inspect',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['proposalId']));
          const proposalId = requireString(args, 'proposalId');
          const result = await proposals.inspect(proposalId, { signal: exec?.signal });
          return { ...result, proposalId };
        },
      });
    },
  });

  return [
    repoInspect,
    repoStatus,
    remoteVerify,
    branchVerify,
    diffInspect,
    auditQuery,
    updatePrepare,
    proposalInspect,
  ];
}
