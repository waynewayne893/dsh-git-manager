import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.js';
import {
  assertPathInside,
  assertWorkspaceRoot,
  canonicalExistingPath,
  canonicalOrigin,
  isProtectedBranch,
  samePath,
  validateRelativeRepoPath,
  validateRevision,
} from './policy.js';
import {
  configGetArgs,
  configRegexpArgs,
  diffArgs,
  gitPathArgs,
  lsRemoteArgs,
  revListRootArgs,
  revParseArgs,
  showRefHashArgs,
  statusArgs,
  symbolicRefArgs,
  worktreeListArgs,
} from './git-commands.js';
import {
  parseConfigLines,
  parseLsRemote,
  parseRootCommits,
  parseStatusV2,
  parseWorktreeList,
} from './parsers.js';

async function runText(runGit, args, {
  cwd,
  signal,
  timeoutMs,
  maxOutputBytes,
  network = false,
  operation,
}) {
  const result = await runGit(args, {
    cwd,
    signal,
    timeoutMs,
    maxOutputBytes,
    network,
  });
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

async function runOptional(runGit, args, options) {
  return runGit(args, options);
}

function resolveGitPath(root, value) {
  const trimmed = value.trim();
  if (trimmed === '') fail('GIT_FAILED', 'Git returned an empty path');
  if (path.win32.isAbsolute(trimmed)) return path.win32.normalize(trimmed);
  return path.win32.resolve(root, trimmed);
}

async function readToplevel(runGit, context, options) {
  return (await runText(runGit, revParseArgs(context, '--show-toplevel'), {
    ...options,
    operation: 'repository root lookup',
  })).trim();
}

async function readCommonDir(runGit, context, options) {
  return (
    await runText(runGit, revParseArgs(context, '--git-common-dir'), {
      ...options,
      operation: 'common directory lookup',
    })
  ).trim();
}

async function readGitDir(runGit, context, options) {
  return (
    await runText(runGit, revParseArgs(context, '--git-dir'), {
      ...options,
      operation: 'git directory lookup',
    })
  ).trim();
}

async function readHead(runGit, context, options) {
  return (await runText(runGit, revParseArgs(context, 'HEAD'), {
    ...options,
    operation: 'HEAD lookup',
  })).trim();
}

async function readBranch(runGit, context, options) {
  const result = await runOptional(runGit, symbolicRefArgs(context), options);
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.exitCode === 1) return null;
  fail('GIT_FAILED', 'Git branch lookup failed', {
    exitCode: result.exitCode,
    stderr: result.stderr.slice(0, 500),
  });
}

async function readOriginValues(runGit, context, options) {
  const result = await runOptional(
    runGit,
    configGetArgs(context, 'remote.origin.url', { all: true }),
    options,
  );
  if (result.exitCode === 0) return parseConfigLines(result.stdout);
  if (result.exitCode === 1) return [];
  fail('GIT_FAILED', 'Git origin lookup failed', { exitCode: result.exitCode });
}

async function readRemoteWriteUrls(runGit, context, options) {
  const result = await runOptional(
    runGit,
    configGetArgs(context, 'remote.origin.pushurl', { all: true }),
    options,
  );
  if (result.exitCode === 0) return parseConfigLines(result.stdout);
  if (result.exitCode === 1) return [];
  fail('GIT_FAILED', 'Git remote write URL lookup failed', { exitCode: result.exitCode });
}

async function readEffectiveOrigin(runGit, context, options) {
  return (
    await runText(runGit, lsRemoteArgs(context, { getUrl: true }), {
      ...options,
      operation: 'origin URL lookup',
    })
  ).trim();
}

async function readRootCommits(runGit, context, options) {
  const stdout = await runText(runGit, revListRootArgs(context), {
    ...options,
    operation: 'root revision lookup',
  });
  return parseRootCommits(stdout);
}

async function readStatus(runGit, context, options) {
  const stdout = await runText(runGit, statusArgs(context), {
    ...options,
    operation: 'status',
  });
  return parseStatusV2(stdout);
}

async function readWorktrees(runGit, context, options) {
  const stdout = await runText(runGit, worktreeListArgs(context), {
    ...options,
    operation: 'worktree list',
  });
  return parseWorktreeList(stdout);
}

async function readLocalRef(runGit, context, branch, options) {
  if (!branch) return null;
  const result = await runOptional(
    runGit,
    showRefHashArgs(context, `refs/heads/${branch}`),
    options,
  );
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.exitCode === 1) return null;
  fail('GIT_FAILED', 'Git local ref lookup failed', { exitCode: result.exitCode });
}

async function readLocksAndState(runGit, context, root, options) {
  const names = [
    'index.lock',
    'HEAD.lock',
    'MERGE_HEAD',
    'rebase-merge',
    'rebase-apply',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_LOG',
  ];
  const locks = [];
  const inProgress = [];

  for (const name of names) {
    const stdout = await runText(runGit, gitPathArgs(context, name), {
      ...options,
      operation: 'state path lookup',
    });
    const target = resolveGitPath(root, stdout);
    if (!fs.existsSync(target)) continue;
    if (name.endsWith('.lock')) locks.push(name);
    else inProgress.push(name);
  }

  return { locks, inProgress };
}

async function collectConfigWarnings(runGit, context, options) {
  const warnings = [];
  const keys = [
    'core.hooksPath',
    'core.fsmonitor',
    'diff.external',
  ];

  for (const key of keys) {
    const result = await runOptional(runGit, configGetArgs(context, key), options);
    if (result.exitCode === 0 && result.stdout.trim() !== '') {
      warnings.push({ key, set: true });
    } else if (result.exitCode !== 0 && result.exitCode !== 1) {
      fail('GIT_FAILED', 'Git config lookup failed', { exitCode: result.exitCode });
    }
  }

  const patterns = ['^filter\\.', '^url\\..*\\.(insteadof|pushinsteadof)$'];
  for (const pattern of patterns) {
    const result = await runOptional(runGit, configRegexpArgs(context, pattern), options);
    if (result.exitCode === 0) {
      const lines = parseConfigLines(result.stdout);
      if (lines.length > 0) warnings.push({ key: pattern, count: lines.length });
    } else if (result.exitCode !== 1) {
      fail('GIT_FAILED', 'Git config pattern lookup failed', { exitCode: result.exitCode });
    }
  }

  return warnings;
}

export async function assertRepositoryIdentity(project, workspace, {
  runGit,
  emptyHooksPath,
  timeoutMs,
  maxOutputBytes,
  signal,
}) {
  assertWorkspaceRoot(workspace);
  const context = { root: workspace.root, emptyHooksPath, network: false };
  const options = { cwd: workspace.root, signal, timeoutMs, maxOutputBytes };

  const toplevel = await readToplevel(runGit, context, options);
  const expectedRoot = canonicalExistingPath(workspace.root);
  if (!samePath(toplevel, expectedRoot)) {
    fail('REPO_ROOT_MISMATCH', 'Git worktree root does not match the registered root');
  }

  const commonRaw = await readCommonDir(runGit, context, options);
  const commonDir = resolveGitPath(workspace.root, commonRaw);
  const expectedCommon = path.win32.join(project.commonRoot, '.git');
  if (!samePath(commonDir, expectedCommon)) {
    fail('REPO_COMMON_DIR_MISMATCH', 'Git common directory does not match the repository group');
  }

  const gitDirRaw = await readGitDir(runGit, context, options);
  const gitDir = resolveGitPath(workspace.root, gitDirRaw);
  assertPathInside(project.commonRoot, gitDir, 'GIT_DIR_OUTSIDE_COMMON_ROOT');

  const inside = (await runText(runGit, revParseArgs(context, '--is-inside-work-tree'), {
    ...options,
    operation: 'worktree check',
  })).trim();
  if (inside !== 'true') fail('REPO_NOT_WORKTREE', 'registered root is not a Git worktree');

  const bare = (await runText(runGit, revParseArgs(context, '--is-bare-repository'), {
    ...options,
    operation: 'bare repository check',
  })).trim();
  if (bare !== 'false') fail('REPO_IS_BARE', 'registered root is a bare repository');

  const originValues = await readOriginValues(runGit, context, options);
  if (originValues.length !== 1) {
    fail('ORIGIN_MISMATCH', 'origin must have exactly one URL');
  }
  const originRaw = originValues[0];
  if (canonicalOrigin(originRaw) !== canonicalOrigin(project.origin)) {
    fail('ORIGIN_MISMATCH', 'origin URL does not match the registered repository');
  }

  const remoteWriteUrls = await readRemoteWriteUrls(runGit, context, options);
  if (remoteWriteUrls.length !== 0) {
    fail('REMOTE_WRITE_URL_PRESENT', 'origin push URL must not be configured');
  }

  const effectiveOrigin = await readEffectiveOrigin(runGit, context, options);
  if (canonicalOrigin(effectiveOrigin) !== canonicalOrigin(project.origin)) {
    fail('ORIGIN_REWRITE_DETECTED', 'effective origin URL does not match the registered repository');
  }

  const roots = await readRootCommits(runGit, context, options);
  if (roots.length !== 1 || roots[0] !== project.anchorCommit) {
    fail('ANCHOR_MISMATCH', 'repository root revision does not match the registered anchor');
  }

  const head = await readHead(runGit, context, options);
  if (!/^[0-9a-f]{40,64}$/i.test(head)) {
    fail('INVALID_HEAD', 'Git returned an invalid HEAD object id');
  }

  const branch = await readBranch(runGit, context, options);

  return {
    toplevel: canonicalExistingPath(workspace.root),
    commonDir,
    gitDir,
    head: head.toLowerCase(),
    branch,
    originRaw,
    originEffective: effectiveOrigin,
    anchorCommit: project.anchorCommit,
    checks: {
      root: true,
      commonDir: true,
      gitDirInsideGroup: true,
      worktree: true,
      origin: true,
      writeUrlAbsent: true,
      originNotRewritten: true,
      anchor: true,
    },
  };
}

export function createRepositoryService({ runGit, emptyHooksPath, config }) {
  const baseOptions = (workspace, signal) => ({
    runGit,
    emptyHooksPath,
    timeoutMs: config.timeoutMs,
    maxOutputBytes: config.maxOutputBytes,
    signal,
    root: workspace.root,
  });

  async function inspect(project, workspace, { signal } = {}) {
    const opts = baseOptions(workspace, signal);
    const identity = await assertRepositoryIdentity(project, workspace, opts);
    const context = { root: workspace.root, emptyHooksPath, network: false };
    const callOptions = {
      cwd: workspace.root,
      signal,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
    };

    const worktrees = await readWorktrees(runGit, context, callOptions);
    const state = await readLocksAndState(runGit, context, workspace.root, callOptions);
    const configWarnings = await collectConfigWarnings(runGit, context, callOptions);
    const branchMatches = identity.branch === workspace.branch;
    const worktreeMatches = worktrees.some((item) => samePath(item.path, workspace.root));
    const detached = identity.branch === null;

    return {
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: identity.toplevel,
      commonDir: identity.commonDir,
      gitDir: identity.gitDir,
      head: identity.head,
      branch: identity.branch,
      boundBranch: workspace.branch,
      branchMatches,
      detached,
      protectedBranch: isProtectedBranch(workspace.branch),
      origin: identity.originEffective,
      expectedOrigin: project.origin,
      anchorCommit: identity.anchorCommit,
      worktrees,
      worktreeMatches,
      locks: state.locks,
      inProgress: state.inProgress,
      configWarnings,
      checks: {
        ...identity.checks,
        worktreeRegistered: worktreeMatches,
        branchBound: branchMatches,
        noLocks: state.locks.length === 0,
        noInProgress: state.inProgress.length === 0,
      },
      ok: branchMatches && worktreeMatches && state.locks.length === 0 && state.inProgress.length === 0,
      writePolicy: 'none',
      freeze: project.freeze,
      readOnly: true,
    };
  }

  async function status(project, workspace, { signal } = {}) {
    const opts = baseOptions(workspace, signal);
    const identity = await assertRepositoryIdentity(project, workspace, opts);
    const context = { root: workspace.root, emptyHooksPath, network: false };
    const parsed = await readStatus(runGit, context, {
      cwd: workspace.root,
      signal,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
    });
    const branchMatches = identity.branch === workspace.branch;

    return {
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: identity.toplevel,
      head: identity.head,
      branch: identity.branch,
      boundBranch: workspace.branch,
      branchMatches,
      detached: identity.branch === null,
      protectedBranch: isProtectedBranch(workspace.branch),
      branchInfo: parsed.branch,
      entries: parsed.entries,
      entriesTruncated: parsed.entriesTruncated,
      counts: parsed.counts,
      dirty: parsed.dirty,
      ok: branchMatches,
      writePolicy: 'none',
      readOnly: true,
    };
  }

  async function branchVerify(project, workspace, { signal } = {}) {
    const opts = baseOptions(workspace, signal);
    const identity = await assertRepositoryIdentity(project, workspace, opts);
    const context = { root: workspace.root, emptyHooksPath, network: false };
    const callOptions = {
      cwd: workspace.root,
      signal,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
    };
    const parsed = await readStatus(runGit, context, callOptions);
    const localRef = await readLocalRef(runGit, context, workspace.branch, callOptions);
    const branchMatches = identity.branch === workspace.branch;
    const detached = identity.branch === null;

    return {
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: identity.toplevel,
      head: identity.head,
      branch: identity.branch,
      boundBranch: workspace.branch,
      branchMatches,
      detached,
      protectedBranch: isProtectedBranch(workspace.branch),
      localRef,
      upstream: parsed.branch.upstream,
      ahead: parsed.branch.ahead,
      behind: parsed.branch.behind,
      ok: branchMatches && !detached,
      writePolicy: 'none',
      readOnly: true,
    };
  }

  async function remoteVerify(project, workspace, { signal } = {}) {
    const opts = baseOptions(workspace, signal);
    const identity = await assertRepositoryIdentity(project, workspace, opts);
    const context = { root: workspace.root, emptyHooksPath, network: false };
    const parsed = parseLsRemote(await runText(
      runGit,
      lsRemoteArgs(context),
      {
        cwd: workspace.root,
        signal,
        timeoutMs: config.remoteTimeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        network: true,
        operation: 'remote ref lookup',
      },
    ));

    const localRef = await readLocalRef(runGit, context, workspace.branch, {
      cwd: workspace.root,
      signal,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
    });
    const remoteSha = parsed.headMap[workspace.branch] ?? null;
    const inSync = Boolean(remoteSha && localRef && remoteSha === localRef);

    return {
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: identity.toplevel,
      origin: identity.originEffective,
      expectedOrigin: project.origin,
      head: identity.head,
      branch: identity.branch,
      boundBranch: workspace.branch,
      protectedBranch: isProtectedBranch(workspace.branch),
      localRef,
      remoteSha,
      branchExists: remoteSha !== null,
      inSync,
      remoteHeads: parsed.heads.slice(0, 100),
      remoteTags: parsed.tags.slice(0, 100),
      remoteTagCount: parsed.tags.filter((tag) => !tag.name.endsWith('^{}')).length,
      ok: true,
      writePolicy: 'none',
      readOnly: true,
    };
  }

  async function diff(project, workspace, {
    mode = 'unstaged',
    from,
    to,
    paths = [],
    maxBytes,
    signal,
  } = {}) {
    const opts = baseOptions(workspace, signal);
    const identity = await assertRepositoryIdentity(project, workspace, opts);
    if (identity.branch !== workspace.branch) {
      fail('BRANCH_MISMATCH', 'current branch does not match the registered branch');
    }

    const normalized = normalizeDiffInput({ mode, from, to, paths, maxBytes });
    const safePaths = normalized.paths;
    const limit = Math.min(
      Math.max(Number.isInteger(normalized.maxBytes) ? normalized.maxBytes : config.maxDiffBytes, 1024),
      config.maxDiffBytes,
    );
    const context = { root: workspace.root, emptyHooksPath, network: false };
    const args = diffArgs(context, {
      mode: normalized.mode,
      from: normalized.from,
      to: normalized.to,
      paths: safePaths,
    });
    const result = await runGit(args, {
      cwd: workspace.root,
      signal,
      timeoutMs: config.timeoutMs,
      maxOutputBytes: config.maxOutputBytes,
      network: false,
    });
    if (result.aborted) fail('ABORTED', 'Git diff was aborted');
    if (result.timedOut) fail('GIT_TIMEOUT', 'Git diff timed out');
    if (result.exitCode !== 0) {
      fail('GIT_FAILED', 'Git diff failed', {
        exitCode: result.exitCode,
        stderr: result.stderr.slice(0, 1000),
      });
    }

    const buffer = Buffer.from(result.stdout, 'utf8');
    const bytes = buffer.length;
    const truncated = bytes > limit;
    const text = truncated ? buffer.subarray(0, limit).toString('utf8') : result.stdout;

    return {
      projectId: project.id,
      workspaceId: workspace.id,
      repositoryGroup: project.repositoryGroup,
      root: identity.toplevel,
      branch: identity.branch,
      boundBranch: workspace.branch,
      head: identity.head,
      mode: normalized.mode,
      from: normalized.from ?? null,
      to: normalized.to ?? null,
      paths: safePaths,
      diff: text,
      truncated,
      bytes,
      ok: true,
      writePolicy: 'none',
      readOnly: true,
    };
  }

  return { inspect, status, branchVerify, remoteVerify, diff };
}

export function normalizeDiffInput({ mode, from, to, paths, maxBytes }) {
  if (!['unstaged', 'staged', 'range'].includes(mode)) {
    fail('INVALID_ARGUMENT', 'mode must be unstaged, staged, or range');
  }
  if (mode === 'range') {
    if (from === undefined || to === undefined) {
      fail('INVALID_ARGUMENT', 'from and to are required for range mode');
    }
    validateRevision(from);
    validateRevision(to);
  } else if (from !== undefined || to !== undefined) {
    fail('INVALID_ARGUMENT', 'from and to are only accepted in range mode');
  }
  const safePaths = paths === undefined ? [] : paths;
  if (!Array.isArray(safePaths) || safePaths.length > 100) {
    fail('INVALID_ARGUMENT', 'paths must be an array of at most 100 items');
  }
  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 1024)) {
    fail('INVALID_ARGUMENT', 'maxBytes must be an integer of at least 1024');
  }
  return {
    mode,
    from,
    to,
    paths: safePaths.map(validateRelativeRepoPath),
    maxBytes,
  };
}
