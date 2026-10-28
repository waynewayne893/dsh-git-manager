import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseConfigLines,
  parseLsRemote,
  parseRootCommits,
  parseStatusV2,
  parseWorktreeList,
} from '../src/parsers.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

test('parseStatusV2 parses branch and dirty counts from porcelain v2 NUL output', () => {
  const output = [
    `# branch.oid ${SHA}`,
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    `1 .M N... 100644 100644 100644 ${SHA} ${SHA} src/a.ts`,
    `1 M. N... 100644 100644 100644 ${SHA} ${SHA} src/b.ts`,
    `2 R. N... 100644 100644 100644 ${SHA} ${SHA} R100 src/new name.ts`,
    `u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} conflict.ts`,
    '? notes/new file.md',
    '',
  ].join('\0');

  const parsed = parseStatusV2(output);
  assert.equal(parsed.branch.oid, SHA);
  assert.equal(parsed.branch.head, 'main');
  assert.equal(parsed.branch.upstream, 'origin/main');
  assert.equal(parsed.branch.ahead, 2);
  assert.equal(parsed.branch.behind, 1);
  assert.equal(parsed.counts.modified, 2);
  assert.equal(parsed.counts.renamed, 1);
  assert.equal(parsed.counts.staged, 2);
  assert.equal(parsed.counts.unstaged, 1);
  assert.equal(parsed.counts.untracked, 1);
  assert.equal(parsed.counts.conflicted, 1);
  assert.equal(parsed.dirty, true);
  assert.equal(parsed.entries.length, 5);
  assert.ok(parsed.entries.some((entry) => entry.path === 'notes/new file.md'));
  assert.ok(parsed.entries.some((entry) => entry.path === 'src/new name.ts'));
});

test('parseStatusV2 preserves untracked directory markers', () => {
  const parsed = parseStatusV2([
    `# branch.oid ${SHA}`,
    '# branch.head main',
    '? _backup/',
    '? docs/reports/',
    '? 中文 目录/',
    '',
  ].join('\0'));
  assert.equal(parsed.counts.untracked, 3);
  assert.deepEqual(
    parsed.entries.map((entry) => ({ path: entry.path, kind: entry.kind })),
    [
      { path: '_backup/', kind: 'untracked' },
      { path: 'docs/reports/', kind: 'untracked' },
      { path: '中文 目录/', kind: 'untracked' },
    ],
  );
});

test('parseStatusV2 handles a clean tree', () => {
  const parsed = parseStatusV2([
    `# branch.oid ${SHA}`,
    '# branch.head main',
    '',
  ].join('\0'));
  assert.equal(parsed.dirty, false);
  assert.equal(parsed.entries.length, 0);
  assert.equal(parsed.counts.modified, 0);
});

test('parseLsRemote separates heads and tags', () => {
  const output = [
    `${SHA}\trefs/heads/main`,
    `${SHA2}\trefs/heads/feature/x`,
    `${SHA}\trefs/tags/v1`,
    '',
  ].join('\n');
  const parsed = parseLsRemote(output);
  assert.equal(parsed.heads.length, 2);
  assert.equal(parsed.tags.length, 1);
  assert.equal(parsed.headMap.main, SHA);
  assert.equal(parsed.headMap['feature/x'], SHA2);
  assert.equal(parsed.tagMap.v1, SHA);
});

test('parseWorktreeList parses multiple worktrees', () => {
  const output = [
    'worktree C:/repo/main',
    `HEAD ${SHA}`,
    'branch refs/heads/main',
    '',
    'worktree C:/repo/wt',
    `HEAD ${SHA2}`,
    'branch refs/heads/feature/x',
    'locked',
    '',
  ].join('\n');
  const parsed = parseWorktreeList(output);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].path, 'C:/repo/main');
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[1].branch, 'feature/x');
  assert.equal(parsed[1].locked, true);
});

test('parseRootCommits and parseConfigLines are line-oriented', () => {
  assert.deepEqual(parseRootCommits(`${SHA}\n${SHA2}\n`), [SHA, SHA2]);
  assert.deepEqual(parseConfigLines('key value\nother\n'), ['key value', 'other']);
});
