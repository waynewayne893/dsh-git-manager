#!/usr/bin/env node
// v2.1.0 release packager — pure Node ESM, no third-party dependencies.
//
// What it does:
//   1. validates package.json identity, private flag, `files` coverage and no runtime deps;
//   2. checks that the v2.1 autonomous sources exist in src/;
//   3. runs `node --test` (unless --skip-tests) so a release cannot be packed from a red tree;
//   4. calls `npm pack` into releases/ (with an isolated npm cache so a confined sandbox can
//      still write it);
//   5. prints the tarball path, size, SHA-256 and an inventory of the files inside the tarball;
//   6. writes releases/RELEASE_MANIFEST_<version>.json with the same evidence.
//
// Usage:
//   node scripts/package-release.mjs
//   node scripts/package-release.mjs --skip-tests
//   node scripts/package-release.mjs --dry-run
//   node scripts/package-release.mjs --test-isolation=none   # sandbox without child-process pipes
//   node scripts/package-release.mjs --expect-version 2.1.0
//   node scripts/package-release.mjs --help
//
// Exit code 0 only when validation + tests (unless skipped) + pack + tarball inspection succeed.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASES_DIR = path.join(ROOT, 'releases');

const PACKAGE_NAME = '@local/dsh-git-manager';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// `files` patterns that must be present in package.json (or a broadened equivalent).
const REQUIRED_FILE_PATTERNS = [
  'src/**/*.js',
  'docs/**/*.md',
  'cordis.patch.yml',
  'locale/*.json',
  'icon.svg',
  'README.md',
];

// Files that must exist on disk and be shipped in the tarball.
const REQUIRED_SOURCE_FILES = [
  'index.js',
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'QUICK_START.md',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'docs/API.md',
  'docs/AUTONOMOUS_UPLOAD.md',
  'src/autonomous-policy.js',
  'src/autonomous-service.js',
  'src/autonomous-tools.js',
];

const REQUIRED_TARBALL_FILES = [
  'index.js',
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'QUICK_START.md',
  'docs/API.md',
  'docs/AUTONOMOUS_UPLOAD.md',
  'src/autonomous-policy.js',
  'src/autonomous-service.js',
  'src/autonomous-tools.js',
];

const HELP = `v2.1 release packager (pure Node, no dependencies)

Usage: node scripts/package-release.mjs [options]

Options:
  --skip-tests             do not run \`node --test\` before packing
  --dry-run                validate only; no tests, no npm pack, no manifest
  --test-isolation=none    pass --test-isolation=none to the test runner
                           (needed when the sandbox blocks child-process pipes)
  --expect-version <sem>   fail unless package.json version equals <sem>
  -h, --help               show this help

Always: reads package.json from ${ROOT}, packs into ${RELEASES_DIR},
prints tarball path / bytes / SHA-256 / file inventory, and writes
releases/RELEASE_MANIFEST_<version>.json.`;

function log(message) {
  console.log(message);
}

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {
    skipTests: false,
    dryRun: false,
    testIsolationNone: false,
    expectVersion: null,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--skip-tests') options.skipTests = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--test-isolation=none') options.testIsolationNone = true;
    else if (arg === '--expect-version') {
      const value = argv[index + 1];
      if (!value || value.startsWith('-')) fail('--expect-version requires a value');
      options.expectVersion = value;
      index += 1;
    } else if (arg === '-h' || arg === '--help') options.help = true;
    else fail(`unknown argument: ${arg} (use --help)`);
  }
  return options;
}

function readPackageJson() {
  const file = path.join(ROOT, 'package.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read package.json at ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`package.json is not valid JSON: ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function validatePackage(pkg, options) {
  log('[validate] package.json');
  assert(pkg && typeof pkg === 'object' && !Array.isArray(pkg), 'package.json must contain an object');
  assert(pkg.name === PACKAGE_NAME, `package name must be ${PACKAGE_NAME}, got ${JSON.stringify(pkg.name)}`);
  assert(typeof pkg.version === 'string' && SEMVER.test(pkg.version), `package version must be semver, got ${JSON.stringify(pkg.version)}`);
  if (options.expectVersion !== null) {
    assert(pkg.version === options.expectVersion, `expected version ${options.expectVersion}, package.json has ${pkg.version}`);
  }
  assert(pkg.private === true, 'package.json must stay private: true');
  assert(pkg.type === 'module', 'package.json must declare type: module');
  assert(pkg.exports && pkg.exports['.'] === './index.js', 'package.json exports["."] must be ./index.js');
  assert(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml',
    'package.json must declare dsh.bundle.patch = ./cordis.patch.yml');
  assert(Array.isArray(pkg.files), 'package.json must declare a files array');
  for (const pattern of REQUIRED_FILE_PATTERNS) {
    assert(pkg.files.includes(pattern), `package.json files is missing required pattern: ${pattern}`);
  }
  const dependencyKeys = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies'];
  for (const key of dependencyKeys) {
    const value = pkg[key];
    if (value === undefined) continue;
    const empty = Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0;
    assert(empty, `package.json must not declare ${key}`);
  }
  assert(pkg.engines && typeof pkg.engines.node === 'string', 'package.json must declare engines.node');
  log(`[validate] name=${pkg.name} version=${pkg.version} private=${pkg.private} files=${pkg.files.length} patterns`);

  if (typeof pkg.scripts?.prepack === 'string' || typeof pkg.scripts?.prepare === 'string') {
    log('[validate] note: package.json has a pack lifecycle script; npm pack may run it');
  }
}

function validateSources() {
  log('[validate] source layout');
  const missing = [];
  for (const relative of REQUIRED_SOURCE_FILES) {
    const absolute = path.join(ROOT, relative);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      missing.push(relative);
      continue;
    }
    assert(stat.isFile(), `${relative} must be a regular file`);
    assert(stat.size > 0, `${relative} must not be empty`);
  }
  if (missing.length > 0) {
    fail(`missing required files:\n  - ${missing.join('\n  - ')}`);
  }

  const srcDir = path.join(ROOT, 'src');
  const srcFiles = fs.readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name);
  assert(srcFiles.length > 0, 'src/ must contain .js files');
  const autonomous = srcFiles.filter((name) => name.startsWith('autonomous-'));
  assert(autonomous.length >= 3, `src/ must contain the v2.1 autonomous sources, found: ${autonomous.join(', ') || '(none)'}`);
  for (const name of ['autonomous-policy.js', 'autonomous-service.js', 'autonomous-tools.js']) {
    assert(autonomous.includes(name), `src/${name} is missing`);
  }
  log(`[validate] src=${srcFiles.length} js files, autonomous=${autonomous.sort().join(', ')}`);
}

function runTests(options) {
  if (options.skipTests) {
    log('[tests] skipped (--skip-tests)');
    return 'skipped';
  }
  const args = ['--test'];
  if (options.testIsolationNone) args.push('--test-isolation=none');
  log(`[tests] ${process.execPath} ${args.join(' ')}  (cwd=${ROOT})`);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env },
  });
  if (result.error) {
    fail(`could not start \`node --test\`: ${result.error.message}\n`
      + 'If this mentions EPERM/pipe/spawn, the sandbox forbids child processes with piped stdio. '
      + 'Run the tests in a wider sandbox, or package with --skip-tests after the suite has been run elsewhere.');
  }
  if (result.status !== 0) {
    fail(`\`node --test\` failed with exit code ${result.status}. `
      + 'A release must not be packed from a red test run. '
      + 'If the output mentions EPERM/spawn, rerun in a wider sandbox or use --skip-tests for packaging only.');
  }
  log('[tests] passed');
  return 'passed';
}

function resolveNpmCli() {
  if (typeof process.env.npm_execpath === 'string' && fs.existsSync(process.env.npm_execpath)) {
    return { command: process.execPath, prefixArgs: [process.env.npm_execpath], label: process.env.npm_execpath, shell: false };
  }
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate], label: candidate, shell: false };
    }
  }
  log('[pack] npm CLI not found next to the Node binary; falling back to the npm executable on PATH');
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefixArgs: [], label: 'npm (PATH)', shell: process.platform === 'win32' };
}

function tarballName(pkg) {
  // npm pack strips the scope marker: `@scope/name` -> `scope-name-<version>.tgz`.
  return `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;
}

function npmEnvironment(cacheDir) {
  return {
    ...process.env,
    // A workspace/OS-tmp npm cache keeps `npm pack` writable inside a confined sandbox.
    npm_config_cache: cacheDir,
    npm_config_loglevel: 'error',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    npm_config_ignore_scripts: 'true',
    npm_config_offline: 'false',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
}

function runNpmPack(pkg) {
  fs.mkdirSync(RELEASES_DIR, { recursive: true });
  const expected = path.join(RELEASES_DIR, tarballName(pkg));
  if (fs.existsSync(expected)) {
    log(`[pack] replacing existing tarball ${path.basename(expected)}`);
    fs.rmSync(expected);
  }

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-package-release-npm-cache-'));
  const npm = resolveNpmCli();
  const args = [...npm.prefixArgs, 'pack', '--pack-destination', RELEASES_DIR];
  log(`[pack] ${npm.command} ${args.join(' ')}  (cwd=${ROOT})`);
  log(`[pack] npm cache: ${cacheDir}`);
  let result;
  try {
    result = spawnSync(npm.command, args, {
      cwd: ROOT,
      stdio: 'inherit',
      env: npmEnvironment(cacheDir),
      shell: npm.shell,
    });
  } finally {
    try {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      log(`[pack] note: could not remove temporary npm cache ${cacheDir}`);
    }
  }
  if (result.error) {
    fail(`could not start npm pack (${npm.label}): ${result.error.message}\n`
      + 'If this mentions EPERM, the sandbox blocks the npm cache/temp writes. '
      + 'Retry in a wider sandbox; do not copy a tarball by hand.');
  }
  if (result.status !== 0) {
    fail(`npm pack failed with exit code ${result.status}. See the npm output above.`);
  }
  if (!fs.existsSync(expected)) {
    const found = fs.existsSync(RELEASES_DIR)
      ? fs.readdirSync(RELEASES_DIR).filter((name) => name.endsWith('.tgz'))
      : [];
    fail(`npm pack did not produce ${expected}. Tarballs present: ${found.join(', ') || '(none)'}`);
  }
  return expected;
}

function readString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  const bounded = end === -1 ? slice : slice.subarray(0, end);
  return bounded.toString('utf8');
}

// Minimal ustar reader: enough to inventory npm pack output (npm tarballs use `package/` prefix
// and regular entries). PAX/GNU extended headers are skipped via their declared size.
function listTarball(tarballPath) {
  const archive = zlib.gunzipSync(fs.readFileSync(tarballPath));
  const entries = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const sizeField = readString(header, 124, 12).trim();
    const size = sizeField === '' ? 0 : Number.parseInt(sizeField, 8);
    if (!Number.isFinite(size) || size < 0) fail(`unreadable tar size for entry ${name}`);
    const typeflag = String.fromCharCode(header[156]);
    const prefix = readString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataOffset = offset + 512;
    const isFile = typeflag === '0' || typeflag === '\u0000' || typeflag === '7';
    if (isFile) {
      entries.push({
        path: fullName.replace(/^package\//, ''),
        size,
        mode: (Number.parseInt(readString(header, 100, 8).trim() || '0', 8) & 0o777),
      });
    }
    offset = dataOffset + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function humanBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function inspectTarball(tarballPath) {
  log('[inspect] tarball');
  const entries = listTarball(tarballPath);
  assert(entries.length > 0, 'tarball contains no regular files');
  const paths = new Set(entries.map((entry) => entry.path));
  const missing = REQUIRED_TARBALL_FILES.filter((required) => !paths.has(required));
  assert(missing.length === 0, `tarball is missing required files:\n  - ${missing.join('\n  - ')}`);
  for (const required of ['src/autonomous-policy.js', 'src/autonomous-service.js', 'src/autonomous-tools.js']) {
    assert(paths.has(required), `tarball is missing ${required}`);
  }
  assert(!entries.some((entry) => entry.path.startsWith('../') || entry.path.includes('/../')),
    'tarball contains a path traversal entry');
  return entries;
}

function printInventory(tarballPath, entries) {
  const size = fs.statSync(tarballPath).size;
  const digest = sha256File(tarballPath);
  log('');
  log('=== release tarball ===');
  log(`path      : ${tarballPath}`);
  log(`bytes     : ${size} (${humanBytes(size)})`);
  log(`sha256    : ${digest}`);
  log(`files     : ${entries.length}`);
  log(`node      : ${process.version}`);
  log('');
  log('--- file inventory ---');
  for (const entry of entries) {
    log(`  ${String(entry.size).padStart(9)}  ${entry.path}`);
  }
  log('--- end inventory ---');
  return { size, digest };
}

function writeManifest(pkg, tarballPath, entries, digest, size, testStatus) {
  const manifest = {
    package: pkg.name,
    version: pkg.version,
    createdAt: new Date().toISOString(),
    tarball: path.basename(tarballPath),
    tarballPath,
    tarballSha256: digest,
    tarballBytes: size,
    entryCount: entries.length,
    files: entries.map((entry) => ({ path: entry.path, size: entry.size })),
    requiredAutonomousSources: ['src/autonomous-policy.js', 'src/autonomous-service.js', 'src/autonomous-tools.js'],
    verification: {
      packageValidation: 'passed',
      tests: testStatus,
      tarballInspection: 'passed',
      node: process.version,
    },
  };
  const manifestPath = path.join(RELEASES_DIR, `RELEASE_MANIFEST_${pkg.version}.json`);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  log('');
  log(`manifest  : ${manifestPath}`);
  return manifestPath;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    log(HELP);
    return;
  }
  log(`=== ${PACKAGE_NAME} release packager ===`);
  log(`package root: ${ROOT}`);

  const pkg = readPackageJson();
  validatePackage(pkg, options);
  validateSources();

  if (options.dryRun) {
    log('');
    log('[dry-run] validation passed; skipping tests, npm pack and manifest write');
    log(`[dry-run] would build ${path.join(RELEASES_DIR, tarballName(pkg))}`);
    return;
  }

  const testStatus = runTests(options);
  const tarballPath = runNpmPack(pkg);
  const entries = inspectTarball(tarballPath);
  const { size, digest } = printInventory(tarballPath, entries);
  writeManifest(pkg, tarballPath, entries, digest, size, testStatus);

  log('');
  log(`PACKAGE_RELEASE_OK version=${pkg.version} tarball=${path.basename(tarballPath)} sha256=${digest} bytes=${size} files=${entries.length}`);
}

try {
  main();
} catch (error) {
  console.error('');
  console.error(`PACKAGE_RELEASE_FAILED: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
}
