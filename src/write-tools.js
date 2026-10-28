import { fail } from './errors.js';
import { PROJECT_IDS, resolveWorkspace } from './project-registry.js';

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

function stringArray(args, key, max) {
  const value = args[key];
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    fail('INVALID_ARGUMENT', `${key} must contain 1-${max} strings`);
  }
  if (value.some((item) => typeof item !== 'string' || item.length === 0)) {
    fail('INVALID_ARGUMENT', `${key} must contain non-empty strings`);
  }
  return value;
}

function hint(rawArgs) {
  const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  return {
    projectId: typeof args.projectId === 'string' && args.projectId.length > 0 ? args.projectId : '_system',
    workspaceId: typeof args.workspaceId === 'string' ? args.workspaceId : null,
  };
}

function output() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    },
  };
}

function define(name, description, parameters, execute, timeoutMs = 60000) {
  return { name, description, parameters, output: output(), execute, timeoutMs };
}

export function createWriteTools({ writeService, audit }) {
  if (!writeService) fail('INVALID_ARGUMENT', 'write tools require a write service');
  if (!audit) fail('INVALID_ARGUMENT', 'write tools require an audit log');

  async function auditedRead({ tool, projectId, workspaceId, operation, exec, run }) {
    const started = Date.now();
    const auditProject = typeof projectId === 'string' && projectId.length > 0 ? projectId : '_system';
    try {
      const value = await run();
      const result = { ...(value ?? {}), readOnly: true, writePolicy: 'none' };
      await audit.append(auditProject, {
        tool,
        operation,
        decision: 'allowed',
        projectId: auditProject,
        workspaceId: workspaceId ?? null,
        sessionId: exec?.agent?.id ?? null,
        durationMs: Date.now() - started,
        ...meta(value),
      });
      return result;
    } catch (error) {
      await audit.append(auditProject, {
        tool,
        operation,
        decision: 'denied',
        reason: error?.code ?? 'INTERNAL_ERROR',
        projectId: auditProject,
        workspaceId: workspaceId ?? null,
        sessionId: exec?.agent?.id ?? null,
        durationMs: Date.now() - started,
      });
      throw error;
    }
  }

  async function auditedWrite({ tool, projectId, workspaceId, operation, exec, run }) {
    const started = Date.now();
    const auditProject = typeof projectId === 'string' && projectId.length > 0 ? projectId : '_system';
    try {
      const value = await run();
      const result = { ...(value ?? {}), readOnly: false, writePolicy: 'approval_required' };
      await audit.append(auditProject, {
        tool,
        operation,
        decision: 'allowed',
        projectId: auditProject,
        workspaceId: workspaceId ?? null,
        sessionId: exec?.agent?.id ?? null,
        durationMs: Date.now() - started,
        ...meta(value),
      });
      return result;
    } catch (error) {
      await audit.append(auditProject, {
        tool,
        operation,
        decision: 'denied',
        reason: error?.code ?? 'INTERNAL_ERROR',
        projectId: auditProject,
        workspaceId: workspaceId ?? null,
        sessionId: exec?.agent?.id ?? null,
        durationMs: Date.now() - started,
      });
      throw error;
    }
  }

  function meta(value) {
    const result = {};
    if (value !== null && typeof value === 'object') {
      for (const key of ['planDigest', 'approvalId', 'commitSha', 'remoteRef', 'remoteSha']) {
        if (typeof value[key] === 'string') result[key] = value[key];
      }
    }
    return result;
  }

  const commitPrepare = define(
    'git_commit_prepare',
    'Build a commit plan for an explicit file allowlist and message. Reports hashes, branch/HEAD and risks; does not stage or commit. Approval is required before apply.',
    {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'paths', 'message'],
      properties: {
        projectId: { type: 'string', enum: [...PROJECT_IDS] },
        workspaceId: { type: 'string' },
        paths: { type: 'array', maxItems: 100, items: { type: 'string' } },
        message: { type: 'string' },
      },
    },
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return auditedRead({
        tool: 'git_commit_prepare',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'commit-prepare',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId', 'paths', 'message']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const paths = stringArray(args, 'paths', 100);
          const message = requireString(args, 'message');
          const { project, workspace } = resolveWorkspace(projectId, workspaceId);
          const plan = await writeService.prepareCommit(project, workspace, { paths, message, signal: exec?.signal });
          return { ...plan, projectLabel: project.label };
        },
      });
    },
  );

  const commitApply = define(
    'git_commit_apply',
    'Apply one fresh, one-time-approved commit plan. Revalidates allowlist content, HEAD, branch, attributes, approval signature and replay state before writing. Real projects remain subject to frozen/protected/status-only policy.',
    {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'approvalId'],
      properties: {
        projectId: { type: 'string', enum: [...PROJECT_IDS] },
        workspaceId: { type: 'string' },
        approvalId: { type: 'string' },
      },
    },
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return auditedWrite({
        tool: 'git_commit_apply',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'commit-apply',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId', 'approvalId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const approvalId = requireString(args, 'approvalId');
          const { project, workspace } = resolveWorkspace(projectId, workspaceId);
          const result = await writeService.applyCommit(project, workspace, { approvalId, signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  );

  const pushPrepare = define(
    'git_push_prepare',
    'Build a push plan bound to one origin branch ref and current remote SHA. Requires a fast-forward and explicit approval; no force, tags, deletion or protected main.',
    {
      type: 'object',
      additionalProperties: false,
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', enum: [...PROJECT_IDS] },
        workspaceId: { type: 'string' },
        remoteRef: { type: 'string' },
        expectedRemoteSha: { type: 'string' },
      },
    },
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return auditedRead({
        tool: 'git_push_prepare',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'push-prepare',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId', 'remoteRef', 'expectedRemoteSha']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const remoteRef = optionalString(args, 'remoteRef');
          const expectedRemoteSha = optionalString(args, 'expectedRemoteSha');
          if (expectedRemoteSha !== undefined && !/^[0-9a-f]{40}$/i.test(expectedRemoteSha)) {
            fail('INVALID_ARGUMENT', 'expectedRemoteSha must be a 40-character hex SHA');
          }
          const { project, workspace } = resolveWorkspace(projectId, workspaceId);
          const plan = await writeService.preparePush(project, workspace, {
            remoteRef,
            expectedRemoteSha,
            signal: exec?.signal,
          });
          return { ...plan, projectLabel: project.label };
        },
      });
    },
  );

  const pushApply = define(
    'git_push_apply',
    'Apply one fresh, one-time-approved push plan to origin. Rechecks remote SHA, fast-forward, ref and replay state; no force, tags, deletion or protected main.',
    {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'approvalId'],
      properties: {
        projectId: { type: 'string', enum: [...PROJECT_IDS] },
        workspaceId: { type: 'string' },
        approvalId: { type: 'string' },
      },
    },
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return auditedWrite({
        tool: 'git_push_apply',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'push-apply',
        exec,
        run: async () => {
          const args = ensureObject(rawArgs);
          assertOnlyKeys(args, new Set(['projectId', 'workspaceId', 'approvalId']));
          const projectId = requireString(args, 'projectId');
          const workspaceId = optionalString(args, 'workspaceId');
          const approvalId = requireString(args, 'approvalId');
          const { project, workspace } = resolveWorkspace(projectId, workspaceId);
          const result = await writeService.applyPush(project, workspace, { approvalId, signal: exec?.signal });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  );

  return [commitPrepare, commitApply, pushPrepare, pushApply];
}
