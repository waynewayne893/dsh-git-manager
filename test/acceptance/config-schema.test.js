/**
 * Config schema acceptance (DESIGN section 4) plus pure policy/scanner helper
 * checks. Complements P5/P6 (which cover the runtime defence-in-depth paths).
 *
 * All invalid autonomous configs must throw GitManagerError('INVALID_CONFIG')
 * at plugin load; all valid shapes must load and expose defaults.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadRuntimeConfig } from '../../src/config.js';

const VALID_PROJECTS = {
  'example-site': {
    branches: ['feature/preview'],
    pathPrefixes: ['apps/'],
    maxFiles: 50,
  },
};

test('CONFIG §4 autonomous schema: invalid shapes throw INVALID_CONFIG at load', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-accept-config-invalid-'));
  let counter = 0;
  const raw = (autonomous) => {
    counter += 1;
    return {
      auditDir: path.join(root, `audit-${counter}`),
      approvalDir: path.join(root, `approvals-${counter}`),
      ...(autonomous === undefined ? {} : { autonomous }),
    };
  };
  const assertInvalid = (autonomous, label) => {
    assert.throws(
      () => loadRuntimeConfig(raw(autonomous)),
      (error) => {
        assert.equal(error.name, 'GitManagerError', `${label}: expected GitManagerError, got ${error?.name}`);
        assert.equal(error.code, 'INVALID_CONFIG', `${label}: expected INVALID_CONFIG, got ${error.code}: ${error.message}`);
        return true;
      },
    );
  };
  const project = (extra = {}) => ({ 'example-site': { ...VALID_PROJECTS['example-site'], ...extra } });

  try {
    const invalidCases = [
      ['autonomous not an object', 'enabled'],
      ['unknown autonomous key', { enabled: true, projects: project(), mystery: 1 }],
      ['enabled not boolean', { enabled: 'yes' }],
      ['requireUpstreamInSync not boolean', { enabled: true, requireUpstreamInSync: 1, projects: project() }],
      ['secretScan not boolean', { enabled: true, secretScan: 'true', projects: project() }],
      ['commitTrailer not boolean', { enabled: true, commitTrailer: 0, projects: project() }],
      ['maxTotalBytes below minimum', { enabled: true, maxTotalBytes: 1023, projects: project() }],
      ['maxTotalBytes above maximum', { enabled: true, maxTotalBytes: 104857601, projects: project() }],
      ['maxTotalBytes non-integer', { enabled: true, maxTotalBytes: 1.5, projects: project() }],
      ['maxTotalBytes string', { enabled: true, maxTotalBytes: '1048576', projects: project() }],
      ['projects unknown id', { enabled: true, projects: { 'not-a-registered-project': { branches: ['feature/x'] } } }],
      ['projects example-paper rejected', { enabled: true, projects: { 'example-paper': { branches: ['feature/x'] } } }],
      ['projects example-paper rejected even when disabled', { enabled: false, projects: { 'example-paper': { branches: ['feature/x'] } } }],
      ['branches missing', { enabled: true, projects: { 'example-site': {} } }],
      ['branches empty', { enabled: true, projects: project({ branches: [] }) }],
      ['branches duplicate', { enabled: true, projects: project({ branches: ['feature/a', 'feature/a'] }) }],
      ['branches with space', { enabled: true, projects: project({ branches: ['feature/ bad'] }) }],
      ['branches leading slash', { enabled: true, projects: project({ branches: ['/feature/a'] }) }],
      ['branches trailing slash', { enabled: true, projects: project({ branches: ['feature/a/'] }) }],
      ['branches double slash', { enabled: true, projects: project({ branches: ['a//b'] }) }],
      ['branches dotdot', { enabled: true, projects: project({ branches: ['a..b'] }) }],
      ['branches .lock suffix', { enabled: true, projects: project({ branches: ['feature/a.lock'] }) }],
      ['branches non-string', { enabled: true, projects: project({ branches: [123] }) }],
      ['pathPrefixes empty', { enabled: true, projects: project({ pathPrefixes: [] }) }],
      ['pathPrefixes absolute', { enabled: true, projects: project({ pathPrefixes: ['/absolute'] }) }],
      ['pathPrefixes windows absolute', { enabled: true, projects: project({ pathPrefixes: ['C:/absolute'] }) }],
      ['pathPrefixes dotdot segment', { enabled: true, projects: project({ pathPrefixes: ['apps/../etc'] }) }],
      ['pathPrefixes .git segment', { enabled: true, projects: project({ pathPrefixes: ['.git/config'] }) }],
      ['pathPrefixes control char', { enabled: true, projects: project({ pathPrefixes: ['apps/\u0001'] }) }],
      ['pathPrefixes NUL', { enabled: true, projects: project({ pathPrefixes: ['apps/\u0000x'] }) }],
      ['pathPrefixes non-string', { enabled: true, projects: project({ pathPrefixes: [123] }) }],
      ['maxFiles zero', { enabled: true, projects: project({ maxFiles: 0 }) }],
      ['maxFiles too large', { enabled: true, projects: project({ maxFiles: 101 }) }],
      ['maxFiles non-integer', { enabled: true, projects: project({ maxFiles: 1.5 }) }],
      ['maxFiles string', { enabled: true, projects: project({ maxFiles: '50' }) }],
    ];
    for (const [label, autonomous] of invalidCases) assertInvalid(autonomous, label);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CONFIG §4 autonomous schema: valid shapes load with documented defaults/normalization', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-accept-config-valid-'));
  let counter = 0;
  const raw = (autonomous) => ({
    auditDir: path.join(root, `audit-${counter += 1}`),
    approvalDir: path.join(root, `approvals-${counter}`),
    ...(autonomous === undefined ? {} : { autonomous }),
  });
  try {
    // absent block => disabled default
    const withoutAutonomous = loadRuntimeConfig(raw(undefined));
    assert.equal(withoutAutonomous.autonomous?.enabled ?? false, false);

    // explicit disabled block without projects is valid (installed config may opt out)
    const explicitlyDisabled = loadRuntimeConfig(raw({ enabled: false }));
    assert.equal(explicitlyDisabled.autonomous.enabled, false);

    // minimal enabled block
    const enabled = loadRuntimeConfig(raw({ enabled: true, projects: VALID_PROJECTS }));
    assert.equal(enabled.autonomous.enabled, true);
    assert.equal(enabled.autonomous.requireUpstreamInSync, true);
    assert.equal(enabled.autonomous.secretScan, true);
    assert.equal(enabled.autonomous.commitTrailer, true);
    assert.equal(enabled.autonomous.maxTotalBytes, 26214400);
    const configured = enabled.autonomous.projects['example-site'];
    assert.deepEqual(configured.branches, ['feature/preview']);
    assert.equal(configured.maxFiles, 50);
    assert.ok(Number.isInteger(configured.maxFiles));

    // defaults for optional project limits
    const minimalProject = loadRuntimeConfig(raw({
      enabled: true,
      projects: { 'example-site': { branches: ['feature/preview'] } },
    }));
    assert.deepEqual(minimalProject.autonomous.projects['example-site'].branches, ['feature/preview']);
    assert.ok(Number.isInteger(minimalProject.autonomous.projects['example-site'].maxFiles));

    // boundaries accepted
    const boundary = loadRuntimeConfig(raw({
      enabled: true,
      maxTotalBytes: 1024,
      projects: { 'example-site': { branches: ['feature/preview'], maxFiles: 1 } },
    }));
    assert.equal(boundary.autonomous.maxTotalBytes, 1024);
    assert.equal(boundary.autonomous.projects['example-site'].maxFiles, 1);
    const upper = loadRuntimeConfig(raw({
      enabled: true,
      maxTotalBytes: 104857600,
      projects: { 'example-site': { branches: ['feature/preview'], maxFiles: 100 } },
    }));
    assert.equal(upper.autonomous.maxTotalBytes, 104857600);
    assert.equal(upper.autonomous.projects['example-site'].maxFiles, 100);

    // pathPrefixes normalization: backslashes become '/', trailing slash kept
    const normalized = loadRuntimeConfig(raw({
      enabled: true,
      projects: {
        'example-site': { branches: ['feature/preview'], pathPrefixes: ['apps\\ui\\', 'docs\\reports'] },
      },
    }));
    const prefixes = normalized.autonomous.projects['example-site'].pathPrefixes;
    assert.deepEqual(prefixes, ['apps/ui/', 'docs/reports'], 'pathPrefixes must normalize backslashes to "/"');
    assert.ok(prefixes.every((prefix) => !prefix.includes('\\')));

    // validateAutonomousConfig is exported and returns a frozen normalized block
    const policyModule = await import('../../src/autonomous-policy.js');
    assert.equal(typeof policyModule.validateAutonomousConfig, 'function', 'autonomous-policy.js must export validateAutonomousConfig');
    const normalizedBlock = policyModule.validateAutonomousConfig({ enabled: true, projects: VALID_PROJECTS });
    assert.ok(Object.isFrozen(normalizedBlock), 'validateAutonomousConfig must return a frozen object');
    assert.equal(normalizedBlock.enabled, true);
    assert.equal(normalizedBlock.requireUpstreamInSync, true);
    assert.equal(normalizedBlock.projects['example-site'].branches[0], 'feature/preview');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CONFIG §5 path-prefix matcher helpers behave per contract', async () => {
  const policy = await import('../../src/autonomous-policy.js');
  assert.equal(typeof policy.pathMatchesPrefix, 'function');
  assert.equal(typeof policy.matchedPathPrefixes, 'function');
  assert.equal(typeof policy.assertPathPrefixes, 'function');

  assert.equal(policy.pathMatchesPrefix('apps/ui/main.ts', 'apps/'), true);
  assert.equal(policy.pathMatchesPrefix('apps/ui/main.ts', 'apps'), true);
  assert.equal(policy.pathMatchesPrefix('apps/ui/main.ts', 'docs/'), false);
  assert.equal(policy.pathMatchesPrefix('APPS/ui/main.ts', 'apps/'), true, 'prefix matching must be case-insensitive');

  const matched = policy.matchedPathPrefixes(
    ['apps/ui/a.ts', 'docs/reports/r.md', 'other/x.txt'],
    ['docs/reports/', 'apps/', 'tests/'],
  );
  assert.deepEqual(matched, ['docs/reports/', 'apps/'], 'matchedPathPrefixes must preserve configured order');

  assert.throws(
    () => policy.assertPathPrefixes(['other/x.txt'], ['apps/']),
    (error) => error.name === 'GitManagerError' && error.code === 'AUTONOMOUS_PATH_NOT_ALLOWED',
  );
  assert.deepEqual(policy.assertPathPrefixes(['apps/ui/a.ts', 'docs/reports/r.md'], ['apps/', 'docs/reports/']), ['apps/', 'docs/reports/']);
});

test('CONFIG §7 secret scanner detects all documented high-confidence patterns without echoing content', async () => {
  const { scanSecretContent } = await import('../../src/autonomous-policy.js');
  assert.equal(typeof scanSecretContent, 'function');

  const samples = [
    '-----BEGIN PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'.slice(0, 36)}`,
    `github_pat_${'a'.repeat(30)}`,
    `AKIA${'ABCDEFGHIJKLMNOP'}`,
    `AIza${'a'.repeat(35)}`,
    'xoxb-1234567890-abcdefghij',
  ];
  for (const sample of samples) {
    const result = scanSecretContent(Buffer.from(`prefix ${sample} suffix\n`));
    assert.notEqual(result, null, `scanner must detect pattern in ${sample.slice(0, 24)}...`);
    assert.equal(typeof result.pattern, 'string');
    assert.equal(JSON.stringify(result).includes(sample), false, 'scanner result must not echo the secret content');
  }

  const cleanSamples = [
    'const answer = 42;\n',
    'AKIA-short',
    `ghp_${'a'.repeat(10)}`,
    'github_pat_short',
    'xoxb-',
  ];
  for (const clean of cleanSamples) {
    assert.equal(scanSecretContent(clean), null, `clean content must pass the scanner: ${clean}`);
  }
});
