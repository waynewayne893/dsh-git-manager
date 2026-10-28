import { execFile } from 'node:child_process';
import { fail } from './errors.js';
import { redactText } from './audit.js';

const DANGEROUS_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_EXTERNAL_DIFF',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_PROXY_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CURL_VERBOSE',
];

function stripDangerousEnv(env) {
  for (const key of DANGEROUS_ENV) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
    if (key.startsWith('GIT_TRACE')) {
      delete env[key];
    }
  }
}

export function buildGitEnv({ network = false } = {}) {
  const env = { ...process.env };
  stripDangerousEnv(env);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.PAGER = 'cat';
  env.NO_COLOR = '1';
  env.GIT_EDITOR = 'true';
  if (!network) {
    env.GIT_CONFIG_NOSYSTEM = '1';
  } else {
    delete env.GIT_CONFIG_NOSYSTEM;
  }
  return env;
}

export function createGitRunner({ gitPath }) {
  if (typeof gitPath !== 'string' || gitPath.length === 0) {
    fail('GIT_NOT_FOUND', 'gitPath is required');
  }

  return function runGit(args, {
    cwd,
    network = false,
    timeoutMs = 15000,
    maxOutputBytes = 1048576,
    signal,
    extraEnv = undefined,
  } = {}) {
    if (!Array.isArray(args) || args.length === 0 || args.some((item) => typeof item !== 'string')) {
      fail('INVALID_ARGUMENT', 'Git argv must be a non-empty string array');
    }
    if (typeof cwd !== 'string' || cwd.length === 0) {
      fail('INVALID_ARGUMENT', 'Git cwd is required');
    }
    if (extraEnv !== undefined && (!extraEnv || typeof extraEnv !== 'object' || Array.isArray(extraEnv))) {
      fail('INVALID_ARGUMENT', 'Git extraEnv must be an object');
    }

    return new Promise((resolve) => {
      const env = buildGitEnv({ network });
      if (extraEnv !== undefined) {
        for (const [key, value] of Object.entries(extraEnv)) {
          if (typeof value !== 'string') fail('INVALID_ARGUMENT', `Git extraEnv ${key} must be a string`);
          env[key] = value;
        }
      }
      execFile(
        gitPath,
        args,
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          encoding: 'utf8',
          signal,
        },
        (error, stdout, stderr) => {
          const timedOut = Boolean(error && (
            error.killed === true
            || error.signal === 'SIGTERM'
            || error.code === 'ETIMEDOUT'
          ));
          const aborted = Boolean(error && error.name === 'AbortError');
          const exitCode = error
            ? (typeof error.code === 'number' ? error.code : 1)
            : 0;
          resolve({
            exitCode,
            stdout: String(stdout ?? ''),
            stderr: redactText(String(stderr ?? '')),
            timedOut,
            aborted,
            error: error ? redactText(error.message) : null,
            args: [...args],
          });
        },
      );
    });
  };
}
