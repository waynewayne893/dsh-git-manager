import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AuditLog, redactText, stableStringify } from '../src/audit.js';
import { makeTempDir, removeTempDir } from './helpers.js';

test('audit log appends a verifiable hash chain and redacts sensitive values', async () => {
  const dir = makeTempDir('dsh-git-manager-audit-test-');
  try {
    const audit = new AuditLog({ dir });
    const first = await audit.append('example-site', {
      tool: 'git_status',
      decision: 'allowed',
      token: `ghp_${'x'.repeat(30)}`,
      url: 'https://user:password@example.com/repo',
    });
    const second = await audit.append('example-site', {
      tool: 'git_diff',
      decision: 'allowed',
      bytes: 12,
    });

    assert.equal(first.seq, 1);
    assert.equal(first.prevHash, '0'.repeat(64));
    assert.equal(second.seq, 2);
    assert.equal(second.prevHash, first.hash);
    assert.equal(first.token, '[REDACTED]');
    assert.match(first.url, /\[REDACTED\]@example\.com/);
    assert.doesNotMatch(JSON.stringify(first), /ghp_/);
    assert.doesNotMatch(JSON.stringify(first), /password/);

    const query = await audit.query({ projectId: 'example-site' });
    assert.equal(query.chainOk, true);
    assert.equal(query.entries.length, 2);
    assert.equal(query.entries[1].tool, 'git_diff');
  } finally {
    removeTempDir(dir);
  }
});

test('audit query detects tampering in a stored record', async () => {
  const dir = makeTempDir('dsh-git-manager-audit-tamper-');
  try {
    const audit = new AuditLog({ dir });
    await audit.append('example-app', { tool: 'git_status', decision: 'allowed' });
    const file = path.join(dir, 'example-app', `${new Date().toISOString().slice(0, 7)}.jsonl`);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('"allowed"', '"denied"'), 'utf8');

    const query = await audit.query({ projectId: 'example-app' });
    assert.equal(query.chainOk, false);
    assert.equal(query.brokenAt.length, 1);
    assert.equal(query.brokenAt[0].seq, 1);
  } finally {
    removeTempDir(dir);
  }
});

test('audit query supports limit, project filtering and missing directories', async () => {
  const dir = makeTempDir('dsh-git-manager-audit-query-');
  try {
    const audit = new AuditLog({ dir });
    await audit.append('p1', { tool: 'git_status', decision: 'allowed' });
    await audit.append('p1', { tool: 'git_diff', decision: 'allowed' });
    await audit.append('p2', { tool: 'git_branch_verify', decision: 'allowed' });

    const p1 = await audit.query({ projectId: 'p1', limit: 1 });
    assert.equal(p1.entries.length, 1);
    assert.equal(p1.entries[0].tool, 'git_diff');
    assert.equal(p1.totalMatched, 2);

    const all = await audit.query({ limit: 10 });
    assert.equal(all.entries.length, 3);

    const missing = await audit.query({ projectId: 'missing' });
    assert.equal(missing.entries.length, 0);
    assert.equal(missing.chainOk, true);
  } finally {
    removeTempDir(dir);
  }
});

test('redactText and stableStringify are deterministic', () => {
  assert.match(redactText('Authorization: Bearer abc.def'), /\[REDACTED\]/);
  assert.match(redactText('https://u:p@example.com/x'), /https:\/\/\[REDACTED\]@example\.com/);
  assert.equal(stableStringify({ b: 2, a: 1 }), stableStringify({ a: 1, b: 2 }));
  assert.equal(stableStringify({ a: 1, b: 2 }), '{"a":1,"b":2}');
});
