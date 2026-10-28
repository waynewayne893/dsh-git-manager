/**
 * Independent acceptance fixture for DSH Git Manager v2.1 autonomous upload.
 *
 * Self-contained by design: it does NOT import the implementation's own test
 * helpers or assertions. It only imports public `src/**` modules:
 *   - config.js            (loadRuntimeConfig, DEFAULT_GIT_PATH)
 *   - git-runner.js        (createGitRunner - same runner the plugin uses)
 *   - write-service.js     (createWriteService)
 *   - audit.js             (AuditLog)
 *   - write-lock.js        (acquireWriteLock, re-exported convenience)
 *   - errors.js            (GitManagerError)
 * and dynamically imports the v2.1 modules (autonomous-service / -policy /
 * -tools) so a partially-built implementation yields a clear failure instead
 * of breaking helper loading.
 *
 * Every fixture is created under the OS temp directory and removed in the
 * test's `finally`. The four real registered repositories are never touched.
 *
 * Fixture setup note: the initial "push" to the local bare remote is created
 * with `git update-ref` + upstream config instead of literally running
 * `git push`, so the fixture can be built in environments where spawning git
 * child processes is restricted. The resulting repository state is identical
 * to `git push -u origin <branch>` (remote ref, remote-tracking ref and
 * branch.upstream are all set). Real push coverage remains in P1/P2/P9/P16/P17
 * which exercise the plugin's own push path.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AuditLog } from '../../../src/audit.js';
import { DEFAULT_GIT_PATH, loadRuntimeConfig } from '../../../src/config.js';
import { GitManagerError } from '../../../src/errors.js';
import { createGitRunner } from '../../../src/git-runner.js';
import { createWriteService } from '../../../src/write-service.js';
import { acquireWriteLock } from '../../../src/write-lock.js';

export const GIT = DEFAULT_GIT_PATH;
export const DEFAULT_BRANCH = 'feature/test';
export const DEFAULT_PROJECT_ID = 'example-site';
export const DEFAULT_WORKSPACE_ID = 'main';
export const GENESIS_HASH = '0'.repeat(64);

export const READ_ONLY_TOOL_NAMES = Object.freeze([
  'git_repo_inspect',
  'git_status',
  'git_remote_verify',
  'git_branch_verify',
  'git_diff',
  'git_audit_query',
  'git_update_prepare',
  'git_update_proposal_inspect',
]);
export const HMAC_WRITE_TOOL_NAMES = Object.freeze([
  'git_commit_prepare',
  'git_commit_apply',
  'git_push_prepare',
  'git_push_apply',
]);
export const AUTONOMOUS_TOOL_NAMES = Object.freeze(['git_upload_plan', 'git_upload']);

export const INITIAL_FILES = Object.freeze({
  'apps/app.txt': 'app v1\n',
  'apps/clean.txt': 'clean v1\n',
  'docs/reports/report.md': '# fixture report\n',
  'base.txt': 'base v1\n',
  'other.txt': 'other v1\n',
});

export { acquireWriteLock };

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Synchronous real-git helper for fixture construction / inspection. */
export function git(args, cwd, { env = {}, allowFailure = false } = {}) {
  try {
    return execFileSync(GIT, args, {
      cwd,
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0',
        ...env,
      },
    });
  } catch (error) {
    if (allowFailure) return null;
    const stderr = typeof error?.stderr === 'string' ? error.stderr : error?.message;
    throw new Error(`fixture git ${args.join(' ')} failed in ${cwd}\n${stderr}`);
  }
}

export function gitOut(args, cwd, options) {
  return git(args, cwd, options).trim();
}

/**
 * Build the schema-shaped autonomous config block with every default spelled
 * out, so hand-crafted (unvalidated) configs behave exactly like
 * loadRuntimeConfig output.
 */
export function makeAutonomousBlock({
  projectId = DEFAULT_PROJECT_ID,
  branch = DEFAULT_BRANCH,
  enabled = true,
  projects,
  pathPrefixes = ['apps/', 'docs/reports/'],
  maxFiles = 50,
  requireUpstreamInSync = true,
  secretScan = true,
  commitTrailer = true,
  maxTotalBytes = 26214400,
} = {}) {
  const resolvedProjects = projects ?? {
    [projectId]: {
      branches: [branch],
      ...(pathPrefixes === null ? {} : { pathPrefixes }),
      ...(maxFiles === null ? {} : { maxFiles }),
    },
  };
  return {
    enabled,
    requireUpstreamInSync,
    secretScan,
    commitTrailer,
    maxTotalBytes,
    projects: resolvedProjects,
  };
}

function runtimeConfigBase(baseDir, overrides = {}) {
  return {
    auditDir: path.join(baseDir, 'audit'),
    approvalDir: path.join(baseDir, 'approvals'),
    timeoutMs: 30000,
    remoteTimeoutMs: 30000,
    maxOutputBytes: 1048576,
    maxDiffBytes: 262144,
    ...overrides,
  };
}

/** Validated runtime config (goes through loadRuntimeConfig / INVALID_CONFIG). */
export function makeValidatedRuntimeConfig(baseDir, autonomousBlock, overrides = {}) {
  const raw = runtimeConfigBase(baseDir, overrides);
  if (autonomousBlock !== false) raw.autonomous = autonomousBlock;
  return loadRuntimeConfig(raw);
}

/**
 * Hand-crafted runtime config for out-of-schema scenarios that the strict
 * loader must reject (protected branch / example-paper runtime defence-in-depth).
 */
export function makeHandcraftedRuntimeConfig(baseDir, autonomousBlock, overrides = {}) {
  const validated = loadRuntimeConfig(runtimeConfigBase(baseDir, overrides));
  return { ...validated, autonomous: autonomousBlock };
}

async function loadAutonomousServiceFactory() {
  const module = await import('../../../src/autonomous-service.js');
  const factory = module.createAutonomousService ?? module.createAutonomousUploadService;
  assert.equal(typeof factory, 'function', 'src/autonomous-service.js must export createAutonomousService');
  return factory;
}

async function createAutonomousStack({ baseDir, config, writeServicePolicyFor }) {
  const emptyHooksPath = path.join(baseDir, 'empty-hooks');
  const runGit = createGitRunner({ gitPath: GIT });
  const writeService = createWriteService({
    runGit,
    config,
    emptyHooksPath,
    policyFor: writeServicePolicyFor ?? (() => ({ mode: 'allow' })),
  });
  const createAutonomousService = await loadAutonomousServiceFactory();
  const autonomousService = createAutonomousService({ writeService, config });
  return { config, runGit, writeService, autonomousService, emptyHooksPath };
}

/**
 * Create a real temporary repository + local bare remote.
 *
 * @returns {Promise<object>} fixture handle (see properties below)
 */
export async function makeAcceptanceFixture({
  projectId = DEFAULT_PROJECT_ID,
  workspaceId = DEFAULT_WORKSPACE_ID,
  branch = DEFAULT_BRANCH,
  autonomous, // undefined => default enabled allow-block; false => no autonomous key; object => raw block
  configOverrides = {},
  writeServicePolicyFor,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-accept-'));
  const work = path.join(root, 'work');
  const bare = path.join(root, 'remote.git');
  fs.mkdirSync(work, { recursive: true });
  git(['init', '--bare', bare], root);
  try {
    git(['init', '-b', branch, work], root);
  } catch {
    git(['init', work], root);
    git(['checkout', '-b', branch], work);
  }
  git(['config', 'user.name', 'DSH Acceptance Fixture'], work);
  git(['config', 'user.email', 'fixture@example.invalid'], work);
  for (const [relative, content] of Object.entries(INITIAL_FILES)) {
    const absolute = path.join(work, ...relative.split('/'));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  git(['add', '--', '.'], work);
  git(['commit', '--no-verify', '-m', 'initial fixture commit'], work);
  const initialHead = gitOut(['rev-parse', 'HEAD'], work);
  git(['remote', 'add', 'origin', bare], work);
  // Exactly `git push -u origin <branch>` post-state, built without spawning a
  // remote helper (sandbox cannot create MSYS2 child-process signal pipes):
  // copy the object graph into the bare repo, point the remote branch ref at
  // the initial commit, then configure the local remote-tracking ref/upstream.
  fs.cpSync(path.join(work, '.git', 'objects'), path.join(bare, 'objects'), { recursive: true });
  git(['update-ref', `refs/heads/${branch}`, initialHead], bare);
  git(['update-ref', `refs/remotes/origin/${branch}`, initialHead], work);
  git(['config', `branch.${branch}.remote`, 'origin'], work);
  git(['config', `branch.${branch}.merge`, `refs/heads/${branch}`], work);

  const autonomousBlock = autonomous === undefined
    ? makeAutonomousBlock({ projectId, branch })
    : autonomous === false
      ? null
      : autonomous;
  const config = makeValidatedRuntimeConfig(root, autonomousBlock === null ? false : autonomousBlock, configOverrides);

  const project = {
    id: projectId,
    label: 'Acceptance Fixture',
    repositoryGroup: projectId,
    commonRoot: work,
    workspace: work,
    origin: bare,
    anchorCommit: initialHead,
    writePolicy: 'none',
    freeze: false,
    workspaces: [{ id: workspaceId, label: 'main', root: work, branch }],
  };
  const workspace = project.workspaces[0];

  const stack = await createAutonomousStack({
    baseDir: root,
    config,
    writeServicePolicyFor,
  });

  // Injected registry for tool-layer tests: resolves ONLY the fixture project.
  // Any other id (including the real registry entries) fails closed before a
  // git command can run, so tool tests can never touch a real repository.
  const registry = {
    resolveWorkspace(requestedProjectId, requestedWorkspaceId) {
      assert.equal(requestedProjectId, projectId, `acceptance registry: unexpected projectId ${requestedProjectId}`);
      assert.ok(
        requestedWorkspaceId === undefined
        || requestedWorkspaceId === null
        || requestedWorkspaceId === ''
        || requestedWorkspaceId === workspaceId,
        `acceptance registry: unexpected workspaceId ${requestedWorkspaceId}`,
      );
      return { project, workspace };
    },
  };

  const fixture = {
    root,
    work,
    bare,
    branch,
    projectId,
    workspaceId,
    project,
    workspace,
    registry,
    config,
    auditDir: config.auditDir,
    approvalDir: config.approvalDir,
    initialHead,
    ...stack,

    git: (args, options) => git(args, work, options),
    gitOut: (args, options) => gitOut(args, work, options),
    gitBare: (args, options) => git(args, bare, options),
    gitBareOut: (args, options) => gitOut(args, bare, options),

    write(relative, content) {
      const absolute = path.join(work, ...relative.replace(/\\/g, '/').split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
      return absolute;
    },
    remove(relative) {
      fs.rmSync(path.join(work, ...relative.replace(/\\/g, '/').split('/')), { force: true });
    },
    read(relative) {
      return fs.readFileSync(path.join(work, ...relative.replace(/\\/g, '/').split('/')), 'utf8');
    },
    head() {
      return gitOut(['rev-parse', 'HEAD'], work);
    },
    resolve(ref) {
      return gitOut(['rev-parse', '--verify', ref], work);
    },
    branchOfHead() {
      return gitOut(['symbolic-ref', '--quiet', '--short', 'HEAD'], work);
    },
    remoteRefSha(ref = `refs/heads/${branch}`) {
      const output = gitOut(['rev-parse', '--verify', ref], bare, { allowFailure: true });
      return output === null ? null : output;
    },
    remoteSha() {
      return fixture.remoteRefSha();
    },
    localRefs() {
      return gitOut(['for-each-ref', '--format=%(refname) %(objectname)'], work);
    },
    remoteRefs() {
      return gitOut(['for-each-ref', '--format=%(refname) %(objectname)'], bare);
    },
    indexHash() {
      const indexFile = path.join(work, '.git', 'index');
      if (!fs.existsSync(indexFile)) return null;
      return sha256Hex(fs.readFileSync(indexFile));
    },
    statusRaw() {
      return git([
        '--no-optional-locks',
        '-C',
        work,
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--untracked-files=all',
        '--ignore-submodules=all',
      ], work);
    },
    porcelain() {
      return gitOut(['status', '--porcelain=v2', '--branch', '--untracked-files=all'], work);
    },
    aheadBehind() {
      const raw = fixture.statusRaw();
      const match = /# branch\.ab \+(\d+) -(\d+)/.exec(raw);
      return match ? { ahead: Number(match[1]), behind: Number(match[2]) } : { ahead: 0, behind: 0 };
    },
    snapshot() {
      return {
        head: fixture.head(),
        branch: fixture.branchOfHead(),
        localRefs: fixture.localRefs(),
        remoteRefs: fixture.remoteRefs(),
        remoteSha: fixture.remoteSha(),
        indexHash: fixture.indexHash(),
        statusRaw: fixture.statusRaw(),
      };
    },
    commitMessage(rev = 'HEAD') {
      // git appends exactly one trailing newline; the commit message itself
      // may end with the trailer line. Return it without the final EOL.
      return gitOut(['log', '-1', '--format=%B', rev], work).replace(/\r?\n$/, '');
    },
    commitFiles(rev = 'HEAD') {
      return gitOut(['show', '--pretty=format:', '--name-only', rev], work)
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
    },
    commitCount(rev = 'HEAD') {
      return Number(gitOut(['rev-list', '--count', rev], work));
    },
    stagedPaths() {
      return gitOut(['diff', '--cached', '--name-only', '-z'], work)
        .split('\0')
        .filter(Boolean)
        .sort();
    },
    /** Build an alternative service stack with another autonomous config. */
    async makeStack(rawAutonomousBlock, { overrides = {}, handcrafted = false } = {}) {
      const alternativeConfig = handcrafted
        ? makeHandcraftedRuntimeConfig(root, rawAutonomousBlock, overrides)
        : makeValidatedRuntimeConfig(root, rawAutonomousBlock, overrides);
      const alternative = await createAutonomousStack({
        baseDir: root,
        config: alternativeConfig,
        writeServicePolicyFor,
      });
      return alternative;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return fixture;
}

/**
 * Fast-forward the bare remote to a brand-new commit created by "another
 * developer", using git plumbing so no remote helper is needed. The resulting
 * remote state is exactly a non-fast-forward divergence for the local clone.
 */
export function advanceRemoteWithNewCommit(bare, branch, parentSha, {
  relative = 'remote-advance.txt',
  content = 'advanced by another developer\n',
  message = 'remote advance by another developer',
} = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-accept-advance-'));
  try {
    const contentFile = path.join(scratch, 'content.bin');
    fs.writeFileSync(contentFile, content);
    const blob = gitOut(['hash-object', '-w', contentFile], bare);
    const indexFile = path.join(scratch, 'index');
    const indexEnv = { GIT_INDEX_FILE: indexFile };
    git(['read-tree', parentSha], bare, { env: indexEnv });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${relative}`], bare, { env: indexEnv });
    const tree = gitOut(['write-tree'], bare, { env: indexEnv });
    const commit = gitOut([
      'commit-tree',
      tree,
      '-p',
      parentSha,
      '-m',
      message,
    ], bare, {
      env: {
        GIT_AUTHOR_NAME: 'Other Developer',
        GIT_AUTHOR_EMAIL: 'other@example.invalid',
        GIT_AUTHOR_DATE: '2026-10-28T00:00:00Z',
        GIT_COMMITTER_NAME: 'Other Developer',
        GIT_COMMITTER_EMAIL: 'other@example.invalid',
        GIT_COMMITTER_DATE: '2026-10-28T00:00:00Z',
      },
    });
    git(['update-ref', `refs/heads/${branch}`, commit], bare);
    return commit;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------------- */
/* Policy helpers                                                            */
/* ------------------------------------------------------------------------- */

export function makeStatusStub({ head = 'a'.repeat(40), oid = head, upstream = null, ahead = 0, behind = 0, entries = [], counts = {} } = {}) {
  return {
    branch: { head, oid, upstream, ahead, behind },
    entries,
    counts: {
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
      ...counts,
    },
  };
}

/** Invoke the contract-named policy function tolerantly (throws or returns). */
export async function evaluateAutonomousPolicy(project, workspace, config, context) {
  const module = await import('../../../src/autonomous-policy.js');
  const fn = module.evaluateAutonomousPolicy;
  assert.equal(typeof fn, 'function', 'src/autonomous-policy.js must export evaluateAutonomousPolicy');
  return fn(project, workspace, config, context);
}

export async function capturePolicyOutcome(project, workspace, config, context) {
  try {
    const decision = await evaluateAutonomousPolicy(project, workspace, config, context);
    return { threw: false, decision };
  } catch (error) {
    return { threw: true, error };
  }
}

export function policyCodes(outcome) {
  if (outcome.threw) return [outcome.error?.code ?? 'NO_CODE'];
  const reasons = outcome.decision?.blockedReasons ?? [];
  const codes = reasons.map((reason) => reason?.code).filter(Boolean);
  if (outcome.decision?.allowed === false && codes.length === 0 && typeof outcome.decision?.code === 'string') {
    return [outcome.decision.code];
  }
  return codes;
}

/* ------------------------------------------------------------------------- */
/* Tool adapter (autonomous-tools.js factory name is not part of the contract)*/
/* ------------------------------------------------------------------------- */

/**
 * Tool-layer adapter. `registry` MUST be injected so tool execution resolves
 * the temp fixture project instead of the real registered repositories.
 * The built-in registry is never allowed to run: every variant passes the
 * fixture registry explicitly.
 */
export async function createAcceptanceToolset({ autonomousService, writeService, audit, registry }) {
  assert.ok(registry && typeof registry.resolveWorkspace === 'function', 'createAcceptanceToolset requires an injected fixture registry');
  const module = await import('../../../src/autonomous-tools.js');
  const factories = Object.entries(module).filter(([, value]) => typeof value === 'function');
  const variants = [
    { autonomousService, audit, registry },
    { autonomousService, writeService, audit, registry },
    { autonomousService, writeService, audit, registry: { resolveWorkspace: registry.resolveWorkspace } },
    { service: autonomousService, audit, registry },
  ];
  for (const [factoryName, factory] of factories) {
    for (const args of variants) {
      let built;
      try {
        built = await factory(args);
      } catch {
        continue;
      }
      const list = Array.isArray(built)
        ? built
        : Array.isArray(built?.tools)
          ? built.tools
          : null;
      if (!list) continue;
      const names = list.map((tool) => tool?.name);
      if (names.includes('git_upload_plan') && names.includes('git_upload')) {
        return {
          factoryName,
          tools: list,
          byName: Object.fromEntries(list.map((tool) => [tool.name, tool])),
        };
      }
    }
  }
  throw new Error(
    `cannot construct autonomous tool set from src/autonomous-tools.js exports [${Object.keys(module).join(', ')}]; `
    + 'expected a factory returning { name: "git_upload_plan" } and { name: "git_upload" } tool definitions',
  );
}

export async function callTool(toolset, name, args) {
  const tool = toolset?.byName?.[name];
  assert.ok(tool, `autonomous tool ${name} is not registered`);
  const result = await tool.execute(args, { agent: { id: 'acceptance-verifier' }, signal: undefined });
  if (typeof result === 'string') {
    try {
      return JSON.parse(result);
    } catch {
      return result;
    }
  }
  return result;
}

/* ------------------------------------------------------------------------- */
/* Audit helpers - independent hash-chain verification                       */
/* ------------------------------------------------------------------------- */

export function createAcceptanceAudit(dir) {
  return new AuditLog({ dir });
}

export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return 'null';
}

function collectJsonlFiles(dir) {
  const result = [];
  if (!fs.existsSync(dir)) return result;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...collectJsonlFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) result.push(full);
  }
  return result.sort();
}

export function readAuditRecords(dir) {
  const files = collectJsonlFiles(dir);
  const records = [];
  const parseErrors = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
    for (const line of lines) {
      try {
        records.push({ file: path.relative(dir, file).replace(/\\/g, '/'), entry: JSON.parse(line) });
      } catch {
        parseErrors.push({ file: path.relative(dir, file).replace(/\\/g, '/') });
      }
    }
  }
  return { records, files, parseErrors };
}

/** Independently recompute the documented hash chain for every audit file. */
export function verifyAuditChains(dir) {
  const { files, parseErrors } = readAuditRecords(dir);
  const errors = [...parseErrors.map((item) => ({ file: item.file, reason: 'INVALID_JSON' }))];
  let totalEntries = 0;
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
    let previous = GENESIS_HASH;
    let expectedSeq = 1;
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        errors.push({ file, seq: expectedSeq, reason: 'INVALID_JSON' });
        break;
      }
      totalEntries += 1;
      if (entry.seq !== expectedSeq) {
        errors.push({ file, seq: entry.seq, expectedSeq, reason: 'SEQ_MISMATCH' });
        break;
      }
      if (entry.prevHash !== previous) {
        errors.push({ file, seq: entry.seq, reason: 'PREV_HASH_MISMATCH' });
        break;
      }
      const { hash, ...unsigned } = entry;
      if (sha256Hex(stableStringify(unsigned)) !== hash) {
        errors.push({ file, seq: entry.seq, reason: 'HASH_MISMATCH' });
        break;
      }
      previous = hash;
      expectedSeq += 1;
    }
  }
  return { ok: errors.length === 0 && files.length > 0, errors, files, totalEntries };
}

/* ------------------------------------------------------------------------- */
/* Error / environment helpers                                               */
/* ------------------------------------------------------------------------- */

export async function captureRejection(fn) {
  try {
    const value = await fn();
    return { threw: false, value };
  } catch (error) {
    return { threw: true, error };
  }
}

export function assertGitManagerError(error, expectedCodes, label = 'operation') {
  assert.ok(error, `${label}: expected a GitManagerError but the operation succeeded`);
  assert.equal(error.name, 'GitManagerError', `${label}: expected GitManagerError, got ${error?.name}: ${error?.message}`);
  const codes = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  assert.ok(
    codes.includes(error.code),
    `${label}: expected error code ${codes.join(' | ')}, got ${error.code}: ${error.message}`,
  );
  return error;
}

/**
 * Exercise one blocked scenario through BOTH contract entries:
 *   - `git_upload_plan` must return allowed:false with the expected blocking
 *     code(s), files:[] and planDigest:null (readOnly diagnostic never throws
 *     for blocking codes);
 *   - `git_upload` must throw the expected GitManagerError;
 *   - and the repository must be bit-for-bit unchanged afterwards (HEAD/refs/
 *     index/worktree/remote), with an intact audit chain.
 *
 * Returns { skipped: true } when the sandbox blocks the git remote call, and
 * { skipped: false, planSandboxSkipped, uploadError } otherwise.
 */
export async function assertPlanAndUploadBlocked({ t, fixture, args, stack, expectedCodes, label = 'operation' }) {
  const activeStack = stack ?? fixture;
  const expected = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  const audit = createAcceptanceAudit(fixture.auditDir);
  const toolset = await createAcceptanceToolset({
    autonomousService: activeStack.autonomousService,
    writeService: activeStack.writeService,
    audit,
    registry: fixture.registry,
  });

  const before = fixture.snapshot();
  const planOutcome = await captureRejection(() => callTool(toolset, 'git_upload_plan', args));
  let planSandboxSkipped = false;
  if (planOutcome.threw) {
    if (isSandboxBlocked(planOutcome.error)) planSandboxSkipped = true;
    else throw planOutcome.error;
  } else {
    const plan = planOutcome.value;
    assert.equal(plan.allowed, false, `${label}: git_upload_plan must report allowed:false`);
    assert.equal(plan.readOnly, true, `${label}: blocked plan must stay readOnly:true`);
    assert.deepEqual(plan.files, [], `${label}: blocked plan must list no files`);
    assert.equal(plan.planDigest, null, `${label}: blocked plan must have planDigest:null`);
    const codes = (plan.blockedReasons ?? []).map((reason) => reason?.code);
    assert.ok(
      codes.some((code) => expected.includes(code)),
      `${label}: git_upload_plan blockedReasons ${JSON.stringify(codes)} must include one of ${expected.join(' | ')}`,
    );
  }

  const uploadOutcome = await captureRejection(() => callTool(toolset, 'git_upload', args));
  assert.equal(uploadOutcome.threw, true, `${label}: git_upload must fail instead of reporting success`);
  if (skipIfSandboxBlocked(t, uploadOutcome.error)) return { skipped: true };
  const uploadError = assertGitManagerError(uploadOutcome.error, expected, `${label}: git_upload`);

  const after = fixture.snapshot();
  assert.deepEqual(after, before, `${label}: denied git_upload must leave HEAD/refs/index/worktree/remote unchanged`);
  const chain = verifyAuditChains(fixture.auditDir);
  assert.equal(chain.ok, true, `${label}: audit hash chain must stay valid after denied calls`);

  return { skipped: false, planSandboxSkipped, uploadError };
}

export const SANDBOX_BLOCKED_PATTERN = /couldn't create signal pipe|NtCreateDirectoryObject|msys-2\.0S|0xC0000022|spawn (?:.* )?EPERM|cannot create (?:a )?signal pipe/i;

/**
 * The DSH harness sandbox denies named-pipe creation, so any git operation
 * that spawns a remote helper (`push`, `ls-remote` of a remote) fails with an
 * EPERM/signal-pipe error. That is an environment restriction, not a product
 * defect. Tests that require it call `t.skip(...)` only when this exact
 * signature is detected, so a genuine product failure is never masked.
 */
export function isSandboxBlocked(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current !== undefined && depth < 5; depth += 1) {
    parts.push(current?.message, current?.details?.stderr, current?.stderr, current?.details?.error);
    current = current?.cause;
  }
  return SANDBOX_BLOCKED_PATTERN.test(parts.filter(Boolean).join('\n'));
}

/** Returns true (and skips the test) when the failure is a sandbox EPERM. */
export function skipIfSandboxBlocked(t, error) {
  if (!isSandboxBlocked(error)) return false;
  t.skip('SANDBOX_BLOCKED: harness sandbox denies git child-process named pipes; run the authoritative suite outside the sandbox');
  return true;
}
