import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from './errors.js';
import {
  baseArgs,
  configGetArgs,
  configRegexpArgs,
  mergeBaseArgs,
  statusArgs,
} from './git-commands.js';
import { parseStatusV2 } from './parsers.js';
import {
  isPathInside,
  isProtectedBranch,
  samePath,
  validateRelativeRepoPath,
} from './policy.js';
import { isSensitivePath } from './proposal.js';
import { approvalBinding, computePlanDigest } from './approval.js';
import { acquireWriteLock } from './write-lock.js';

const DEFAULT_POLICIES = Object.freeze({
  'example-site': Object.freeze({ mode: 'frozen', reason: 'PERSONAL_FREEZE' }),
  'example-app': Object.freeze({ mode: 'feature_only' }),
  'example-model': Object.freeze({ mode: 'feature_only' }),
  'example-paper': Object.freeze({ mode: 'status_only' }),
});

export const WRITE_POLICIES = DEFAULT_POLICIES;

const MAX_MESSAGE = 2000;
const MAX_COMMIT_FILES = 100;
const MAX_COMMIT_FILE_BYTES = 10 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeMessage(value) {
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

function normalizeRemoteRef(value, branch) {
  const ref = value ?? `refs/heads/${branch}`;
  if (typeof ref !== 'string' || ref.length > 256 || ref.length === 0) {
    fail('INVALID_ARGUMENT', 'remoteRef must be a non-empty string');
  }
  if (!ref.startsWith('refs/heads/')) fail('INVALID_REMOTE_REF', 'only branch refs are supported');
  if (/[\u0000-\u001f ~^:?*[\\]/.test(ref) || ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.lock')) {
    fail('INVALID_REMOTE_REF', 'remoteRef is not a safe branch ref');
  }
  const name = ref.slice('refs/heads/'.length);
  if (isProtectedBranch(name)) fail('PROTECTED_BRANCH', 'protected branches cannot be push targets');
  return ref;
}

function assertPolicy(project, policy, action, branch) {
  if (policy.mode === 'frozen') fail('PROJECT_FROZEN', `${action} is blocked by project freeze`);
  if (policy.mode === 'status_only') fail('PROJECT_STATUS_ONLY', `${action} is not available for this project`);
  if (policy.mode === 'feature_only' && isProtectedBranch(branch)) {
    fail('PROTECTED_BRANCH', `${action} requires a non-protected feature branch`);
  }
  if (policy.mode !== 'allow' && policy.mode !== 'feature_only') {
    fail('WRITE_POLICY_BLOCKED', `${action} is blocked by project policy`);
  }
}

function resolvePolicy(policyOverride, policyFor, project) {
  if (policyOverride === undefined) return policyFor(project);
  if (policyOverride === null || typeof policyOverride !== 'object' || Array.isArray(policyOverride)) {
    fail('INVALID_ARGUMENT', 'policyOverride must be an object');
  }
  return policyOverride;
}

function requireCommitPlan(plan) {
  if (plan === null || typeof plan !== 'object' || plan.kind !== 'commit') {
    fail('INVALID_ARGUMENT', 'a prepared commit plan is required');
  }
  if (!Array.isArray(plan.files) || plan.files.length === 0) {
    fail('INVALID_ARGUMENT', 'prepared commit plan has no files');
  }
  if (plan.files.some((file) => file === null || typeof file.path !== 'string' || file.path.length === 0)) {
    fail('INVALID_ARGUMENT', 'prepared commit plan has invalid file entries');
  }
  if (typeof plan.message !== 'string' || plan.message.length === 0) {
    fail('INVALID_ARGUMENT', 'prepared commit plan has no message');
  }
  if (typeof plan.head !== 'string' || !SHA_RE.test(plan.head)) {
    fail('INVALID_ARGUMENT', 'prepared commit plan has no valid HEAD');
  }
  if (typeof plan.branch !== 'string' || plan.branch.length === 0) {
    fail('INVALID_ARGUMENT', 'prepared commit plan has no branch');
  }
}

function requirePushPlan(plan) {
  if (plan === null || typeof plan !== 'object' || plan.kind !== 'push') {
    fail('INVALID_ARGUMENT', 'a prepared push plan is required');
  }
  if (typeof plan.remoteRef !== 'string' || !plan.remoteRef.startsWith('refs/heads/')) {
    fail('INVALID_ARGUMENT', 'prepared push plan has no branch remote ref');
  }
  if (typeof plan.head !== 'string' || !SHA_RE.test(plan.head)) {
    fail('INVALID_ARGUMENT', 'prepared push plan has no valid HEAD');
  }
  if (typeof plan.branch !== 'string' || plan.branch.length === 0) {
    fail('INVALID_ARGUMENT', 'prepared push plan has no branch');
  }
}

function writeEnv(extra = {}) {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...extra,
  };
}

export function createWriteService({
  runGit,
  config,
  emptyHooksPath,
  approvals,
  policyFor = (project) => DEFAULT_POLICIES[project.id] ?? Object.freeze({ mode: 'blocked' }),
  now = () => new Date(),
} = {}) {
  if (typeof runGit !== 'function') fail('INVALID_ARGUMENT', 'write service requires runGit');
  if (!config) fail('INVALID_ARGUMENT', 'write service requires config');

  const baseOptions = (workspace, signal) => ({
    cwd: workspace.root,
    signal,
    timeoutMs: config.timeoutMs,
    maxOutputBytes: config.maxOutputBytes,
  });

  async function runText(args, options, operation) {
    const result = await runGit(args, options);
    if (result.aborted) fail('ABORTED', 'Git operation was aborted');
    if (result.timedOut) fail('GIT_TIMEOUT', `Git ${operation} timed out`);
    if (result.exitCode !== 0) {
      fail('GIT_FAILED', `Git ${operation} failed`, {
        exitCode: result.exitCode,
        stderr: result.stderr.slice(0, 1000),
      });
    }
    return result.stdout;
  }

  async function gitPath(root, name, options) {
    const output = await runText(
      [...baseArgs({ root, emptyHooksPath, network: false }), 'rev-parse', '--git-path', name],
      options,
      'git path lookup',
    );
    const value = output.trim();
    return path.win32.isAbsolute(value) ? path.win32.normalize(value) : path.win32.resolve(root, value);
  }

  async function readStatus(root, options) {
    const args = [...baseArgs({ root, emptyHooksPath, network: false }), 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=all'];
    return parseStatusV2(await runText(args, options, 'status'));
  }

  async function readState(root, options) {
    const names = ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
    const blocked = [];
    for (const name of names) {
      const target = await gitPath(root, name, options);
      if (fs.existsSync(target)) blocked.push(name);
    }
    if (blocked.length > 0) fail('REPOSITORY_BUSY', `repository has active Git state: ${blocked.join(', ')}`);
  }

  async function readContext(project, workspace, options) {
    const rootOutput = await runText(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-parse', '--show-toplevel'],
      options,
      'repository root',
    );
    if (!samePath(rootOutput.trim(), workspace.root)) {
      fail('REPO_ROOT_MISMATCH', 'Git worktree root does not match the registered root');
    }
    const common = await runText(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-parse', '--git-common-dir'],
      options,
      'common directory',
    );
    const commonPath = path.win32.isAbsolute(common.trim())
      ? path.win32.normalize(common.trim())
      : path.win32.resolve(workspace.root, common.trim());
    if (!samePath(commonPath, path.win32.join(project.commonRoot, '.git'))) {
      fail('REPO_COMMON_DIR_MISMATCH', 'Git common dir does not match the repository group');
    }

    const branchResult = await runGit(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'symbolic-ref', '--quiet', '--short', 'HEAD'],
      options,
    );
    if (branchResult.exitCode !== 0) fail('BRANCH_MISMATCH', 'HEAD is detached');
    const branch = branchResult.stdout.trim();
    if (branch !== workspace.branch) fail('BRANCH_MISMATCH', 'current branch does not match the registered branch');
    const head = (await runText(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-parse', 'HEAD'],
      options,
      'HEAD',
    )).trim();

    const originResult = await runGit(
      configGetArgs({ root: workspace.root, emptyHooksPath, network: false }, 'remote.origin.url'),
      options,
    );
    if (originResult.exitCode !== 0) fail('ORIGIN_MISMATCH', 'origin URL is missing');
    const origin = originResult.stdout.trim();
    if (origin !== project.origin) fail('ORIGIN_MISMATCH', 'origin does not match the registry');

    const rootCommit = (await runText(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-list', '--max-parents=0', 'HEAD'],
      options,
      'root commit',
    )).trim();
    if (rootCommit !== project.anchorCommit) fail('ANCHOR_MISMATCH', 'repository root commit does not match the anchor');

    await readState(workspace.root, options);
    const status = await readStatus(workspace.root, options);
    if (status.branch.head !== branch || status.branch.oid !== head) {
      fail('STATE_CHANGED', 'repository state changed while reading');
    }
    if (status.counts.conflicted > 0) fail('CONFLICTED_WORKTREE', 'conflicted files are present');
    if (status.counts.staged > 0) fail('STAGED_CHANGES_PRESENT', 'index must be clean before a write plan');
    return { branch, head, origin, status };
  }

  async function checkAttributes(root, paths, options) {
    const config = await runGit(
      configRegexpArgs({ root, emptyHooksPath, network: false }, '^filter\\.', { local: false }),
      options,
    );
    if (config.exitCode === 0 && config.stdout.trim() !== '') {
      fail('FILTER_CONFIGURED', 'repository has Git filter configuration');
    }
    if (config.exitCode !== 0 && config.exitCode !== 1) fail('GIT_FAILED', 'filter configuration lookup failed');

    const hooks = await runGit(
      configGetArgs({ root, emptyHooksPath, network: false }, 'core.hooksPath'),
      options,
    );
    if (hooks.exitCode === 0 && hooks.stdout.trim() !== '') {
      fail('HOOKS_CONFIGURED', 'repository configures a hooks path');
    }
    if (hooks.exitCode !== 0 && hooks.exitCode !== 1) fail('GIT_FAILED', 'hooks configuration lookup failed');

    const attrArgs = [
      ...baseArgs({ root, emptyHooksPath, network: false }),
      'check-attr',
      '-z',
      'filter',
      'diff',
      'merge',
      'text',
      'eol',
      '--',
      ...paths,
    ];
    const attrs = await runText(attrArgs, options, 'attribute check');
    const fields = attrs.split('\0');
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const value = fields[index + 2];
      if (value !== 'unspecified' && value !== 'unset') {
        fail('ATTRIBUTE_RISK', 'repository has a filter/attribute that can transform content');
      }
    }
  }

  async function collectFiles(project, workspace, status, rawPaths, options, contentScanner) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_COMMIT_FILES) {
      fail('INVALID_ARGUMENT', `paths must contain 1-${MAX_COMMIT_FILES} files`);
    }
    const seen = new Set();
    const files = [];
    const entryByPath = new Map(status.entries.map((entry) => [entry.path, entry]));
    for (const rawPath of rawPaths) {
      if (typeof rawPath !== 'string') fail('INVALID_ARGUMENT', 'paths must contain strings');
      const relative = validateRelativeRepoPath(rawPath);
      if (seen.has(relative)) fail('INVALID_ARGUMENT', 'duplicate path in allowlist');
      seen.add(relative);
      if (isSensitivePath(relative)) fail('SENSITIVE_PATH_BLOCKED', 'sensitive paths cannot be committed');
      if (!entryByPath.has(relative)) fail('FILE_NOT_CHANGED', `allowlist path is not a changed file: ${relative}`);
      const entry = entryByPath.get(relative);
      if (entry.kind === 'conflicted') fail('CONFLICTED_WORKTREE', 'conflicted files cannot be committed');

      const absolute = path.win32.resolve(workspace.root, relative.replaceAll('/', '\\'));
      if (!isPathInside(workspace.root, absolute)) fail('PATH_OUTSIDE_ALLOWLIST', 'allowlist path escapes the repository');
      let stat;
      try {
        stat = fs.lstatSync(absolute);
      } catch {
        fail('FILE_NOT_FOUND', 'allowlist path does not exist');
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        fail('UNSAFE_FILE_TYPE', 'allowlist entries must be regular files');
      }
      if (stat.size > MAX_COMMIT_FILE_BYTES) fail('FILE_TOO_LARGE', 'allowlist file exceeds the content limit');
      const real = fs.realpathSync.native(absolute);
      if (!isPathInside(workspace.root, real)) fail('PATH_OUTSIDE_ALLOWLIST', 'allowlist file resolves outside the repository');
      const content = fs.readFileSync(real);
      if (contentScanner !== undefined) contentScanner(relative, content);
      files.push({
        path: relative,
        size: content.length,
        sha256: sha256(content),
      });
    }
    return files;
  }

  async function prepareCommit(project, workspace, {
    paths,
    message,
    signal,
    policyOverride,
    contentScanner,
  } = {}) {
    const options = baseOptions(workspace, signal);
    const policy = resolvePolicy(policyOverride, policyFor, project);
    if (contentScanner !== undefined && typeof contentScanner !== 'function') {
      fail('INVALID_ARGUMENT', 'contentScanner must be a function');
    }
    const context = await readContext(project, workspace, options);
    assertPolicy(project, policy, 'commit', context.branch);
    const normalizedMessage = normalizeMessage(message);
    const files = await collectFiles(project, workspace, context.status, paths, options, contentScanner);
    await checkAttributes(workspace.root, files.map((file) => file.path), options);

    const core = {
      version: 1,
      kind: 'commit',
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: workspace.root,
      branch: context.branch,
      head: context.head,
      origin: context.origin,
      files,
      message: normalizedMessage,
      messageHash: sha256(normalizedMessage),
      risk: { level: 'high', notes: ['ADVISORY_ONLY', 'APPROVAL_REQUIRED'] },
    };
    const plan = {
      ...core,
      planDigest: computePlanDigest(core),
      approvalStatus: 'NOT_AUTHORIZED',
      executable: false,
      requiresSeparateAuthorization: true,
    };
    return plan;
  }

  async function executePreparedCommit(project, workspace, plan, { signal } = {}) {
    requireCommitPlan(plan);
    const options = baseOptions(workspace, signal);
    let temporaryIndex = null;
    try {
      const index = await gitPath(workspace.root, 'index', options);
      temporaryIndex = path.join(os.tmpdir(), `dsh-git-manager-index-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      if (fs.existsSync(index)) fs.copyFileSync(index, temporaryIndex);
      else fs.writeFileSync(temporaryIndex, '');
      const env = writeEnv({ GIT_INDEX_FILE: temporaryIndex });

      await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'add', '--', ...plan.files.map((file) => file.path)],
        { ...options, extraEnv: env },
        'commit add',
      );
      const staged = await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'diff', '--cached', '--name-only', '-z', '--'],
        { ...options, extraEnv: env },
        'staged name check',
      );
      const stagedPaths = staged.split('\0').filter(Boolean).sort();
      const expectedPaths = plan.files.map((file) => file.path).sort();
      if (stagedPaths.length !== expectedPaths.length || stagedPaths.some((item, index) => item !== expectedPaths[index])) {
        fail('UNEXPECTED_STAGED_FILES', 'temporary index contains files outside the allowlist');
      }

      await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'commit', '--no-verify', '-m', plan.message],
        { ...options, extraEnv: env },
        'commit',
      );
      const newHead = (await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-parse', 'HEAD'],
        options,
        'commit HEAD',
      )).trim();
      const parent = (await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'rev-parse', 'HEAD^'],
        options,
        'commit parent',
      )).trim();
      if (parent !== plan.head) fail('COMMIT_PARENT_MISMATCH', 'commit parent does not match the approved HEAD');
      // The commit used a temporary index so unrelated staged entries never
      // entered it. Synchronize the real index to the new HEAD without touching
      // the working tree; the plan required a clean real index.
      await runText(
        [...baseArgs({ root: workspace.root, emptyHooksPath, network: false }), 'read-tree', 'HEAD'],
        options,
        'commit index sync',
      );
      await readState(workspace.root, options);
      const status = await readStatus(workspace.root, options);
      if (status.counts.conflicted > 0) fail('COMMIT_VERIFY_FAILED', 'post-commit repository is conflicted');

      return {
        kind: 'commit',
        projectId: project.id,
        workspaceId: workspace.id,
        repositoryGroup: project.repositoryGroup,
        branch: plan.branch,
        parent,
        commitSha: newHead,
        files: plan.files,
        message: plan.message,
        readOnly: false,
      };
    } finally {
      if (temporaryIndex !== null) {
        try {
          fs.unlinkSync(temporaryIndex);
        } catch {
          // best-effort cleanup of a temporary index outside the repository
        }
      }
    }
  }

  async function applyCommit(project, workspace, { approvalId, signal } = {}) {
    if (!approvals) fail('INVALID_ARGUMENT', 'approval service is not configured');
    if (typeof approvalId !== 'string' || approvalId.length === 0) {
      fail('INVALID_ARGUMENT', 'approvalId is required');
    }
    const release = acquireWriteLock(config.approvalDir, `${project.id}-${workspace.id}`, { now });
    try {
      const approval = approvals.read(approvalId);
      if (!Array.isArray(approval.files) || typeof approval.message !== 'string') {
        fail('APPROVAL_INVALID', 'approval has no commit file list or message');
      }
      const plan = await prepareCommit(project, workspace, {
        paths: approval.files.map((file) => file.path),
        message: approval.message,
        signal,
      });
      approvals.verify(approvalId, approvalBinding(plan));
      approvals.consume(approvalId);

      const committed = await executePreparedCommit(project, workspace, plan, { signal });
      return {
        ...committed,
        approvalId,
        approvalStatus: 'CONSUMED',
        writePolicy: 'approval_required',
        executable: false,
        requiresSeparateAuthorization: true,
      };
    } finally {
      release();
    }
  }

  async function readRemoteRef(project, workspace, { remoteRef, signal } = {}) {
    const options = baseOptions(workspace, signal);
    const ref = normalizeRemoteRef(remoteRef, workspace.branch);
    const remoteUrl = (await runText(
      configGetArgs({ root: workspace.root, emptyHooksPath, network: false }, 'remote.origin.url'),
      options,
      'remote URL',
    )).trim();
    if (remoteUrl !== project.origin) fail('ORIGIN_MISMATCH', 'remote URL does not match the registry');
    const remoteOutput = await runText(
      [...baseArgs({ root: workspace.root, emptyHooksPath, network: true }), 'ls-remote', '--heads', 'origin', ref],
      { ...options, network: true, timeoutMs: config.remoteTimeoutMs },
      'remote ref lookup',
    );
    const line = remoteOutput.split(/\r?\n/).find(Boolean);
    return {
      remoteName: 'origin',
      remoteUrl,
      remoteRef: ref,
      remoteSha: line ? line.split(/\s+/)[0] : null,
    };
  }

  async function preparePush(project, workspace, {
    remoteRef,
    expectedRemoteSha,
    signal,
    policyOverride,
  } = {}) {
    const options = baseOptions(workspace, signal);
    const policy = resolvePolicy(policyOverride, policyFor, project);
    const context = await readContext(project, workspace, options);
    assertPolicy(project, policy, 'push', context.branch);
    const remote = await readRemoteRef(project, workspace, { remoteRef, signal });
    if (expectedRemoteSha !== undefined && expectedRemoteSha !== null && remote.remoteSha !== expectedRemoteSha) {
      fail('REMOTE_SHA_MISMATCH', 'remote SHA differs from the expected SHA');
    }
    if (remote.remoteSha !== null) {
      const ancestor = await runGit(
        mergeBaseArgs({ root: workspace.root, emptyHooksPath, network: false }, remote.remoteSha, context.head),
        options,
      );
      if (ancestor.exitCode !== 0) fail('NON_FAST_FORWARD', 'push would not be fast-forward');
    }

    const core = {
      version: 1,
      kind: 'push',
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: workspace.root,
      branch: context.branch,
      head: context.head,
      origin: context.origin,
      remoteName: remote.remoteName,
      remoteUrl: remote.remoteUrl,
      remoteRef: remote.remoteRef,
      expectedRemoteSha: remote.remoteSha,
      newHead: context.head,
      risk: { level: 'high', notes: ['ADVISORY_ONLY', 'APPROVAL_REQUIRED', 'NO_FORCE', 'NO_TAGS', 'FAST_FORWARD_ONLY'] },
    };
    return {
      ...core,
      planDigest: computePlanDigest(core),
      approvalStatus: 'NOT_AUTHORIZED',
      executable: false,
      requiresSeparateAuthorization: true,
    };
  }

  async function executePreparedPush(project, workspace, plan, { signal } = {}) {
    requirePushPlan(plan);
    const options = baseOptions(workspace, signal);
    const remoteName = typeof plan.remoteName === 'string' && plan.remoteName.length > 0 ? plan.remoteName : 'origin';
    await runText(
      [
        ...baseArgs({ root: workspace.root, emptyHooksPath, network: true }),
        'push',
        '--porcelain',
        '--no-follow-tags',
        remoteName,
        `${plan.head}:${plan.remoteRef}`,
      ],
      { ...options, network: true, timeoutMs: config.remoteTimeoutMs },
      'push',
    );
    const verify = await runText(
      [
        ...baseArgs({ root: workspace.root, emptyHooksPath, network: true }),
        'ls-remote',
        '--heads',
        remoteName,
        plan.remoteRef,
      ],
      { ...options, network: true, timeoutMs: config.remoteTimeoutMs },
      'push verification',
    );
    const remoteSha = verify.split(/\r?\n/).find(Boolean)?.split(/\s+/)[0] ?? null;
    if (remoteSha !== plan.head) fail('PUSH_VERIFY_FAILED', 'remote ref does not match the pushed HEAD');

    return {
      kind: 'push',
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      branch: plan.branch,
      remoteName,
      remoteRef: plan.remoteRef,
      remoteSha,
      head: plan.head,
      readOnly: false,
    };
  }

  async function applyPush(project, workspace, { approvalId, signal } = {}) {
    if (!approvals) fail('INVALID_ARGUMENT', 'approval service is not configured');
    if (typeof approvalId !== 'string' || approvalId.length === 0) {
      fail('INVALID_ARGUMENT', 'approvalId is required');
    }
    const release = acquireWriteLock(config.approvalDir, `${project.id}-${workspace.id}`, { now });
    try {
      const approval = approvals.read(approvalId);
      const plan = await preparePush(project, workspace, {
        remoteRef: approval.remoteRef,
        expectedRemoteSha: approval.expectedRemoteSha,
        signal,
      });
      approvals.verify(approvalId, approvalBinding(plan));
      approvals.consume(approvalId);

      const pushed = await executePreparedPush(project, workspace, plan, { signal });
      return {
        ...pushed,
        approvalId,
        approvalStatus: 'CONSUMED',
        writePolicy: 'approval_required',
        executable: false,
        requiresSeparateAuthorization: true,
      };
    } finally {
      release();
    }
  }

  async function inspect(project, workspace, { signal } = {}) {
    return readContext(project, workspace, baseOptions(workspace, signal));
  }

  return {
    prepareCommit,
    applyCommit,
    preparePush,
    applyPush,
    executePreparedCommit,
    executePreparedPush,
    inspect,
    readRemoteRef,
  };
}
