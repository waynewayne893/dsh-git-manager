/**
 * P15 - malformed arguments: message too long/empty, path traversal, absolute
 *       paths, `.git` paths, duplicate paths, unchanged paths.
 * Expected: INVALID_ARGUMENT / path errors, never a commit, and plan() throws
 * for malformed arguments instead of converting them to blockedReasons.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { captureRejection, makeAcceptanceFixture } from './support/fixture.js';

test('P15 malformed message/path arguments are rejected with no commit', async (t) => {
  const fixture = await makeAcceptanceFixture();
  try {
    fixture.write('apps/app.txt', 'app v2 - P15 malformed args\n');
    const before = fixture.snapshot();
    const cases = [
      { label: 'message too long', args: { paths: ['apps/app.txt'], message: 'x'.repeat(3000) }, codes: ['INVALID_ARGUMENT'] },
      { label: 'empty message', args: { paths: ['apps/app.txt'], message: '   ' }, codes: ['INVALID_ARGUMENT'] },
      { label: 'empty path list', args: { paths: [], message: 'chore: empty paths' }, codes: ['INVALID_ARGUMENT'] },
      { label: 'path traversal', args: { paths: ['../escape.txt'], message: 'chore: traversal' }, codes: ['INVALID_PATH', 'INVALID_ARGUMENT'] },
      { label: 'posix absolute path', args: { paths: ['/etc/passwd'], message: 'chore: absolute' }, codes: ['INVALID_PATH', 'INVALID_ARGUMENT'] },
      { label: 'windows absolute path', args: { paths: ['C:/Windows/win.ini'], message: 'chore: absolute' }, codes: ['INVALID_PATH', 'INVALID_ARGUMENT'] },
      { label: '.git path', args: { paths: ['.git/config'], message: 'chore: dotgit' }, codes: ['INVALID_PATH', 'INVALID_ARGUMENT'] },
      { label: 'duplicate paths', args: { paths: ['apps/app.txt', 'apps/app.txt'], message: 'chore: duplication' }, codes: ['INVALID_ARGUMENT'] },
      { label: 'unchanged tracked path', args: { paths: ['apps/clean.txt'], message: 'chore: unchanged' }, codes: ['FILE_NOT_CHANGED'] },
      { label: 'non-existent path', args: { paths: ['apps/does-not-exist.txt'], message: 'chore: missing' }, codes: ['FILE_NOT_CHANGED', 'FILE_NOT_FOUND'] },
    ];

    for (const item of cases) {
      const outcome = await captureRejection(() => fixture.autonomousService.upload({
        project: fixture.project,
        workspace: fixture.workspace,
        ...item.args,
      }));
      assert.equal(outcome.threw, true, `P15 ${item.label}: git_upload must throw`);
      assert.equal(outcome.error.name, 'GitManagerError', `P15 ${item.label}: expected GitManagerError`);
      assert.ok(
        item.codes.includes(outcome.error.code),
        `P15 ${item.label}: expected ${item.codes.join(' | ')}, got ${outcome.error.code}: ${outcome.error.message}`,
      );
      assert.equal(fixture.head(), before.head, `P15 ${item.label}: no commit may be created`);
      assert.equal(fixture.remoteSha(), before.remoteSha, `P15 ${item.label}: remote must stay unchanged`);
    }

    // plan() must THROW for malformed arguments (contract 6.1: only BLOCKING_CODES
    // are converted to blockedReasons; INVALID_ARGUMENT / INVALID_PATH throw).
    for (const item of cases.slice(0, 7)) {
      const outcome = await captureRejection(() => fixture.autonomousService.plan({
        project: fixture.project,
        workspace: fixture.workspace,
        ...item.args,
      }));
      assert.equal(outcome.threw, true, `P15 plan ${item.label}: plan must throw for malformed arguments`);
      assert.ok(
        ['INVALID_ARGUMENT', 'INVALID_PATH'].includes(outcome.error.code),
        `P15 plan ${item.label}: expected INVALID_ARGUMENT/INVALID_PATH, got ${outcome.error.code}`,
      );
    }

    assert.deepEqual(fixture.snapshot(), before, 'P15: malformed calls must leave the repository untouched');
    assert.equal(fixture.read('apps/app.txt'), 'app v2 - P15 malformed args\n');
  } finally {
    fixture.cleanup();
  }
});
