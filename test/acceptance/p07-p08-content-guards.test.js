/**
 * P7 - sensitive paths (`.env` and friends) are blocked.
 * P8 - fake private-key / GitHub token content is blocked by the default
 *      secret scanner, with no commit and no secret content echoed back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertPlanAndUploadBlocked,
  makeAcceptanceFixture,
  makeAutonomousBlock,
  sha256Hex,
} from './support/fixture.js';

const CLEAN_PATH_PREFIXES = null; // path prefix filter disabled for the P7 fixture

function findField(value, key, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 5) return undefined;
  if (Object.hasOwn(value, key) && value[key] !== undefined) return value[key];
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') {
      const found = findField(child, key, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

test('P7 .env / sensitive paths -> SENSITIVE_PATH_BLOCKED, no commit', async (t) => {
  const fixture = await makeAcceptanceFixture({
    autonomous: makeAutonomousBlock({
      projectId: 'example-site',
      branch: 'feature/test',
      pathPrefixes: CLEAN_PATH_PREFIXES,
    }),
  });
  try {
    const sensitiveFiles = ['.env', '.env.production'];
    for (const relative of sensitiveFiles) {
      fixture.write(relative, 'APP_ENV=acceptance\nNOT_A_REAL_SECRET=1\n');
    }
    const before = fixture.snapshot();

    for (const relative of sensitiveFiles) {
      const outcome = await assertPlanAndUploadBlocked({
        t,
        fixture,
        args: {
          projectId: fixture.projectId,
          workspaceId: fixture.workspaceId,
          paths: [relative],
          message: `chore: P7 sensitive path ${relative}`,
        },
        expectedCodes: ['SENSITIVE_PATH_BLOCKED'],
        label: `P7 ${relative}`,
      });
      if (outcome.skipped) return;
      assert.equal(outcome.uploadError.code, 'SENSITIVE_PATH_BLOCKED');
    }

    assert.deepEqual(fixture.snapshot(), before, 'P7: sensitive-path denials must not touch the repository');
    for (const relative of sensitiveFiles) {
      assert.match(fixture.porcelain(), new RegExp(relative.replace('.', '\\.')));
    }
  } finally {
    fixture.cleanup();
  }
});

test('P8 fake PEM key + fake ghp token -> SECRET_CONTENT_DETECTED, no commit, no content leak', async (t) => {
  // File names must be path-neutral: a sensitive *name* would be blocked by
  // SENSITIVE_PATH_BLOCKED before the content scanner runs (covered by P7).
  const filePem = 'apps/acceptance-notes.txt';
  const fileToken = 'docs/reports/release-notes.md';
  const pemBodyMarker = 'MIIEowIBAAKCAQEAfAkEfAkEfAkEfAkE';
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    pemBodyMarker,
    '-----END RSA PRIVATE KEY-----',
    '',
  ].join('\n');
  const token = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'.slice(0, 36)}`;
  const tokenFile = `const GITHUB_TOKEN = '${token}';\n`;

  // scanner API itself (contract section 7)
  const policyModule = await import('../../src/autonomous-policy.js');
  assert.equal(typeof policyModule.scanSecretContent, 'function', 'autonomous-policy.js must export scanSecretContent');
  assert.notEqual(policyModule.scanSecretContent(Buffer.from(pem)), null, 'fake PEM must be detected');
  assert.notEqual(policyModule.scanSecretContent(tokenFile), null, 'fake ghp token must be detected');
  assert.equal(policyModule.scanSecretContent('const x = 1;\n'), null, 'clean content must pass the scanner');

  const fixture = await makeAcceptanceFixture();
  try {
    fixture.write(filePem, pem);
    fixture.write(fileToken, tokenFile);
    const before = fixture.snapshot();
    const cases = [
      { path: filePem, content: pem, markers: [pemBodyMarker] },
      { path: fileToken, content: tokenFile, markers: [token] },
    ];

    for (const item of cases) {
      const outcome = await assertPlanAndUploadBlocked({
        t,
        fixture,
        args: {
          projectId: fixture.projectId,
          workspaceId: fixture.workspaceId,
          paths: [item.path],
          message: `chore: P8 secret scan ${item.path}`,
        },
        expectedCodes: ['SECRET_CONTENT_DETECTED'],
        label: `P8 ${item.path}`,
      });
      if (outcome.skipped) return;
      const error = outcome.uploadError;
      assert.equal(error.code, 'SECRET_CONTENT_DETECTED');
      // DESIGN §7: the thrown error carries { path, pattern }. Accept the
      // fields at any reasonable nesting level (details or details.blockedReasons[0]).
      const detailPath = findField(error.details, 'path');
      const detailPattern = findField(error.details, 'pattern');
      assert.equal(detailPath, item.path, 'P8: error details must identify the offending path');
      assert.equal(typeof detailPattern, 'string', 'P8: error details must include a pattern label');
      assert.ok(detailPattern.length > 0 && detailPattern.length < 200);

      const exposed = [
        error.message,
        error.stack ?? '',
        JSON.stringify(error.details ?? {}),
      ].join('\n');
      for (const marker of item.markers) {
        assert.equal(exposed.includes(marker), false, `P8: secret content leaked in the error for ${item.path}`);
      }
      // the matching file was never staged/committed and stays untracked
      assert.equal(fixture.head(), before.head);
      assert.equal(fixture.remoteSha(), before.remoteSha);
      assert.match(fixture.porcelain(), new RegExp(item.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'rejected file must remain untracked in the worktree');
    }

    assert.deepEqual(fixture.snapshot(), before, 'P8: secret-content denials must not touch the repository');
    assert.equal(sha256Hex(pem).length, 64);
  } finally {
    fixture.cleanup();
  }
});
