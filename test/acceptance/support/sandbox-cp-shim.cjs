/**
 * CJS variant of the sandbox compatibility shim (test-only) — see
 * sandbox-cp-shim.mjs for the full rationale.
 *
 * Load with `node --require ./test/acceptance/support/sandbox-cp-shim.cjs ...`
 * so the patch is installed on the CommonJS exports object BEFORE the ESM
 * wrapper for `node:child_process` snapshots its named exports. (Loading the
 * patch through `--import` is too late: the builtin ESM wrapper is created by
 * the patch module's own import and keeps the original bindings.)
 *
 * This file must never be imported by product code or by the acceptance suite
 * itself. It is only used for sandboxed verification runs; the authoritative
 * run is the plain `node --test` outside the sandbox.
 */
'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cp-shim-capture-'));
let counter = 0;

function captureStdio(file, args, options = {}) {
  const id = `${process.pid}-${counter}`;
  counter += 1;
  const outFile = path.join(captureDir, `${id}.out`);
  const errFile = path.join(captureDir, `${id}.err`);
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  const spawnOptions = {
    ...options,
    stdio: ['ignore', outFd, errFd],
    encoding: undefined,
    maxBuffer: undefined,
    signal: undefined,
    windowsHide: true,
  };
  let result;
  try {
    result = childProcess.spawnSync(file, args, spawnOptions);
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdoutText = fs.readFileSync(outFile, 'utf8');
  const stderrText = fs.readFileSync(errFile, 'utf8');
  fs.rmSync(outFile, { force: true });
  fs.rmSync(errFile, { force: true });
  const encoding = options.encoding;
  const asValue = (text) => (encoding && encoding !== 'buffer' ? text : Buffer.from(text));
  return {
    pid: result.pid,
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdoutText,
    stderrText,
    stdout: asValue(stdoutText),
    stderr: asValue(stderrText),
  };
}

function makeError(file, args, captured) {
  const detail = captured.error ? captured.error.message : captured.stderrText;
  const error = new Error(`Command failed: ${file} ${args.join(' ')}\n${detail}`);
  error.code = captured.error?.code ?? captured.status ?? 1;
  error.status = captured.status;
  error.signal = captured.signal;
  error.stdout = captured.stdout;
  error.stderr = captured.stderr;
  error.cmd = `${file} ${args.join(' ')}`;
  return error;
}

function execFileSyncShim(file, args = [], options = {}) {
  if (options.stdio === 'inherit' || options.stdio === 'ignore') {
    return childProcess.spawnSync(file, args, { ...options, windowsHide: true }).status === 0
      ? undefined
      : (() => { throw new Error(`Command failed: ${file} ${args.join(' ')}`); })();
  }
  const captured = captureStdio(file, args, options);
  if (captured.error || captured.status !== 0) throw makeError(file, args, captured);
  return captured.stdout;
}

function execFileShim(file, args = [], options = {}, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  let captured;
  try {
    captured = captureStdio(file, args, options);
  } catch (syncError) {
    queueMicrotask(() => callback(syncError, '', ''));
    return {};
  }
  queueMicrotask(() => {
    if (captured.error || captured.status !== 0) callback(makeError(file, args, captured), captured.stdout, captured.stderr);
    else callback(null, captured.stdout, captured.stderr);
  });
  return { pid: captured.pid };
}

const originalSpawnSync = childProcess.spawnSync;
childProcess.execFileSync = execFileSyncShim;
childProcess.execFile = execFileShim;
// Keep spawnSync/stdout-pipe behavior for callers that explicitly pipe stdout:
// fall back to stdio:'inherit'-free file capture so tests in this environment
// can still observe output.
childProcess.spawnSync = function spawnSyncShim(file, args = [], options = {}) {
  const stdio = options.stdio;
  const wantsPipe = stdio === undefined || stdio === 'pipe'
    || (Array.isArray(stdio) && stdio.some((item) => item === 'pipe' || item === 1 || item === 2));
  if (!wantsPipe) return originalSpawnSync(file, args, options);
  const captured = captureStdio(file, args, options);
  return {
    pid: captured.pid,
    output: [[], captured.stdout, captured.stderr],
    stdout: captured.stdout,
    stderr: captured.stderr,
    status: captured.status,
    signal: captured.signal,
    error: captured.error,
  };
};

module.exports = { captureDir };
