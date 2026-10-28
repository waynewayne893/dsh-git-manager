import { fail } from './errors.js';

export const READ_ONLY_SUBCOMMANDS = Object.freeze([
  'rev-parse',
  'status',
  'diff',
  'config',
  'ls-remote',
  'worktree',
  'show-ref',
  'rev-list',
  'merge-base',
  'version',
]);

const BASE_CONFIG = Object.freeze([
  ['core.fsmonitor', 'false'],
  ['diff.external', ''],
  ['core.pager', 'cat'],
  ['color.ui', 'false'],
  ['core.quotepath', 'false'],
  ['advice.detachedHead', 'false'],
  ['core.safecrlf', 'false'],
]);

export function baseArgs({ root, network = false, emptyHooksPath } = {}) {
  if (typeof root !== 'string' || root.length === 0) {
    fail('INVALID_ARGUMENT', 'repository root is required');
  }
  if (typeof emptyHooksPath !== 'string' || emptyHooksPath.length === 0) {
    fail('INVALID_ARGUMENT', 'empty hooks path is required');
  }
  const args = ['--no-pager', '--no-optional-locks', '-C', root];
  for (const [key, value] of BASE_CONFIG) {
    args.push('-c', `${key}=${value}`);
  }
  args.push('-c', `core.hooksPath=${emptyHooksPath}`);
  args.push('-c', network ? 'credential.helper=manager' : 'credential.helper=');
  return args;
}

export function statusArgs(context) {
  return [
    ...baseArgs(context),
    'status',
    '--porcelain=v2',
    '-z',
    '--branch',
    '--untracked-files=normal',
    '--ignore-submodules=all',
  ];
}

export function diffArgs(context, { mode, from, to, paths = [] } = {}) {
  const args = [...baseArgs(context), 'diff'];
  if (mode === 'staged') args.push('--cached');
  if (mode === 'range') args.push(from, to);
  args.push(
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--no-renames',
    '--unified=3',
    '--ignore-submodules=all',
    '--',
  );
  for (const item of paths) args.push(item);
  return args;
}

export function revParseArgs(context, ...revision) {
  return [...baseArgs(context), 'rev-parse', ...revision];
}

export function gitPathArgs(context, name) {
  return [...baseArgs(context), 'rev-parse', '--git-path', name];
}

export function configGetArgs(context, key, { all = false, local = true } = {}) {
  const args = [...baseArgs(context), 'config'];
  if (local) args.push('--local');
  args.push(all ? '--get-all' : '--get', key);
  return args;
}

export function configRegexpArgs(context, pattern, { local = true } = {}) {
  const args = [...baseArgs(context), 'config'];
  if (local) args.push('--local');
  args.push('--get-regexp', pattern);
  return args;
}

export function lsRemoteArgs(context, { getUrl = false } = {}) {
  if (getUrl) return [...baseArgs(context), 'ls-remote', '--get-url', 'origin'];
  return [...baseArgs({ ...context, network: true }), 'ls-remote', '--heads', '--tags', 'origin'];
}

export function worktreeListArgs(context) {
  return [...baseArgs(context), 'worktree', 'list', '--porcelain'];
}

export function showRefHashArgs(context, ref) {
  return [...baseArgs(context), 'show-ref', '--verify', '--hash', ref];
}

export function symbolicRefArgs(context) {
  return [...baseArgs(context), 'symbolic-ref', '--quiet', '--short', 'HEAD'];
}

export function revListArgs(context, range) {
  return [...baseArgs(context), 'rev-list', '--count', range];
}

export function revListRootArgs(context) {
  return [...baseArgs(context), 'rev-list', '--max-parents=0', 'HEAD'];
}

export function mergeBaseArgs(context, ancestor, descendant) {
  return [...baseArgs(context), 'merge-base', '--is-ancestor', ancestor, descendant];
}

export function versionArgs(context) {
  return [...baseArgs(context), 'version'];
}
