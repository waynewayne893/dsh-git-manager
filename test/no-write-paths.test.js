import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { READ_ONLY_SUBCOMMANDS } from '../src/git-commands.js';
import { PROJECTS } from '../src/project-registry.js';
import { createTools } from '../src/tools.js';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const sourceDir = path.join(root, 'src');
const forbiddenCommands = new Set([
  'add',
  'commit',
  'push',
  'reset',
  'clean',
  'checkout',
  'switch',
  'fetch',
  'pull',
  'stash',
  'merge',
  'rebase',
  'tag',
  'gc',
  'prune',
  'submodule',
]);

function listSourceFiles() {
  return fs.readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.join(sourceDir, entry.name));
}

test('only read-only Git subcommands are declared', () => {
  assert.deepEqual([...READ_ONLY_SUBCOMMANDS].sort(), [
    'config',
    'diff',
    'ls-remote',
    'merge-base',
    'rev-list',
    'rev-parse',
    'show-ref',
    'status',
    'version',
    'worktree',
  ].sort());
  for (const command of READ_ONLY_SUBCOMMANDS) {
    assert.equal(forbiddenCommands.has(command), false, `forbidden subcommand: ${command}`);
  }
  assert.equal(forbiddenCommands.has('commit'), true);
});

test('source has no shell execution or synchronous process helpers', () => {
  for (const file of listSourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /shell\s*:\s*true/, `${file} enables a shell`);
    assert.doesNotMatch(text, /\bexecSync\b/, `${file} uses execSync`);
    assert.doesNotMatch(text, /\bspawnSync\b/, `${file} uses spawnSync`);
    assert.doesNotMatch(text, /\bexecFileSync\b/, `${file} uses execFileSync`);
    assert.doesNotMatch(text, /\bchild_process\.exec\b/, `${file} uses child_process.exec`);
  }
});

test('tool surface has no write-named tool', () => {
  const tools = createTools({
    config: { maxDiffBytes: 1024 },
    repository: {},
    audit: { append: async () => {} },
  });
  assert.equal(tools.length, 8);
  for (const tool of tools) {
    assert.doesNotMatch(tool.name, /commit|push|reset|clean|fetch|pull/i);
  }
});

test('every registered project is read-only', () => {
  for (const project of Object.values(PROJECTS)) {
    assert.equal(project.writePolicy, 'none');
    assert.equal(project.workspaces.every((workspace) => typeof workspace.branch === 'string'), true);
  }
});

test('manifest has no dependencies and the patch is disabled by default', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /enabled:\s*false/);
});

test('framework-level defineTool validation exception is documented', () => {
  const api = fs.readFileSync(path.join(root, 'docs', 'API.md'), 'utf8');
  const security = fs.readFileSync(path.join(root, 'docs', 'SECURITY.md'), 'utf8');
  assert.match(api, /Explicit exception/);
  assert.match(api, /defineTool/);
  assert.match(security, /Documented exception/);
  assert.match(security, /defineTool/);
});

test('proposal source has no untracked content-read API', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'proposal.js'), 'utf8');
  assert.doesNotMatch(source, /fs\.(?:readFile|readFileSync|open|openSync|read|readSync|readlink)\s*\(/);
  assert.doesNotMatch(source, /fs\.promises\.(?:open|readFile|read|readlink|createReadStream)\s*\(/);
  assert.match(source, /fs\.promises\.lstat\s*\(/);
});

test('write service is confined to add/commit/read-tree and safe push', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'write-service.js'), 'utf8');
  for (const command of ["'add'", "'commit'", "'read-tree'", "'push'"]) {
    assert.ok(source.includes(command), `missing controlled write command ${command}`);
  }
  assert.doesNotMatch(source, /--force\b|--tags\b|--delete\b|--mirror\b/);
  assert.match(source, /--no-follow-tags/);
  assert.match(source, /GIT_INDEX_FILE/);
});
