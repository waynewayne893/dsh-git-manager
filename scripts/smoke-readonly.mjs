import os from 'node:os';
import path from 'node:path';
import { DEFAULT_GIT_PATH } from '../src/config.js';
import { createGitRunner } from '../src/git-runner.js';
import { createRepositoryService } from '../src/repository.js';
import { PROJECTS } from '../src/project-registry.js';

const config = {
  timeoutMs: 15000,
  remoteTimeoutMs: 30000,
  maxOutputBytes: 1048576,
  maxDiffBytes: 262144,
};

const runGit = createGitRunner({ gitPath: DEFAULT_GIT_PATH });
const service = createRepositoryService({
  runGit,
  emptyHooksPath: path.win32.join(os.tmpdir(), `dsh-git-manager-smoke-hooks-${process.pid}`),
  config,
});

const summary = [];
for (const project of Object.values(PROJECTS)) {
  for (const workspace of project.workspaces) {
    const inspect = await service.inspect(project, workspace);
    const status = await service.status(project, workspace);
    const branch = await service.branchVerify(project, workspace);
    const remote = await service.remoteVerify(project, workspace);
    const diff = await service.diff(project, workspace, {
      mode: 'unstaged',
      maxBytes: 4096,
    });

    const row = {
      projectId: project.id,
      workspaceId: workspace.id,
      branch: inspect.branch,
      boundBranch: workspace.branch,
      branchMatches: inspect.branchMatches,
      head: inspect.head,
      dirty: status.dirty,
      counts: status.counts,
      remoteSha: remote.remoteSha,
      localRef: remote.localRef,
      inSync: remote.inSync,
      diffBytes: diff.bytes,
      diffTruncated: diff.truncated,
      checks: inspect.checks,
    };
    summary.push(row);
    console.log(`${project.id}/${workspace.id}: ${JSON.stringify(row)}`);
  }
}

const failed = summary.filter((row) => (
  row.branchMatches !== true
  || row.checks.root !== true
  || row.checks.origin !== true
  || row.checks.anchor !== true
  || row.checks.worktreeRegistered !== true
  || row.checks.noLocks !== true
  || row.checks.noInProgress !== true
));

if (failed.length > 0) {
  console.error(`SMOKE_READONLY_FAILED workspaces=${failed.length}`);
  process.exitCode = 1;
} else {
  console.log(`SMOKE_READONLY_OK workspaces=${summary.length}`);
}
