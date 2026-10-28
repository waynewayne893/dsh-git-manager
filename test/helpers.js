import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../src/audit.js';
import { DEFAULT_GIT_PATH, loadRuntimeConfig } from '../src/config.js';
import { createGitRunner } from '../src/git-runner.js';
import { createWriteService } from '../src/write-service.js';

export function makeTempDir(prefix = 'dsh-git-manager-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const CLEANUP_RETRIES = 20;
const CLEANUP_RETRY_DELAY_MS = 250;

/**
 * Best-effort removal of a temporary fixture directory. On Windows, antivirus
 * scanners and search indexers can briefly hold handles on freshly written
 * fixture files, so a plain recursive delete occasionally fails with EPERM or
 * EBUSY after every assertion already passed. Retry for a few seconds and
 * never turn a cleanup race into a test failure.
 */
export function removeTempDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) return;
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: CLEANUP_RETRIES,
      retryDelay: CLEANUP_RETRY_DELAY_MS,
    });
  } catch (error) {
    console.warn(
      `[dsh-git-manager-test] cleanup warning: could not remove ${dir}: ${error?.code ?? error?.message}`,
    );
  }
}

function skipGlobalOptions(args) {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === '-C' || value === '-c') {
      index += 1;
      continue;
    }
    if (value.startsWith('-')) continue;
    return { subcommand: value, index };
  }
  return { subcommand: null, index: -1 };
}

function result(stdout, exitCode = 0, stderr = '') {
  return {
    exitCode,
    stdout,
    stderr,
    timedOut: false,
    aborted: false,
    error: exitCode === 0 ? null : stderr || 'git failed',
    args: [],
  };
}

export function makeFixtureRepo(overrides = {}) {
  const root = makeTempDir('dsh-git-manager-repo-');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const anchor = overrides.anchor ?? 'a'.repeat(40);
  const head = overrides.head ?? 'b'.repeat(40);
  const remote = overrides.remote ?? 'c'.repeat(40);
  const origin = overrides.origin ?? 'https://github.com/example/repo.git';
  const branch = overrides.branch ?? 'main';

  const fixture = {
    root,
    anchor,
    head,
    remote,
    origin,
    branch,
    statusOutput: [
      `# branch.oid ${head}`,
      `# branch.head ${branch}`,
      `# branch.upstream origin/${branch}`,
      '# branch.ab +1 -0',
      `1 .M N... 100644 100644 100644 ${head} ${head} src/a.ts`,
      `? notes/new file.md`,
      '',
    ].join('\0'),
    worktreeOutput: [
      `worktree ${root.replace(/\\/g, '/')}`,
      `HEAD ${head}`,
      `branch refs/heads/${branch}`,
      '',
    ].join('\n'),
    lsRemoteOutput: `${remote}\trefs/heads/${branch}\n`,
    diffOutput: 'diff --git a/src/a.ts b/src/a.ts\n+hello\n',
    configValues: {},
  };
  Object.assign(fixture, overrides);
  return fixture;
}

export function makeFakeGit(fixture) {
  const calls = [];

  const runGit = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    const { subcommand } = skipGlobalOptions(args);
    const last = args[args.length - 1];

    if (subcommand === 'version') return result('git version 2.56.0.windows.2\n');

    if (subcommand === 'rev-parse') {
      if (last === '--show-toplevel') return result(`${fixture.root}\n`);
      if (last === '--git-common-dir') return result('.git\n');
      if (last === '--git-dir') return result('.git\n');
      if (last === '--is-inside-work-tree') return result('true\n');
      if (last === '--is-bare-repository') return result('false\n');
      if (last === 'HEAD') return result(`${fixture.head}\n`);
      const pathIndex = args.indexOf('--git-path');
      if (pathIndex >= 0) return result(`.git/${args[pathIndex + 1]}\n`);
      return result('', 1, 'unsupported rev-parse');
    }

    if (subcommand === 'config') {
      const key = last;
      if (Object.hasOwn(fixture.configValues, key)) {
        return result(`${fixture.configValues[key]}\n`);
      }
      if (key === 'remote.origin.url') return result(`${fixture.origin}\n`);
      if (key === 'remote.origin.pushurl') return result('', 1, '');
      return result('', 1, '');
    }

    if (subcommand === 'symbolic-ref') {
      if (fixture.branch === null) return result('', 1, '');
      return result(`${fixture.branch}\n`);
    }

    if (subcommand === 'rev-list') return result(`${fixture.anchor}\n`);

    if (subcommand === 'status') return result(fixture.statusOutput);

    if (subcommand === 'worktree') return result(fixture.worktreeOutput);

    if (subcommand === 'show-ref') return result(`${fixture.head}\n`);

    if (subcommand === 'ls-remote') {
      if (args.includes('--get-url')) return result(`${fixture.origin}\n`);
      return result(fixture.lsRemoteOutput);
    }

    if (subcommand === 'diff') return result(fixture.diffOutput);

    if (subcommand === 'merge-base') return result('');

    return result('', 1, `unexpected command: ${subcommand}`);
  };

  runGit.calls = calls;
  return runGit;
}

export function makeProject(fixture, overrides = {}) {
  return {
    id: 'fixture',
    label: 'Fixture',
    repositoryGroup: 'fixture',
    commonRoot: fixture.root,
    workspace: fixture.root,
    origin: fixture.origin,
    anchorCommit: fixture.anchor,
    writePolicy: 'none',
    freeze: false,
    workspaces: [
      {
        id: 'main',
        label: 'main',
        root: fixture.root,
        branch: fixture.branch,
      },
    ],
    ...overrides,
  };
}

export function makeWorkspace(fixture) {
  return {
    id: 'main',
    label: 'main',
    root: fixture.root,
    branch: fixture.branch,
  };
}

export function makeConfig(overrides = {}) {
  return {
    enabled: true,
    auditDir: path.join(makeTempDir('dsh-git-manager-audit-'), 'audit'),
    timeoutMs: 5000,
    remoteTimeoutMs: 5000,
    maxOutputBytes: 1048576,
    maxDiffBytes: 262144,
    gitPath: DEFAULT_GIT_PATH,
    ...overrides,
  };
}

export function makeFakeRepository() {
  const calls = [];
  return {
    calls,
    async inspect(project, workspace) {
      calls.push({ method: 'inspect', project, workspace });
      return { ok: true, branchMatches: true, readOnly: true, writePolicy: 'none' };
    },
    async status(project, workspace) {
      calls.push({ method: 'status', project, workspace });
      return { ok: true, counts: { modified: 1 }, readOnly: true, writePolicy: 'none' };
    },
    async remoteVerify(project, workspace) {
      calls.push({ method: 'remoteVerify', project, workspace });
      return { ok: true, inSync: true, readOnly: true, writePolicy: 'none' };
    },
    async branchVerify(project, workspace) {
      calls.push({ method: 'branchVerify', project, workspace });
      return { ok: true, branchMatches: true, readOnly: true, writePolicy: 'none' };
    },
    async diff(project, workspace, options) {
      calls.push({ method: 'diff', project, workspace, options });
      return {
        ok: true,
        diff: 'diff --git a/src/a.ts b/src/a.ts\n+hello\n',
        paths: options.paths,
        readOnly: true,
        writePolicy: 'none',
      };
    },
  };
}

export function makeAudit(dir = makeTempDir('dsh-git-manager-audit-')) {
  return { dir, audit: new AuditLog({ dir }) };
}

/**
 * Runtime config for autonomous-upload tests: enabled plugin + autonomous block
 * with temporary audit/approval directories. The caller may pass explicit dirs
 * when the temp tree is cleaned up by the fixture.
 */
export function makeAutonomousRuntimeConfig({ autonomous = {}, auditDir, approvalDir } = {}) {
  const needsRoot = auditDir === undefined || approvalDir === undefined;
  const root = needsRoot ? makeTempDir('dsh-git-manager-autonomous-config-') : null;
  return loadRuntimeConfig({
    enabled: true,
    auditDir: auditDir ?? path.join(root, 'audit'),
    approvalDir: approvalDir ?? path.join(root, 'approvals'),
    timeoutMs: 5000,
    remoteTimeoutMs: 5000,
    autonomous: { enabled: true, ...autonomous },
  });
}

function fixtureGit(args, cwd) {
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

/**
 * Real temporary repository + local bare remote for autonomous-upload
 * integration tests. `remoteAccess` is false in sandboxes that forbid Git's
 * remote transport (Git for Windows spawns sh, which cannot create pipes under
 * the DSH sandbox); tests that need push/ls-remote skip on it while local-only
 * repository tests keep running. Never points at a registered real repository.
 */
export function makeAutonomousFixture({ branch = 'feature/test', projectId = 'example-site' } = {}) {
  const root = makeTempDir('dsh-git-manager-autonomous-');
  const work = path.join(root, 'work');
  const bare = path.join(root, 'remote.git');
  const emptyHooksPath = path.join(root, 'empty-hooks');

  fs.mkdirSync(work, { recursive: true });
  fixtureGit(['init', '--bare', bare], root);
  try {
    fixtureGit(['init', '-b', branch, work], root);
  } catch {
    fixtureGit(['init', work], root);
    fixtureGit(['checkout', '-b', branch], work);
  }
  fixtureGit(['config', 'user.name', 'DSH Fixture'], work);
  fixtureGit(['config', 'user.email', 'fixture@example.invalid'], work);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(work, 'other.txt'), 'other\n');
  fixtureGit(['add', 'base.txt', 'other.txt'], work);
  fixtureGit(['commit', '-m', 'initial fixture commit'], work);
  const initialHead = fixtureGit(['rev-parse', 'HEAD'], work).trim();
  fixtureGit(['remote', 'add', 'origin', bare], work);

  let remoteAccess = true;
  try {
    fixtureGit(['ls-remote', '--heads', 'origin'], work);
  } catch {
    remoteAccess = false;
  }
  if (remoteAccess) {
    try {
      fixtureGit(['push', '-u', 'origin', branch], work);
    } catch {
      remoteAccess = false;
    }
  }

  const project = {
    id: projectId,
    label: 'Fixture Autonomous',
    repositoryGroup: 'example-site',
    commonRoot: work,
    workspace: work,
    origin: bare,
    anchorCommit: initialHead,
    writePolicy: 'none',
    freeze: false,
    workspaces: [{ id: 'main', label: 'main', root: work, branch }],
  };
  const writeService = createWriteService({
    runGit: createGitRunner({ gitPath: DEFAULT_GIT_PATH }),
    config: {
      timeoutMs: 5000,
      remoteTimeoutMs: 5000,
      maxOutputBytes: 1048576,
      maxDiffBytes: 262144,
      approvalDir: path.join(root, 'write-locks'),
    },
    emptyHooksPath,
  });

  return {
    root,
    work,
    bare,
    branch,
    project,
    workspace: project.workspaces[0],
    writeService,
    initialHead,
    remoteAccess,
    git(args, cwd = work) {
      return fixtureGit(args, cwd);
    },
    cleanup() {
      removeTempDir(root);
    },
  };
}
