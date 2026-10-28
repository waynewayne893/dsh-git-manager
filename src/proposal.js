import crypto from 'node:crypto';
import fs from 'node:fs';
import { fail } from './errors.js';
import { isProtectedBranch, resolveRepoRelativePath, validateRelativeRepoPath } from './policy.js';
import { stableStringify } from './audit.js';

const SCHEMA_VERSION = 1;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 200;
const MAX_UNTRACKED_FILES = 50;
const MAX_UNTRACKED_SIZE_MARK = 1024 * 1024;

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const SENSITIVE_PREFIXES = [
  '.env.',
  '.env-',
  'credentials',
  'credential',
  'secrets',
  'secret.',
];

const SENSITIVE_SUFFIXES = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.p8',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
];

const SENSITIVE_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.docker',
  'secrets',
  'credentials',
]);

const SENSITIVE_NAME_RE = /(^|[._-])(secret|token|password|passwd|private[_-]?key|api[_-]?key|access[_-]?key)([._-]|$)/i;

const POLICIES = Object.freeze({
  'example-site': Object.freeze({
    mode: 'update',
    target: 'current',
    freeze: true,
    pushPolicy: 'manual',
  }),
  'example-app': Object.freeze({
    mode: 'update',
    targetPrefix: 'feat/example-app-update-',
    protectedBranches: ['main'],
    freeze: false,
    pushPolicy: 'approval_required',
  }),
  'example-model': Object.freeze({
    mode: 'update',
    targetPrefix: 'feat/example-model-update-',
    protectedBranches: ['main'],
    freeze: false,
    pushPolicy: 'approval_required',
  }),
  'example-paper': Object.freeze({
    mode: 'status_only',
    target: null,
    freeze: false,
    pushPolicy: 'deny',
  }),
});

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeRelativePath(relativePath) {
  return String(relativePath).replaceAll('\\', '/').replace(/^\.\/+/, '').toLowerCase();
}

export function isSensitivePath(relativePath) {
  const normalized = normalizeRelativePath(relativePath);
  const segments = normalized.split('/').filter(Boolean);
  const base = segments.at(-1) ?? '';
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (base.startsWith('id_')) return true;
  if (SENSITIVE_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;
  if (base.includes('.secrets.')) return true;
  if (segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))) return true;
  if (SENSITIVE_NAME_RE.test(base)) return true;
  return false;
}

export function sensitivePathId(relativePath) {
  return sha256(`path:${normalizeRelativePath(relativePath)}`).slice(0, 16);
}

export function normalizeStatusEntryPath(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') {
    fail('INVALID_PATH', 'status path must be a string');
  }
  const raw = entry.path;
  let candidate = raw;

  // Git emits a directory marker as exactly one trailing slash for an
  // untracked directory. Normalize only that explicit, untracked shape.
  // Repeated or mixed trailing separators are rejected rather than guessed.
  if (entry.kind === 'untracked') {
    const trailing = raw.match(/[\\/]+$/)?.[0] ?? '';
    if (trailing.length > 1) {
      fail('INVALID_PATH', 'repeated trailing separators are not accepted');
    }
    if (trailing.length === 1) candidate = raw.slice(0, -1);
  }

  // Normalize Windows separators before the existing path validator so a
  // mixed-separator directory cannot bypass absolute, traversal or .git checks.
  candidate = candidate.replaceAll('\\', '/');
  if (candidate.length === 0) {
    fail('INVALID_PATH', 'empty path is not accepted');
  }
  return validateRelativeRepoPath(candidate);
}

export function redactStatusEntry(entry) {
  const normalizedPath = normalizeStatusEntryPath(entry);
  if (!isSensitivePath(normalizedPath)) {
    return { ...entry, path: normalizedPath };
  }
  return {
    path: '[SENSITIVE_PATH]',
    sensitive: true,
    sensitiveId: sensitivePathId(normalizedPath),
    kind: entry.kind,
    xy: entry.xy,
  };
}

function policyFor(project) {
  const policy = POLICIES[project.id];
  if (!policy) fail('UNKNOWN_PROJECT', 'proposal policy is not configured for this project');
  return policy;
}

function dateStamp(now) {
  return now.toISOString().slice(0, 10).replaceAll('-', '');
}

function classifyPrefix(paths) {
  const lower = paths.map((item) => item.toLowerCase());
  if (lower.length > 0 && lower.every((item) => item.startsWith('docs/') || item.endsWith('.md'))) {
    return 'docs';
  }
  if (lower.length > 0 && lower.every((item) => item.startsWith('tests/') || item.startsWith('test/'))) {
    return 'test';
  }
  return 'chore';
}

function suggestedCommitMessage(project, workspace, status, policy) {
  if (policy.mode === 'status_only' || status.dirty !== true) return null;
  const paths = status.entries.map((entry) => entry.path);
  const count = status.entries.length;
  return `${classifyPrefix(paths)}: update ${count} file(s) in ${workspace.id}`;
}

function suggestedTarget(workspace, policy, now) {
  if (policy.mode === 'status_only') {
    return { targetBranch: null, requiresBranchCreation: false };
  }
  if (policy.target === 'current') {
    return { targetBranch: workspace.branch, requiresBranchCreation: false };
  }
  if (isProtectedBranch(workspace.branch)) {
    return {
      targetBranch: `${policy.targetPrefix}${dateStamp(now)}`,
      requiresBranchCreation: true,
    };
  }
  return { targetBranch: workspace.branch, requiresBranchCreation: false };
}

function classifyRemote(status, remote) {
  if (!remote.verified) return 'unverified';
  if (!remote.branchExists) return 'missing';
  const ahead = status.branchInfo?.ahead ?? 0;
  const behind = status.branchInfo?.behind ?? 0;
  if (ahead > 0 && behind > 0) return 'diverged';
  if (ahead > 0) return 'ahead';
  if (behind > 0) return 'behind';
  return 'in_sync';
}

function computeRisk(project, workspace, status, remote, diff, policy, sensitiveCount = 0) {
  const notes = [];
  let level = 0;
  const add = (nextLevel, note) => {
    if (!notes.includes(note)) notes.push(note);
    level = Math.max(level, nextLevel);
  };

  if (policy.mode === 'status_only') add(2, 'READ_ONLY_PROJECT');
  if (policy.freeze) add(2, 'FREEZE_ACTIVE');
  if (isProtectedBranch(workspace.branch)) add(2, 'PROTECTED_BRANCH');
  if (status.counts?.conflicted > 0) add(2, 'CONFLICTED_WORKTREE');

  const ahead = status.branchInfo?.ahead ?? 0;
  const behind = status.branchInfo?.behind ?? 0;
  if (ahead > 0 && behind > 0) add(2, 'DIVERGED');
  else if (ahead > 0) add(1, 'LOCAL_AHEAD');
  else if (behind > 0) add(1, 'LOCAL_BEHIND');

  if (!remote.verified) add(1, 'REMOTE_UNVERIFIED');
  else if (remote.state === 'missing') add(2, 'REMOTE_BRANCH_MISSING');

  if (diff.truncated) add(2, 'DIFF_TRUNCATED');
  if (diff.untracked?.some((file) => file.type === 'directory' || file.large === true || file.truncated === true)) {
    add(1, 'UNTRACKED_CONTENT_PARTIAL');
  }
  if (diff.untrackedTruncated === true) add(1, 'UNTRACKED_CONTENT_PARTIAL');
  if (sensitiveCount > 0) add(2, 'SENSITIVE_PATH_DETECTED');
  if (status.counts?.untracked > 0) add(1, 'CONTENT_NOT_VERIFIED');
  if (status.entriesTruncated) add(1, 'ENTRIES_TRUNCATED');
  if (status.counts?.staged > 0) add(1, 'STAGED_CHANGES_PRESENT');
  if (status.counts?.untracked > 0) add(1, 'UNTRACKED_FILES');
  if (status.dirty !== true) add(0, 'NO_CHANGES');

  return {
    level: ['low', 'medium', 'high'][level],
    notes,
  };
}

function sensitiveUntrackedMetadata(normalizedPath) {
  return {
    path: '[SENSITIVE_PATH]',
    sensitive: true,
    sensitiveId: sensitivePathId(normalizedPath),
    type: 'redacted',
    size: null,
    mtimeMs: null,
    metadataOnly: true,
    truncated: false,
    large: false,
  };
}

function sanitizeUntrackedFile(file) {
  const normalizedPath = normalizeStatusEntryPath({ path: file.path, kind: 'untracked' });
  if (file.sensitive === true || isSensitivePath(normalizedPath)) {
    return {
      path: '[SENSITIVE_PATH]',
      sensitive: true,
      sensitiveId: file.sensitiveId ?? sensitivePathId(normalizedPath),
      type: 'redacted',
      size: null,
      mtimeMs: null,
      metadataOnly: true,
      truncated: false,
      large: false,
    };
  }
  return {
    path: normalizedPath,
    sensitive: false,
    type: file.type,
    size: file.size ?? null,
    mtimeMs: file.mtimeMs ?? null,
    metadataOnly: true,
    truncated: file.truncated === true,
    large: file.large === true,
  };
}

export async function collectUntrackedMetadata(root, entries, { signal } = {}) {
  const files = [];
  let sensitiveCount = 0;
  for (const entry of entries.slice(0, MAX_UNTRACKED_FILES)) {
    if (signal?.aborted) fail('ABORTED', 'proposal preparation was aborted');

    const normalizedPath = normalizeStatusEntryPath(entry);

    // Classify before any filesystem access, so sensitive paths are never opened
    // or stat-ed and no content-bearing API is invoked for them.
    if (isSensitivePath(normalizedPath)) {
      sensitiveCount += 1;
      files.push(sensitiveUntrackedMetadata(normalizedPath));
      continue;
    }

    const { absolute } = resolveRepoRelativePath(root, normalizedPath);
    let stat;
    try {
      // lstat only: do not follow symlinks, junctions or other reparse points,
      // and do not open/read file content.
      stat = await fs.promises.lstat(absolute);
    } catch {
      files.push({
        path: normalizedPath,
        sensitive: false,
        type: 'missing',
        size: null,
        mtimeMs: null,
        metadataOnly: true,
        truncated: false,
        large: false,
      });
      continue;
    }

    let type = 'other';
    if (stat.isSymbolicLink()) type = 'symlink';
    else if (stat.isDirectory()) type = 'directory';
    else if (stat.isFile()) type = 'file';

    files.push({
      path: normalizedPath,
      sensitive: false,
      type,
      size: stat.size ?? null,
      mtimeMs: stat.mtimeMs ?? null,
      metadataOnly: true,
      truncated: false,
      large: type === 'file' && stat.size > MAX_UNTRACKED_SIZE_MARK,
    });
  }

  return {
    files,
    truncated: entries.length > MAX_UNTRACKED_FILES,
    sensitiveCount,
  };
}

async function readRemote(repository, project, workspace, signal) {
  try {
    const remote = await repository.remoteVerify(project, workspace, { signal });
    return {
      sha: typeof remote.remoteSha === 'string' ? remote.remoteSha : null,
      verified: true,
      verification: 'live_ls_remote',
      branchExists: remote.branchExists === true,
    };
  } catch (error) {
    const code = error?.code;
    if (code === 'GIT_FAILED' || code === 'GIT_TIMEOUT' || code === 'ABORTED') {
      return {
        sha: null,
        verified: false,
        verification: 'unverified',
        branchExists: null,
      };
    }
    throw error;
  }
}

async function readDiff(repository, project, workspace, mode, config, signal) {
  const result = await repository.diff(project, workspace, {
    mode,
    maxBytes: config.maxDiffBytes,
    signal,
  });
  return {
    digest: sha256(result.diff ?? ''),
    bytes: result.bytes ?? 0,
    truncated: result.truncated === true,
  };
}

export function computeProposalDigest(semantic) {
  return sha256(stableStringify(semantic));
}

export function createProposalService({
  repository,
  config,
  now = () => new Date(),
  idFactory = () => crypto.randomUUID(),
  untrackedMetadata = collectUntrackedMetadata,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  if (!repository) fail('INVALID_ARGUMENT', 'proposal service requires a repository service');
  if (!config) fail('INVALID_ARGUMENT', 'proposal service requires config');

  const store = new Map();

  async function prepare(project, workspace, { signal, persist = true } = {}) {
    const policy = policyFor(project);
    const inspected = await repository.inspect(project, workspace, { signal });
    if (inspected.branchMatches !== true || inspected.detached === true) {
      fail('BRANCH_MISMATCH', 'current branch does not match the registered branch');
    }
    if (inspected.ok !== true) {
      fail('REPOSITORY_NOT_READY', 'repository identity checks are not all satisfied');
    }

    const status = await repository.status(project, workspace, { signal });
    if (status.ok !== true || status.branchMatches !== true) {
      fail('BRANCH_MISMATCH', 'current branch does not match the registered branch');
    }
    if (status.head !== inspected.head || status.branch !== inspected.branch) {
      fail('STATE_CHANGED', 'repository state changed while preparing the proposal');
    }

    const remote = await readRemote(repository, project, workspace, signal);
    const remoteState = classifyRemote(status, remote);
    remote.state = remoteState;

    let staged;
    let unstaged;
    try {
      staged = await readDiff(repository, project, workspace, 'staged', config, signal);
      unstaged = await readDiff(repository, project, workspace, 'unstaged', config, signal);
    } catch (error) {
      fail('DIFF_UNAVAILABLE', 'could not compute a stable diff digest');
    }

    const untrackedEntries = status.entries.filter((entry) => entry.kind === 'untracked');
    let untracked;
    try {
      untracked = await untrackedMetadata(workspace.root, untrackedEntries, { signal });
    } catch (error) {
      fail('UNTRACKED_METADATA_FAILED', 'could not collect untracked metadata');
    }
    if (!untracked || !Array.isArray(untracked.files)) {
      fail('UNTRACKED_METADATA_FAILED', 'untracked metadata collector returned an invalid result');
    }

    const safeEntries = status.entries.map(redactStatusEntry);
    const untrackedFiles = untracked.files.map(sanitizeUntrackedFile);
    const sensitiveCount = safeEntries.filter((entry) => entry.sensitive === true).length;

    const diffDigest = sha256(stableStringify({
      status: safeEntries,
      entriesTruncated: status.entriesTruncated === true,
      staged,
      unstaged,
      untracked: untrackedFiles,
      untrackedTruncated: untracked.truncated === true,
    }));

    const nowDate = now();
    const target = status.dirty === true
      ? suggestedTarget(workspace, policy, nowDate)
      : { targetBranch: null, requiresBranchCreation: false };
    const message = suggestedCommitMessage(project, workspace, status, policy);
    const operation = policy.mode === 'status_only'
      ? 'status_only'
      : status.dirty !== true
        ? 'none'
        : policy.freeze
          ? 'review_only'
          : target.requiresBranchCreation
            ? 'create_branch_then_commit'
            : 'commit';
    const risk = computeRisk(project, workspace, status, remote, {
      truncated: staged.truncated || unstaged.truncated,
      untracked: untrackedFiles,
      untrackedTruncated: untracked.truncated === true,
    }, policy, sensitiveCount);

    const semantic = {
      schemaVersion: SCHEMA_VERSION,
      projectId: project.id,
      repositoryGroup: project.repositoryGroup,
      workspaceId: workspace.id,
      currentBranch: status.branch,
      boundBranch: workspace.branch,
      branchMatches: status.branchMatches,
      head: status.head,
      remote: {
        sha: remote.sha,
        verified: remote.verified,
        verification: remote.verification,
        state: remote.state,
        branchExists: remote.branchExists,
      },
      local: {
        ahead: status.branchInfo?.ahead ?? null,
        behind: status.branchInfo?.behind ?? null,
      },
      changes: {
        counts: status.counts,
        entries: safeEntries.slice(0, MAX_ENTRIES),
        entriesTruncated: status.entriesTruncated === true,
        dirty: status.dirty === true,
        sensitivePathCount: sensitiveCount,
        contentVerified: false,
      },
      diff: {
        digest: diffDigest,
        digestScope: 'metadata_only',
        contentVerified: false,
        untrackedContentVerified: false,
        stagedBytes: staged.bytes,
        unstagedBytes: unstaged.bytes,
        truncated: staged.truncated || unstaged.truncated,
        untracked: untrackedFiles,
        untrackedTruncated: untracked.truncated === true,
        sensitivePathCount: sensitiveCount,
      },
      contentVerification: 'metadata_only',
      untrackedContentVerified: false,
      digestLimitations: [
        'untracked file content is not opened, read or hashed',
        'untracked content-only changes can leave this digest unchanged',
        'metadata-only digest is not a content-integrity proof',
      ],
      suggested: {
        operation,
        commitMessage: message,
        targetBranch: target.targetBranch,
        requiresBranchCreation: target.requiresBranchCreation,
        pushRecommended: false,
        pushPolicy: policy.pushPolicy,
      },
      risk,
      kind: policy.mode === 'status_only'
        ? 'status_only'
        : status.dirty === true
          ? 'update_proposal'
          : 'no_changes',
      approvalStatus: 'NOT_AUTHORIZED',
      executable: false,
      requiresSeparateAuthorization: true,
      invalidWhen: [
        'HEAD changes',
        'current or bound branch changes',
        'file status, metadata or tracked diff digest changes',
        'remote SHA or remote verification state changes',
        'repository identity, origin or anchor changes',
        'proposal expires',
        'untracked content changes without metadata changes are not detected',
      ],
    };

    const digest = computeProposalDigest(semantic);
    const createdAt = nowDate.toISOString();
    const proposal = {
      proposalId: `gitprop-${idFactory()}`,
      createdAt,
      expiresAt: new Date(nowDate.getTime() + ttlMs).toISOString(),
      ...semantic,
      digest,
    };

    if (persist) {
      store.set(proposal.proposalId, { proposal, project, workspace });
      if (store.size > 100) {
        const oldest = store.keys().next().value;
        store.delete(oldest);
      }
    }
    return proposal;
  }

  async function inspect(proposalId, { signal } = {}) {
    const entry = store.get(proposalId);
    if (!entry) fail('PROPOSAL_NOT_FOUND', 'proposal is not available in this process');

    const expired = now().getTime() > Date.parse(entry.proposal.expiresAt);
    let current = null;
    let currentError = null;
    try {
      current = await prepare(entry.project, entry.workspace, { signal, persist: false });
    } catch (error) {
      currentError = {
        code: error?.code ?? 'INTERNAL_ERROR',
        message: error?.message ?? 'current state could not be verified',
      };
    }

    const reasons = [];
    if (expired) reasons.push('PROPOSAL_EXPIRED');
    if (currentError) reasons.push('CURRENT_STATE_UNVERIFIABLE');
    else if (current.digest !== entry.proposal.digest) reasons.push('STATE_OR_DIFF_CHANGED');

    const valid = reasons.length === 0;
    return {
      proposal: entry.proposal,
      currentDigest: current?.digest ?? null,
      expectedDigest: entry.proposal.digest,
      valid,
      stale: !valid,
      expired,
      reasons,
      currentError,
      approvalStatus: 'NOT_AUTHORIZED',
      executable: false,
      requiresSeparateAuthorization: true,
      readOnly: true,
      writePolicy: 'none',
    };
  }

  return { prepare, inspect };
}
