import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_GIT_PATH } from '../src/config.js';
import { createApprovalService } from '../src/approval.js';
import { createGitRunner } from '../src/git-runner.js';
import { createWriteService } from '../src/write-service.js';

export const TEST_SECRET = 'p4-test-approval-key-'.padEnd(48, 'x');

export function git(args, cwd) {
  return execFileSync(DEFAULT_GIT_PATH, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    windowsHide: true,
  });
}

export function makeWriteFixture({ approvalTtlMs = 10 * 60 * 1000, now, projectId = 'fixture-write', policyFor, useDefaultPolicy = false, branch = 'feature/test' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-manager-write-'));
  const work = path.join(root, 'work');
  const bare = path.join(root, 'remote.git');
  const approvalDir = path.join(root, 'approvals');
  const emptyHooksPath = path.join(root, 'empty-hooks');

  fs.mkdirSync(work, { recursive: true });
  git(['init', '--bare', bare], root);
  try {
    git(['init', '-b', branch, work], root);
  } catch {
    git(['init', work], root);
    git(['checkout', '-b', branch], work);
  }
  git(['config', 'user.name', 'DSH Fixture'], work);
  git(['config', 'user.email', 'fixture@example.invalid'], work);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(work, 'other.txt'), 'other\n');
  git(['add', 'base.txt', 'other.txt'], work);
  git(['commit', '-m', 'initial fixture commit'], work);
  const initialHead = git(['rev-parse', 'HEAD'], work).trim();
  git(['remote', 'add', 'origin', bare], work);
  git(['push', '-u', 'origin', branch], work);

  const project = {
    id: projectId,
    label: 'Fixture Write',
    repositoryGroup: 'fixture-write',
    commonRoot: work,
    workspace: work,
    origin: bare,
    anchorCommit: initialHead,
    writePolicy: 'allow',
    freeze: false,
    workspaces: [{ id: 'main', label: 'main', root: work, branch }],
  };
  const workspace = project.workspaces[0];
  const config = {
    timeoutMs: 15000,
    remoteTimeoutMs: 30000,
    maxOutputBytes: 1048576,
    maxDiffBytes: 262144,
    approvalDir,
  };
  const runGit = createGitRunner({ gitPath: DEFAULT_GIT_PATH });
  const approvals = createApprovalService({
    dir: approvalDir,
    secret: TEST_SECRET,
    ...(now === undefined ? {} : { now }),
    ttlMs: approvalTtlMs,
  });
  const writeService = createWriteService({
    runGit,
    config,
    emptyHooksPath,
    approvals,
    ...(useDefaultPolicy
      ? {}
      : { policyFor: policyFor ?? (() => ({ mode: 'allow' })) }),
  });

  return {
    root,
    work,
    bare,
    approvalDir,
    project,
    workspace,
    config,
    approvals,
    writeService,
    initialHead,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
