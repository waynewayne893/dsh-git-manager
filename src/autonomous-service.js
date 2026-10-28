import { GitManagerError, fail } from './errors.js';
import {
  assertPathPrefixes,
  buildUploadTrailer,
  createSecretScanner,
  describeAutonomousPolicy,
  evaluateAutonomousPolicy,
} from './autonomous-policy.js';
import { validateRelativeRepoPath } from './policy.js';
import { acquireWriteLock } from './write-lock.js';

const MAX_MESSAGE = 2000;
const MAX_PATHS = 100;

// Codes that plan() reports as blockedReasons instead of throwing. The contract
// list is extended with state-level codes produced by the reused write-service
// guards (non-fast-forward/remote drift) so a read-only plan can diagnose them
// without throwing. Argument, Git, abort and internal errors still throw.
export const BLOCKING_CODES = Object.freeze([
  'PROJECT_WRITE_FORBIDDEN',
  'PROTECTED_BRANCH',
  'PROJECT_FROZEN',
  'PROJECT_STATUS_ONLY',
  'WRITE_POLICY_BLOCKED',
  'SECRET_CONTENT_DETECTED',
  'SENSITIVE_PATH_BLOCKED',
  'UNPUSHED_COMMITS_PRESENT',
  'REMOTE_AHEAD',
  'FILE_NOT_CHANGED',
  'FILE_TOO_LARGE',
  'UNSAFE_FILE_TYPE',
  'PATH_OUTSIDE_ALLOWLIST',
  'CONFLICTED_WORKTREE',
  'STAGED_CHANGES_PRESENT',
  'REPOSITORY_BUSY',
  'BRANCH_MISMATCH',
  'ORIGIN_MISMATCH',
  'ANCHOR_MISMATCH',
  'NON_FAST_FORWARD',
  'REMOTE_SHA_MISMATCH',
  'STATE_CHANGED',
  'FILE_NOT_FOUND',
  'COMMIT_PARENT_MISMATCH',
]);

const BLOCKING = new Set(BLOCKING_CODES);

export function isBlockingCode(code) {
  if (typeof code !== 'string') return false;
  return code.startsWith('AUTONOMOUS_') || code.startsWith('REPO_') || BLOCKING.has(code);
}

function normalizeUploadPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_PATHS) {
    fail('INVALID_ARGUMENT', `paths must contain 1-${MAX_PATHS} files`);
  }
  const normalized = [];
  const seen = new Set();
  for (const item of paths) {
    if (typeof item !== 'string' || item.length === 0) {
      fail('INVALID_ARGUMENT', 'paths must contain non-empty strings');
    }
    const relative = validateRelativeRepoPath(item);
    if (seen.has(relative)) fail('INVALID_ARGUMENT', 'duplicate path in allowlist');
    seen.add(relative);
    normalized.push(relative);
  }
  return normalized;
}

function normalizeUploadMessage(value) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', 'message must be a string');
  const message = value.trim();
  if (message.length === 0 || message.length > MAX_MESSAGE) {
    fail('INVALID_ARGUMENT', `message must be 1-${MAX_MESSAGE} characters`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(message)) {
    fail('INVALID_ARGUMENT', 'message contains unsupported control characters');
  }
  return message;
}

function assertServiceInputs(project, workspace) {
  if (project === null || typeof project !== 'object' || typeof project.id !== 'string' || project.id.length === 0) {
    fail('INVALID_ARGUMENT', 'a project object is required');
  }
  if (
    workspace === null
    || typeof workspace !== 'object'
    || typeof workspace.id !== 'string'
    || typeof workspace.root !== 'string'
    || typeof workspace.branch !== 'string'
  ) {
    fail('INVALID_ARGUMENT', 'a workspace object is required');
  }
}

export function createAutonomousService({ writeService, config, now = () => new Date() } = {}) {
  if (!writeService) fail('INVALID_ARGUMENT', 'autonomous service requires a write service');
  if (!config) fail('INVALID_ARGUMENT', 'autonomous service requires config');

  function autonomousEnabled() {
    return config.autonomous?.enabled === true;
  }

  function elapsedMs(startedAt) {
    const end = now();
    const start = startedAt instanceof Date ? startedAt.getTime() : Number(startedAt);
    const finish = end instanceof Date ? end.getTime() : Number(end);
    const delta = finish - start;
    return Number.isFinite(delta) && delta >= 0 ? Math.round(delta) : 0;
  }

  async function buildPlan({ project, workspace, paths, message, signal, checkFastForward }) {
    assertServiceInputs(project, workspace);
    const normalizedPaths = normalizeUploadPaths(paths);
    const normalizedMessage = normalizeUploadMessage(message);
    const policyView = describeAutonomousPolicy(config, project);
    const branch = typeof workspace.branch === 'string' ? workspace.branch : null;
    const trailerText = buildUploadTrailer(project, workspace, branch ?? '');
    const trailerEnabled = config.autonomous?.commitTrailer !== false;
    const partial = {
      projectId: project.id,
      workspaceId: workspace.id,
      branch,
      head: null,
      origin: typeof project.origin === 'string' ? project.origin : null,
      policy: { ...policyView, matchedPathPrefixes: [] },
      files: [],
      message: normalizedMessage,
      finalMessage: trailerEnabled ? `${normalizedMessage}\n\n${trailerText}` : normalizedMessage,
      trailer: trailerEnabled ? trailerText : null,
      upstream: { ahead: null, behind: null },
      remoteSha: null,
      planDigest: null,
    };

    // Disabled autonomy is answered before any Git or network call so the
    // always-registered tools stay zero-side-effect in the default profile.
    if (!autonomousEnabled()) {
      return {
        allowed: false,
        reason: {
          code: 'AUTONOMOUS_DISABLED',
          message: 'autonomous upload is disabled in the plugin config',
        },
        partial,
      };
    }

    try {
      const context = await writeService.inspect(project, workspace, { signal });
      partial.branch = context.branch;
      partial.head = context.head;
      partial.origin = context.origin;
      partial.upstream = {
        ahead: context.status.branch.ahead,
        behind: context.status.branch.behind,
      };
      const decision = evaluateAutonomousPolicy(project, workspace, config, {
        branch: context.branch,
        status: context.status,
      });
      partial.matchedPathPrefixes = assertPathPrefixes(normalizedPaths, decision.pathPrefixes);
      partial.policy = { ...partial.policy, matchedPathPrefixes: partial.matchedPathPrefixes };

      const commitPlan = await writeService.prepareCommit(project, workspace, {
        paths: normalizedPaths,
        message: partial.finalMessage,
        signal,
        policyOverride: { mode: 'feature_only' },
        contentScanner: decision.secretScan ? createSecretScanner() : undefined,
      });
      if (commitPlan.head !== context.head || commitPlan.branch !== context.branch) {
        fail('STATE_CHANGED', 'repository state changed while preparing the autonomous plan');
      }
      partial.files = commitPlan.files;
      partial.planDigest = commitPlan.planDigest;
      if (partial.files.length > decision.maxFiles) {
        fail('AUTONOMOUS_TOO_MANY_FILES', `upload allowlist exceeds the configured maxFiles (${decision.maxFiles})`);
      }
      const totalBytes = partial.files.reduce((sum, file) => sum + file.size, 0);
      if (totalBytes > decision.maxTotalBytes) {
        fail('AUTONOMOUS_TOTAL_SIZE_EXCEEDED', 'upload allowlist exceeds the configured maxTotalBytes');
      }

      let remotePlan;
      if (checkFastForward === true) {
        remotePlan = await writeService.preparePush(project, workspace, {
          remoteRef: `refs/heads/${context.branch}`,
          signal,
          policyOverride: { mode: 'feature_only' },
        });
        partial.remoteSha = remotePlan.expectedRemoteSha;
      } else {
        remotePlan = await writeService.readRemoteRef(project, workspace, {
          remoteRef: `refs/heads/${context.branch}`,
          signal,
        });
        partial.remoteSha = remotePlan.remoteSha;
      }
      return { allowed: true, partial, commitPlan, remotePlan, decision };
    } catch (error) {
      if (isBlockingCode(error?.code)) {
        const reason = { code: error.code, message: error.message };
        // SECRET_CONTENT_DETECTED carries { path, pattern } (never the matched
        // content); plan() keeps the contract-shaped blockedReasons but upload()
        // rethrows this object so callers can inspect the safe match metadata.
        if (error.details !== null && typeof error.details === 'object' && !Array.isArray(error.details)) {
          reason.details = error.details;
        }
        return { allowed: false, reason, partial };
      }
      throw error;
    }
  }

  async function plan({ project, workspace, paths, message, signal } = {}) {
    const built = await buildPlan({
      project,
      workspace,
      paths,
      message,
      signal,
      checkFastForward: true,
    });
    const partial = built.partial;
    return {
      ok: true,
      kind: 'autonomous-upload-plan',
      projectId: project.id,
      workspaceId: workspace.id,
      branch: partial.branch,
      head: partial.head,
      origin: partial.origin,
      allowed: built.allowed,
      blockedReasons: built.allowed
        ? []
        : [{ code: built.reason.code, message: built.reason.message }],
      policy: partial.policy,
      files: built.allowed ? partial.files : [],
      message: partial.message,
      finalMessage: partial.finalMessage,
      trailer: partial.trailer,
      upstream: partial.upstream,
      remoteSha: partial.remoteSha,
      planDigest: built.allowed ? partial.planDigest : null,
      readOnly: true,
      writePolicy: 'autonomous',
      executable: false,
    };
  }

  async function upload({ project, workspace, paths, message, signal } = {}) {
    const startedAt = now();
    assertServiceInputs(project, workspace);
    const normalizedPaths = normalizeUploadPaths(paths);
    const normalizedMessage = normalizeUploadMessage(message);
    if (!autonomousEnabled()) {
      fail('AUTONOMOUS_DISABLED', 'autonomous upload is disabled in the plugin config');
    }
    const release = acquireWriteLock(config.approvalDir, `${project.id}-${workspace.id}`, { now });
    try {
      const built = await buildPlan({
        project,
        workspace,
        paths: normalizedPaths,
        message: normalizedMessage,
        signal,
        checkFastForward: false,
      });
      if (!built.allowed) {
        const details = built.reason.details !== null && typeof built.reason.details === 'object'
          ? built.reason.details
          : {};
        throw new GitManagerError(built.reason.code, built.reason.message, {
          ...details,
          blockedReasons: [{ code: built.reason.code, message: built.reason.message }],
        });
      }
      const partial = built.partial;
      const committed = await writeService.executePreparedCommit(
        project,
        workspace,
        built.commitPlan,
        { signal },
      );
      let pushPlan;
      try {
        pushPlan = await writeService.preparePush(project, workspace, {
          remoteRef: `refs/heads/${partial.branch}`,
          expectedRemoteSha: partial.remoteSha,
          signal,
          policyOverride: { mode: 'feature_only' },
        });
        if (pushPlan.head !== committed.commitSha) {
          fail('STATE_CHANGED', 'HEAD changed after the autonomous commit was created');
        }
        await writeService.executePreparedPush(project, workspace, pushPlan, { signal });
      } catch (error) {
        if (error?.code === 'ABORTED') throw error;
        fail('PUSH_FAILED_AFTER_COMMIT', 'push failed after the commit was created; the local commit was kept', {
          commitSha: committed.commitSha,
          remoteShaBefore: partial.remoteSha,
          exitCode: typeof error?.details?.exitCode === 'number' ? error.details.exitCode : null,
          stderr: typeof error?.details?.stderr === 'string' ? error.details.stderr.slice(0, 1000) : '',
          reason: error?.code ?? 'INTERNAL_ERROR',
        });
      }

      return {
        ok: true,
        kind: 'autonomous-upload',
        projectId: project.id,
        workspaceId: workspace.id,
        branch: partial.branch,
        parentHead: committed.parent,
        commitSha: committed.commitSha,
        message: partial.finalMessage,
        trailer: partial.trailer,
        files: partial.files,
        remoteName: pushPlan.remoteName,
        remoteRef: pushPlan.remoteRef,
        remoteShaBefore: partial.remoteSha,
        remoteShaAfter: committed.commitSha,
        pushed: true,
        pushVerified: true,
        aheadBefore: partial.upstream.ahead,
        durationMs: elapsedMs(startedAt),
        autonomous: true,
        readOnly: false,
        writePolicy: 'autonomous',
      };
    } finally {
      release();
    }
  }

  return { plan, upload };
}
