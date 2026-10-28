import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { getProject } from '../src/project-registry.js';
import { createProposalService, collectUntrackedMetadata, normalizeStatusEntryPath } from '../src/proposal.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const config = { maxDiffBytes: 262144 };

function zeroCounts(overrides = {}) {
  return {
    modified: 0,
    added: 0,
    deleted: 0,
    renamed: 0,
    copied: 0,
    typeChanged: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ...overrides,
  };
}

function makeSnapshot(overrides = {}) {
  return {
    head: 'a'.repeat(40),
    branchMatches: true,
    dirty: false,
    counts: zeroCounts(),
    entries: [],
    entriesTruncated: false,
    ahead: 0,
    behind: 0,
    stagedDiff: '',
    unstagedDiff: '',
    diffTruncated: false,
    remoteSha: 'a'.repeat(40),
    remoteMissing: false,
    remoteError: null,
    inspectError: null,
    statusError: null,
    diffError: null,
    untrackedMetadataError: null,
    untrackedTruncated: false,
    untrackedTypes: {},
    ...overrides,
  };
}

function makeFixture(project, workspace, overrides = {}) {
  const state = { snapshot: makeSnapshot(overrides) };
  const repository = {
    async inspect() {
      if (state.snapshot.inspectError) throw state.snapshot.inspectError;
      return {
        ok: true,
        branchMatches: state.snapshot.branchMatches,
        detached: false,
        head: state.snapshot.head,
        branch: workspace.branch,
      };
    },
    async status() {
      if (state.snapshot.statusError) throw state.snapshot.statusError;
      return {
        ok: state.snapshot.branchMatches,
        branchMatches: state.snapshot.branchMatches,
        head: state.snapshot.head,
        branch: workspace.branch,
        dirty: state.snapshot.dirty,
        counts: state.snapshot.counts,
        entries: state.snapshot.entries,
        entriesTruncated: state.snapshot.entriesTruncated,
        branchInfo: { ahead: state.snapshot.ahead, behind: state.snapshot.behind },
      };
    },
    async remoteVerify() {
      if (state.snapshot.remoteError) throw state.snapshot.remoteError;
      return {
        ok: true,
        branchExists: !state.snapshot.remoteMissing,
        remoteSha: state.snapshot.remoteSha,
        inSync: state.snapshot.ahead === 0 && state.snapshot.behind === 0,
      };
    },
    async diff(_project, _workspace, options) {
      if (state.snapshot.diffError) throw state.snapshot.diffError;
      const text = options.mode === 'staged' ? state.snapshot.stagedDiff : state.snapshot.unstagedDiff;
      return { diff: text, bytes: Buffer.byteLength(text), truncated: state.snapshot.diffTruncated };
    },
  };

  let clock = new Date('2026-10-27T03:00:00Z');
  let sequence = 0;
  const service = createProposalService({
    repository,
    config,
    now: () => new Date(clock),
    idFactory: () => `id-${++sequence}`,
    untrackedMetadata: async (_root, entries) => {
      if (state.snapshot.untrackedMetadataError) throw state.snapshot.untrackedMetadataError;
      return {
        files: entries.map((entry) => ({
          path: entry.path,
          sensitive: false,
          type: state.snapshot.untrackedTypes?.[entry.path] ?? 'file',
          size: 1,
          mtimeMs: 0,
          metadataOnly: true,
          truncated: false,
          large: false,
        })),
        truncated: state.snapshot.untrackedTruncated,
        sensitiveCount: 0,
      };
    },
  });

  return {
    state,
    service,
    advance(ms) {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

function site(workspaceId = 'main') {
  const project = getProject('example-site');
  return { project, workspace: project.workspaces.find((item) => item.id === workspaceId) };
}

test('clean state produces an advisory no-changes proposal', async () => {
  const { project, workspace } = site();
  const { service } = makeFixture(project, workspace);

  const proposal = await service.prepare(project, workspace);
  assert.equal(proposal.kind, 'no_changes');
  assert.equal(proposal.projectId, 'example-site');
  assert.equal(proposal.workspaceId, 'main');
  assert.equal(proposal.currentBranch, 'main');
  assert.equal(proposal.head, 'a'.repeat(40));
  assert.equal(proposal.remote.verified, true);
  assert.equal(proposal.remote.verification, 'live_ls_remote');
  assert.equal(proposal.suggested.operation, 'none');
  assert.equal(proposal.suggested.commitMessage, null);
  assert.equal(proposal.suggested.targetBranch, null);
  assert.equal(proposal.approvalStatus, 'NOT_AUTHORIZED');
  assert.equal(proposal.executable, false);
  assert.equal(proposal.requiresSeparateAuthorization, true);
  assert.equal(proposal.risk.notes.includes('NO_CHANGES'), true);
  assert.equal(proposal.digest.length, 64);
});

test('modified and untracked changes produce a bounded update proposal', async () => {
  const { project, workspace } = site();
  const { service } = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ modified: 1, untracked: 1, staged: 1, unstaged: 1 }),
    entries: [
      { path: 'src/a.ts', kind: 'modified', xy: '.M' },
      { path: 'docs/new.md', kind: 'untracked', xy: '??' },
    ],
    unstagedDiff: 'diff --git a/src/a.ts b/src/a.ts\n+hello\n',
  });

  const proposal = await service.prepare(project, workspace);
  assert.equal(proposal.kind, 'update_proposal');
  assert.equal(proposal.changes.counts.staged, 1);
  assert.equal(proposal.changes.counts.unstaged, 1);
  assert.equal(proposal.suggested.operation, 'review_only');
  assert.equal(proposal.suggested.commitMessage, 'chore: update 2 file(s) in main');
  assert.equal(proposal.suggested.targetBranch, 'main');
  assert.equal(proposal.suggested.pushRecommended, false);
  assert.equal(proposal.suggested.pushPolicy, 'manual');
  assert.equal(proposal.diff.digest.length, 64);
  assert.equal(proposal.diff.digestScope, 'metadata_only');
  assert.equal(proposal.diff.untrackedContentVerified, false);
  assert.equal(proposal.diff.untracked[0].path, 'docs/new.md');
  assert.equal(proposal.diff.untracked[0].metadataOnly, true);
  assert.equal(proposal.diff.untracked[0].sha256, undefined);
  assert.equal(proposal.contentVerification, 'metadata_only');
  assert.equal(proposal.untrackedContentVerified, false);
  assert.equal(proposal.risk.notes.includes('FREEZE_ACTIVE'), true);
  assert.equal(proposal.risk.notes.includes('STAGED_CHANGES_PRESENT'), true);
  assert.equal(proposal.risk.notes.includes('UNTRACKED_FILES'), true);
  assert.equal(proposal.risk.notes.includes('CONTENT_NOT_VERIFIED'), true);
  assert.ok(proposal.digestLimitations.some((line) => line.includes('content')));
  assert.equal(proposal.approvalStatus, 'NOT_AUTHORIZED');
});

test('proposal digest is stable for identical state and changes with content', async () => {
  const { project, workspace } = site();
  const { service, state } = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ modified: 1, unstaged: 1 }),
    entries: [{ path: 'src/a.ts', kind: 'modified', xy: '.M' }],
    unstagedDiff: 'diff --git a/src/a.ts b/src/a.ts\n+hello\n',
  });

  const first = await service.prepare(project, workspace);
  const second = await service.prepare(project, workspace);
  assert.notEqual(first.proposalId, second.proposalId);
  assert.equal(first.digest, second.digest);

  state.snapshot = {
    ...state.snapshot,
    dirty: true,
    entries: [{ path: 'src/a.ts', kind: 'modified', xy: '.MM' }],
    unstagedDiff: 'diff --git a/src/a.ts b/src/a.ts\n+changed\n',
  };
  const third = await service.prepare(project, workspace);
  assert.notEqual(third.digest, first.digest);
});

test('ahead, behind and diverged states are represented with explicit risks', async () => {
  const { project, workspace } = site();
  for (const [ahead, behind, expected] of [
    [1, 0, 'LOCAL_AHEAD'],
    [0, 2, 'LOCAL_BEHIND'],
    [1, 1, 'DIVERGED'],
  ]) {
    const { service } = makeFixture(project, workspace, { ahead, behind });
    const proposal = await service.prepare(project, workspace);
    assert.equal(proposal.local.ahead, ahead);
    assert.equal(proposal.local.behind, behind);
    assert.equal(proposal.remote.state, expected === 'DIVERGED' ? 'diverged' : expected === 'LOCAL_AHEAD' ? 'ahead' : 'behind');
    assert.equal(proposal.risk.notes.includes(expected), true);
  }
});

test('remote failure is marked REMOTE_UNVERIFIED without using a cached SHA', async () => {
  const { project, workspace } = site();
  const remoteError = Object.assign(new Error('network down'), { code: 'GIT_FAILED' });
  const { service } = makeFixture(project, workspace, { remoteError });

  const proposal = await service.prepare(project, workspace);
  assert.equal(proposal.remote.verified, false);
  assert.equal(proposal.remote.verification, 'unverified');
  assert.equal(proposal.remote.sha, null);
  assert.equal(proposal.remote.state, 'unverified');
  assert.equal(proposal.risk.notes.includes('REMOTE_UNVERIFIED'), true);
});

test('project policies bind example-site freeze, protected branches and status-only example-paper', async () => {
  const app = getProject('example-app');
  const appFixture = makeFixture(app, app.workspaces[0], {
    dirty: true,
    counts: zeroCounts({ modified: 1, unstaged: 1 }),
    entries: [{ path: 'src/app.ts', kind: 'modified', xy: '.M' }],
  });
  const appProposal = await appFixture.service.prepare(app, app.workspaces[0]);
  assert.equal(appProposal.suggested.operation, 'create_branch_then_commit');
  assert.equal(appProposal.suggested.targetBranch, 'feat/example-app-update-20261027');
  assert.equal(appProposal.suggested.requiresBranchCreation, true);
  assert.equal(appProposal.suggested.pushPolicy, 'approval_required');
  assert.equal(appProposal.risk.notes.includes('PROTECTED_BRANCH'), true);

  const model = getProject('example-model');
  const modelFixture = makeFixture(model, model.workspaces[0], {
    dirty: true,
    counts: zeroCounts({ modified: 1, unstaged: 1 }),
    entries: [{ path: 'src/model.py', kind: 'modified', xy: '.M' }],
  });
  const modelProposal = await modelFixture.service.prepare(model, model.workspaces[0]);
  assert.equal(modelProposal.suggested.targetBranch, 'feat/example-model-update-20261027');
  assert.equal(modelProposal.risk.notes.includes('PROTECTED_BRANCH'), true);

  const paper = getProject('example-paper');
  const paperFixture = makeFixture(paper, paper.workspaces[0], {
    dirty: true,
    counts: zeroCounts({ modified: 1, unstaged: 1 }),
    entries: [{ path: 'paper.tex', kind: 'modified', xy: '.M' }],
  });
  const paperProposal = await paperFixture.service.prepare(paper, paper.workspaces[0]);
  assert.equal(paperProposal.kind, 'status_only');
  assert.equal(paperProposal.suggested.operation, 'status_only');
  assert.equal(paperProposal.suggested.commitMessage, null);
  assert.equal(paperProposal.suggested.targetBranch, null);
  assert.equal(paperProposal.suggested.pushPolicy, 'deny');
  assert.equal(paperProposal.risk.notes.includes('READ_ONLY_PROJECT'), true);
  assert.equal(paperProposal.executable, false);
});

test('multi-worktree identity is preserved for example-site', async () => {
  const project = getProject('example-site');
  const main = project.workspaces.find((item) => item.id === 'main');
  const preview = project.workspaces.find((item) => item.id === 'preview');
  const mainProposal = await makeFixture(project, main).service.prepare(project, main);
  const previewProposal = await makeFixture(project, preview, { head: 'b'.repeat(40) }).service.prepare(project, preview);

  assert.equal(mainProposal.workspaceId, 'main');
  assert.equal(mainProposal.currentBranch, 'main');
  assert.equal(previewProposal.workspaceId, 'preview');
  assert.equal(previewProposal.currentBranch, 'feature/preview');
  assert.notEqual(mainProposal.head, previewProposal.head);
});

test('identity, branch and path failures reject proposal generation', async () => {
  const { project, workspace } = site();
  const branchMismatch = makeFixture(project, workspace, { branchMatches: false });
  await assert.rejects(
    () => branchMismatch.service.prepare(project, workspace),
    (error) => error.code === 'BRANCH_MISMATCH',
  );

  const originMismatchError = Object.assign(new Error('origin mismatch'), { code: 'ORIGIN_MISMATCH' });
  const originMismatch = makeFixture(project, workspace, { inspectError: originMismatchError });
  await assert.rejects(
    () => originMismatch.service.prepare(project, workspace),
    (error) => error.code === 'ORIGIN_MISMATCH',
  );

  const pathError = Object.assign(new Error('path traversal'), { code: 'INVALID_PATH' });
  const pathFailure = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ untracked: 1 }),
    entries: [{ path: '../outside', kind: 'untracked', xy: '??' }],
    untrackedMetadataError: pathError,
  });
  await assert.rejects(
    () => pathFailure.service.prepare(project, workspace),
    (error) => error.code === 'UNTRACKED_METADATA_FAILED',
  );

  await assert.rejects(
    () => branchMismatch.service.prepare({ id: 'not-registered', repositoryGroup: 'x' }, workspace),
    (error) => error.code === 'UNKNOWN_PROJECT',
  );
});

test('inspection detects stale state, expiry and unknown proposals', async () => {
  const { project, workspace } = site();
  const fixture = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ modified: 1, unstaged: 1 }),
    entries: [{ path: 'src/a.ts', kind: 'modified', xy: '.M' }],
  });
  const proposal = await fixture.service.prepare(project, workspace);
  const valid = await fixture.service.inspect(proposal.proposalId);
  assert.equal(valid.valid, true);
  assert.equal(valid.stale, false);
  assert.equal(valid.approvalStatus, 'NOT_AUTHORIZED');
  assert.equal(valid.executable, false);

  fixture.state.snapshot = { ...fixture.state.snapshot, head: 'c'.repeat(40) };
  const stale = await fixture.service.inspect(proposal.proposalId);
  assert.equal(stale.valid, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.reasons.includes('STATE_OR_DIFF_CHANGED'), true);
  assert.notEqual(stale.currentDigest, stale.expectedDigest);

  const expiryFixture = makeFixture(project, workspace);
  const expiring = await expiryFixture.service.prepare(project, workspace);
  expiryFixture.advance(31 * 60 * 1000);
  const expired = await expiryFixture.service.inspect(expiring.proposalId);
  assert.equal(expired.valid, false);
  assert.equal(expired.expired, true);
  assert.equal(expired.reasons.includes('PROPOSAL_EXPIRED'), true);

  await assert.rejects(
    () => fixture.service.inspect('missing-proposal'),
    (error) => error.code === 'PROPOSAL_NOT_FOUND',
  );
});

test('untracked directory trailing separators normalize within path policy', () => {
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: '_backup/' }), '_backup');
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: 'docs/reports/' }), 'docs/reports');
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: '中文 目录/' }), '中文 目录');
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: 'docs\\reports\\' }), 'docs/reports');
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: 'notes.txt' }), 'notes.txt');
  assert.equal(normalizeStatusEntryPath({ kind: 'untracked', path: '.env/' }), '.env');

  for (const path of [
    'folder//',
    'folder\\/',
    '../outside/',
    'C:\\Windows\\',
    '/etc/',
    '.git/',
    '',
    '/',
    'folder//sub/',
    'folder/./sub/',
    'folder/../',
    'folder/\u0001/',
  ]) {
    assert.throws(
      () => normalizeStatusEntryPath({ kind: 'untracked', path }),
      (error) => error.code === 'INVALID_PATH',
      path,
    );
  }
});

test('untracked directories are metadata-only and do not read content', async () => {
  const root = makeTempDir('dsh-git-manager-proposal-');
  fs.mkdirSync(path.join(root, '_backup'));
  fs.mkdirSync(path.join(root, 'docs', 'reports'), { recursive: true });
  fs.mkdirSync(path.join(root, '中文 目录'));
  fs.writeFileSync(path.join(root, 'notes.txt'), 'FAKE_SECRET_FOR_TEST');
  const original = { open: fs.promises.open, readFile: fs.promises.readFile, read: fs.promises.read };
  let contentReadCalls = 0;
  try {
    fs.promises.open = async () => { contentReadCalls += 1; throw new Error('content open'); };
    fs.promises.readFile = async () => { contentReadCalls += 1; throw new Error('content readFile'); };
    fs.promises.read = async () => { contentReadCalls += 1; throw new Error('content read'); };

    const result = await collectUntrackedMetadata(root, [
      { kind: 'untracked', path: '_backup/' },
      { kind: 'untracked', path: 'docs/reports/' },
      { kind: 'untracked', path: '中文 目录/' },
      { kind: 'untracked', path: 'docs\\reports\\' },
      { kind: 'untracked', path: 'notes.txt' },
      { kind: 'untracked', path: 'secrets/' },
      { kind: 'untracked', path: '.env/' },
    ]);

    assert.equal(contentReadCalls, 0);
    assert.equal(result.files.find((file) => file.path === '_backup').type, 'directory');
    assert.equal(result.files.find((file) => file.path === 'docs/reports').type, 'directory');
    assert.equal(result.files.find((file) => file.path === '中文 目录').type, 'directory');
    assert.equal(result.files.find((file) => file.path === 'notes.txt').type, 'file');
    assert.equal(result.files.filter((file) => file.path === '[SENSITIVE_PATH]').length, 2);
    assert.equal(result.sensitiveCount, 2);
    assert.equal(result.files.every((file) => file.metadataOnly === true), true);
    assert.equal(result.files.some((file) => file.sha256 !== undefined), false);

    await assert.rejects(
      () => collectUntrackedMetadata(root, [{ kind: 'untracked', path: 'folder//' }]),
      (error) => error.code === 'INVALID_PATH',
    );
    await assert.rejects(
      () => collectUntrackedMetadata(root, [{ kind: 'untracked', path: '../outside/' }]),
      (error) => error.code === 'INVALID_PATH',
    );
    await assert.rejects(
      () => collectUntrackedMetadata(root, [{ kind: 'untracked', path: '.git/' }]),
      (error) => error.code === 'INVALID_PATH',
    );
  } finally {
    fs.promises.open = original.open;
    fs.promises.readFile = original.readFile;
    fs.promises.read = original.read;
    removeTempDir(root);
  }
});

test('proposal succeeds for a legal untracked directory', async () => {
  const { project, workspace } = site();
  const fixture = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ untracked: 1 }),
    entries: [{ path: '_backup/', kind: 'untracked', xy: '??' }],
    untrackedTypes: { '_backup/': 'directory' },
  });
  const proposal = await fixture.service.prepare(project, workspace);
  assert.equal(proposal.kind, 'update_proposal');
  assert.equal(proposal.changes.entries[0].path, '_backup');
  assert.equal(proposal.diff.untracked[0].path, '_backup');
  assert.equal(proposal.diff.untracked[0].type, 'directory');
  assert.equal(proposal.diff.digestScope, 'metadata_only');
  assert.equal(proposal.diff.untrackedContentVerified, false);
  assert.equal(proposal.risk.notes.includes('CONTENT_NOT_VERIFIED'), true);
  assert.equal(proposal.approvalStatus, 'NOT_AUTHORIZED');
});

test('sensitive paths are redacted from proposal output', async () => {
  const { project, workspace } = site();
  const fixture = makeFixture(project, workspace, {
    dirty: true,
    counts: zeroCounts({ untracked: 3 }),
    entries: [
      { path: '.env', kind: 'untracked', xy: '??' },
      { path: 'credentials.json', kind: 'untracked', xy: '??' },
      { path: 'notes.txt', kind: 'untracked', xy: '??' },
    ],
  });

  const proposal = await fixture.service.prepare(project, workspace);
  const serialized = JSON.stringify(proposal);
  assert.equal(serialized.includes('.env'), false);
  assert.equal(serialized.includes('credentials.json'), false);
  assert.equal(proposal.changes.sensitivePathCount, 2);
  assert.equal(proposal.changes.entries.filter((entry) => entry.sensitive === true).length, 2);
  assert.equal(proposal.diff.untracked.filter((file) => file.sensitive === true).length, 2);
  assert.equal(proposal.risk.notes.includes('SENSITIVE_PATH_DETECTED'), true);
  assert.equal(proposal.risk.notes.includes('CONTENT_NOT_VERIFIED'), true);
  assert.equal(proposal.approvalStatus, 'NOT_AUTHORIZED');
});

test('untracked metadata collection never opens or reads file content', async () => {
  const root = makeTempDir('dsh-git-manager-proposal-');
  const original = {
    open: fs.promises.open,
    readFile: fs.promises.readFile,
    read: fs.promises.read,
    readlink: fs.promises.readlink,
    lstat: fs.promises.lstat,
    openSync: fs.openSync,
    readFileSync: fs.readFileSync,
    readSync: fs.readSync,
  };
  fs.writeFileSync(path.join(root, 'notes.txt'), 'FAKE_SECRET_FOR_TEST');
  fs.writeFileSync(path.join(root, '.env'), 'FAKE_SECRET_FOR_TEST');
  fs.writeFileSync(path.join(root, 'credentials.json'), 'FAKE_SECRET_FOR_TEST');
  fs.writeFileSync(path.join(root, 'server.pem'), 'FAKE_SECRET_FOR_TEST');
  fs.writeFileSync(path.join(root, 'client.key'), 'FAKE_SECRET_FOR_TEST');
  fs.writeFileSync(path.join(root, 'large.bin'), Buffer.alloc(2 * 1024 * 1024));
  fs.mkdirSync(path.join(root, 'folder'));
  let contentReadCalls = 0;
  const statPaths = [];
  try {
    fs.promises.open = async () => { contentReadCalls += 1; throw new Error('content open'); };
    fs.promises.readFile = async () => { contentReadCalls += 1; throw new Error('content readFile'); };
    fs.promises.read = async () => { contentReadCalls += 1; throw new Error('content read'); };
    fs.promises.readlink = async () => { contentReadCalls += 1; throw new Error('content readlink'); };
    fs.openSync = () => { contentReadCalls += 1; throw new Error('content openSync'); };
    fs.readFileSync = () => { contentReadCalls += 1; throw new Error('content readFileSync'); };
    fs.readSync = () => { contentReadCalls += 1; throw new Error('content readSync'); };
    fs.promises.lstat = async (target) => {
      statPaths.push(String(target));
      return original.lstat(target);
    };

    const result = await collectUntrackedMetadata(root, [
      { path: 'notes.txt' },
      { path: '.env' },
      { path: 'credentials.json' },
      { path: 'server.pem' },
      { path: 'client.key' },
      { path: 'large.bin' },
      { path: 'folder' },
    ]);

    assert.equal(contentReadCalls, 0);
    assert.equal(statPaths.some((target) => target.endsWith('.env')), false);
    assert.equal(statPaths.some((target) => target.endsWith('credentials.json')), false);
    assert.equal(statPaths.some((target) => target.endsWith('server.pem')), false);
    assert.equal(statPaths.some((target) => target.endsWith('client.key')), false);
    assert.equal(result.sensitiveCount, 4);
    assert.equal(result.files.filter((file) => file.sensitive === true).length, 4);
    assert.equal(result.files.filter((file) => file.path === '[SENSITIVE_PATH]').length, 4);
    assert.equal(result.files.find((file) => file.path === 'notes.txt').type, 'file');
    assert.equal(result.files.find((file) => file.path === 'notes.txt').size, 20);
    assert.equal(result.files.find((file) => file.path === 'large.bin').large, true);
    assert.equal(result.files.find((file) => file.path === 'folder').type, 'directory');
    assert.equal(JSON.stringify(result).includes('.env'), false);
    assert.equal(JSON.stringify(result).includes('credentials.json'), false);
    assert.equal(JSON.stringify(result).includes('server.pem'), false);
    assert.equal(JSON.stringify(result).includes('client.key'), false);
    assert.equal(result.files.every((file) => file.metadataOnly === true), true);
    assert.equal(result.files.some((file) => file.sha256 !== undefined), false);
  } finally {
    fs.promises.open = original.open;
    fs.promises.readFile = original.readFile;
    fs.promises.read = original.read;
    fs.promises.readlink = original.readlink;
    fs.promises.lstat = original.lstat;
    fs.openSync = original.openSync;
    fs.readFileSync = original.readFileSync;
    fs.readSync = original.readSync;
    removeTempDir(root);
  }
});

test('symlink and junction metadata is never followed or read', async () => {
  const root = makeTempDir('dsh-git-manager-proposal-');
  const original = {
    open: fs.promises.open,
    readFile: fs.promises.readFile,
    read: fs.promises.read,
    lstat: fs.promises.lstat,
  };
  let contentReadCalls = 0;
  let linkStat = true;
  try {
    fs.promises.open = async () => { contentReadCalls += 1; throw new Error('content open'); };
    fs.promises.readFile = async () => { contentReadCalls += 1; throw new Error('content readFile'); };
    fs.promises.read = async () => { contentReadCalls += 1; throw new Error('content read'); };
    fs.promises.lstat = async () => ({
      isSymbolicLink: () => linkStat,
      isDirectory: () => !linkStat,
      isFile: () => false,
      size: 0,
      mtimeMs: 1,
    });

    const link = await collectUntrackedMetadata(root, [{ path: 'link' }]);
    assert.equal(link.files[0].type, 'symlink');
    assert.equal(link.files[0].metadataOnly, true);

    linkStat = false;
    const junction = await collectUntrackedMetadata(root, [{ path: 'junction' }]);
    assert.equal(junction.files[0].type, 'directory');
    assert.equal(junction.files[0].metadataOnly, true);
    assert.equal(contentReadCalls, 0);
  } finally {
    fs.promises.open = original.open;
    fs.promises.readFile = original.readFile;
    fs.promises.read = original.read;
    fs.promises.lstat = original.lstat;
    removeTempDir(root);
  }
});

