import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PROJECTS,
  PROJECT_IDS,
  getProject,
  listProjectSummaries,
  resolveWorkspace,
} from '../src/project-registry.js';
import { isPathInside } from '../src/policy.js';

test('registry contains exactly the four audited repository groups', () => {
  assert.deepEqual(PROJECT_IDS, [
    'example-site',
    'example-app',
    'example-model',
    'example-paper',
  ]);
});

test('every project is read-only and has a 40-character anchor', () => {
  for (const id of PROJECT_IDS) {
    const project = PROJECTS[id];
    assert.equal(project.writePolicy, 'none');
    assert.match(project.anchorCommit, /^[0-9a-f]{40}$/);
    assert.ok(project.origin.startsWith('https://github.com/'));
    assert.ok(project.workspaces.length >= 1);
  }
});

test('example-site has two worktrees bound to different branches under one group', () => {
  const project = PROJECTS['example-site'];
  assert.equal(project.repositoryGroup, 'example-site');
  assert.equal(project.workspaces.length, 2);
  assert.equal(project.freeze, true);
  const main = project.workspaces.find((workspace) => workspace.id === 'main');
  const preview = project.workspaces.find((workspace) => workspace.id === 'preview');
  assert.equal(main.branch, 'main');
  assert.equal(preview.branch, 'feature/preview');
  assert.equal(main.root.toLowerCase(), project.commonRoot.toLowerCase());
  assert.notEqual(main.root.toLowerCase(), preview.root.toLowerCase());
});

test('resolveWorkspace requires workspaceId for multi-worktree projects', () => {
  assert.throws(
    () => resolveWorkspace('example-site'),
    (error) => error.code === 'WORKSPACE_REQUIRED',
  );
  const { project, workspace } = resolveWorkspace('example-site', 'preview');
  assert.equal(project.id, 'example-site');
  assert.equal(workspace.branch, 'feature/preview');
});

test('single-worktree projects accept an omitted workspaceId', () => {
  const { workspace } = resolveWorkspace('example-app');
  assert.equal(workspace.id, 'main');
  assert.equal(workspace.branch, 'main');
});

test('unknown project and workspace ids fail closed', () => {
  assert.throws(() => getProject('missing'), (error) => error.code === 'UNKNOWN_PROJECT');
  assert.throws(
    () => resolveWorkspace('example-site', 'missing'),
    (error) => error.code === 'UNKNOWN_WORKSPACE',
  );
});

test('source directory is outside every registered repository root', () => {
  const sourceRoot = path.resolve(fileURLToPath(import.meta.url), '../..');
  for (const id of PROJECT_IDS) {
    for (const workspace of PROJECTS[id].workspaces) {
      assert.equal(isPathInside(workspace.root, sourceRoot), false);
    }
  }
});

test('listProjectSummaries is serializable and reports no writable policy', () => {
  const summaries = listProjectSummaries();
  assert.equal(summaries.length, 4);
  assert.doesNotThrow(() => JSON.stringify(summaries));
  for (const summary of summaries) {
    assert.equal(summary.writePolicy, 'none');
    assert.ok(summary.workspaces.length >= 1);
  }
});
