import { fail } from './errors.js';
import { PROJECT_IDS, resolveWorkspace } from './project-registry.js';

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
});

const ALLOWED_ARGUMENTS = new Set(['projectId', 'workspaceId', 'paths', 'message']);
const MAX_PATHS = 100;

function output() {
  return {
    schema: OUTPUT_SCHEMA,
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    },
  };
}

function define(name, description, parameters, execute, timeoutMs = 60000) {
  return { name, description, parameters, output: output(), execute, timeoutMs };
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

function parameters() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'paths', 'message'],
    properties: {
      projectId: {
        type: 'string',
        enum: [...PROJECT_IDS],
        description: 'Registered project id; autonomous upload must be configured for it.',
      },
      workspaceId: {
        type: 'string',
        description: 'Worktree id. Required for example-site (main or preview).',
      },
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_PATHS,
        items: { type: 'string' },
        description: 'Exact repo-relative regular files to commit; no directories, globs, duplicates or unchanged files.',
      },
      message: {
        type: 'string',
        description: 'Commit message; the autonomous trailer is appended when configured.',
      },
    },
  };
}

function auditMeta(value) {
  const meta = {};
  if (value === null || typeof value !== 'object') return meta;
  for (const key of ['planDigest', 'commitSha', 'remoteShaBefore', 'remoteRef']) {
    if (typeof value[key] === 'string') meta[key] = value[key];
  }
  // git_upload reports remoteShaBefore + remoteShaAfter (verified SHA); the
  // audit record keeps the single post-push `remoteSha` field as well.
  const verifiedRemoteSha = typeof value.remoteSha === 'string'
    ? value.remoteSha
    : (typeof value.remoteShaAfter === 'string' ? value.remoteShaAfter : null);
  if (verifiedRemoteSha !== null) meta.remoteSha = verifiedRemoteSha;
  if (typeof value.pushed === 'boolean') meta.pushed = value.pushed;
  return meta;
}

export function createAutonomousTools({ autonomousService, audit, registry = { resolveWorkspace } } = {}) {
  if (!autonomousService) fail('INVALID_ARGUMENT', 'autonomous tools require an autonomous service');
  if (!audit) fail('INVALID_ARGUMENT', 'autonomous tools require an audit log');
  if (!registry || typeof registry.resolveWorkspace !== 'function') {
    fail('INVALID_ARGUMENT', 'autonomous tools require a workspace registry');
  }

  function parseArguments(rawArgs) {
    const args = ensureObject(rawArgs);
    assertOnlyKeys(args, ALLOWED_ARGUMENTS);
    const projectId = requireString(args, 'projectId');
    const workspaceId = optionalString(args, 'workspaceId');
    const paths = stringArray(args, 'paths', MAX_PATHS);
    const message = requireString(args, 'message');
    const { project, workspace } = registry.resolveWorkspace(projectId, workspaceId);
    return { project, workspace, paths, message };
  }

  async function audited({ tool, projectId, workspaceId, operation, exec, decisionFor, reasonFor, run }) {
    const started = Date.now();
    const auditProject = typeof projectId === 'string' && projectId.length > 0 ? projectId : '_system';
    const sessionId = exec?.agent?.id ?? null;
    try {
      const value = await run();
      const decision = decisionFor ? decisionFor(value) : 'allowed';
      const record = {
        tool,
        operation,
        decision,
        autonomous: true,
        projectId: auditProject,
        workspaceId: workspaceId ?? (typeof value?.workspaceId === 'string' ? value.workspaceId : null),
        sessionId,
        durationMs: Date.now() - started,
        ...auditMeta(value),
      };
      if (decision !== 'allowed') record.reason = reasonFor ? reasonFor(value) : 'BLOCKED';
      await audit.append(auditProject, record);
      return value;
    } catch (error) {
      const record = {
        tool,
        operation,
        decision: 'denied',
        autonomous: true,
        projectId: auditProject,
        workspaceId: workspaceId ?? null,
        sessionId,
        durationMs: Date.now() - started,
        reason: error?.code ?? 'INTERNAL_ERROR',
      };
      if (typeof error?.details?.commitSha === 'string') record.commitSha = error.details.commitSha;
      if (typeof error?.details?.remoteShaBefore === 'string') record.remoteShaBefore = error.details.remoteShaBefore;
      await audit.append(auditProject, record);
      throw error;
    }
  }

  const uploadPlan = define(
    'git_upload_plan',
    'Read-only autonomous upload preview for a registered project: branch/upstream policy, exact file hashes, secret scan, commit message/trailer and live remote SHA. Blocked policy/content/state results come back as allowed:false with blockedReasons; it never stages, commits or pushes. Autonomous upload must be enabled in the plugin config.',
    parameters(),
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return audited({
        tool: 'git_upload_plan',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'autonomous-upload-plan',
        exec,
        decisionFor: (value) => (value?.allowed === true ? 'allowed' : 'denied'),
        reasonFor: (value) => value?.blockedReasons?.[0]?.code ?? 'BLOCKED',
        run: async () => {
          const { project, workspace, paths, message } = parseArguments(rawArgs);
          const result = await autonomousService.plan({
            project,
            workspace,
            paths,
            message,
            signal: exec?.signal,
          });
          return { ...result, projectLabel: project.label };
        },
      });
    },
  );

  const upload = define(
    'git_upload',
    'Autonomous upload for a configured project: re-runs the policy/content/remote plan, commits exactly the allowlisted regular files through a temporary index, pushes fast-forward-only to origin and verifies the remote SHA. Requires autonomous.enabled and a per-project branch/path allowlist; failures throw instead of reporting partial success, and a commit made before a failed push is kept locally.',
    parameters(),
    async (rawArgs, exec) => {
      const projectHint = hint(rawArgs);
      return audited({
        tool: 'git_upload',
        projectId: projectHint.projectId,
        workspaceId: projectHint.workspaceId,
        operation: 'autonomous-upload',
        exec,
        run: async () => {
          const { project, workspace, paths, message } = parseArguments(rawArgs);
          const result = await autonomousService.upload({
            project,
            workspace,
            paths,
            message,
            signal: exec?.signal,
          });
          return { ...result, projectLabel: project.label };
        },
      });
    },
    120000,
  );

  return [uploadPlan, upload];
}
