function splitN(value, separator, count) {
  const parts = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    const next = value.indexOf(separator, start);
    if (next < 0) {
      parts.push(value.slice(start));
      return parts;
    }
    parts.push(value.slice(start, next));
    start = next + 1;
  }
  parts.push(value.slice(start));
  return parts;
}

function stripLeadingNewline(value) {
  return value.replace(/^\r?\n/, '');
}

export function parseStatusV2(stdout) {
  const branch = {
    oid: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  const entries = [];
  const counts = {
    modified: 0,
    added: 0,
    deleted: 0,
    renamed: 0,
    copied: 0,
    typeChanged: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  };

  const tokens = String(stdout).split('\0');
  for (const rawToken of tokens) {
    const token = stripLeadingNewline(rawToken);
    if (token === '') continue;

    if (token.startsWith('# branch.oid ')) {
      branch.oid = token.slice('# branch.oid '.length).trim();
      continue;
    }
    if (token.startsWith('# branch.head ')) {
      branch.head = token.slice('# branch.head '.length).trim();
      continue;
    }
    if (token.startsWith('# branch.upstream ')) {
      const upstream = token.slice('# branch.upstream '.length).trim();
      branch.upstream = upstream === '' ? null : upstream;
      continue;
    }
    if (token.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(token.trim());
      if (match) {
        branch.ahead = Number(match[1]);
        branch.behind = Number(match[2]);
      }
      continue;
    }
    if (token.startsWith('#')) continue;

    let kind = null;
    let xy = null;
    let filePath = null;

    if (token.startsWith('1 ')) {
      const parts = splitN(token, ' ', 8);
      kind = 'changed';
      xy = parts[1] ?? '';
      filePath = parts[8] ?? null;
    } else if (token.startsWith('2 ')) {
      const parts = splitN(token, ' ', 9);
      kind = 'renamed';
      xy = parts[1] ?? '';
      filePath = parts[9] ?? null;
    } else if (token.startsWith('u ')) {
      const parts = splitN(token, ' ', 10);
      kind = 'unmerged';
      xy = parts[1] ?? '';
      filePath = parts[10] ?? null;
    } else if (token.startsWith('? ')) {
      kind = 'untracked';
      xy = '??';
      filePath = token.slice(2);
    } else if (token.startsWith('! ')) {
      continue;
    } else {
      continue;
    }

    if (filePath === null || filePath === '') continue;
    if (entries.length < 200) {
      entries.push({ kind, xy, path: filePath });
    }

    if (kind === 'untracked') {
      counts.untracked += 1;
      continue;
    }
    if (kind === 'unmerged') {
      counts.conflicted += 1;
      continue;
    }

    const indexStatus = xy[0] ?? '.';
    const worktreeStatus = xy[1] ?? '.';
    if (kind === 'renamed' || xy.includes('R')) {
      counts.renamed += 1;
    }
    if (indexStatus !== '.' && indexStatus !== ' ') {
      counts.staged += 1;
      if (indexStatus === 'M') counts.modified += 1;
      if (indexStatus === 'A') counts.added += 1;
      if (indexStatus === 'D') counts.deleted += 1;
      if (indexStatus === 'C') counts.copied += 1;
      if (indexStatus === 'T') counts.typeChanged += 1;
    }
    if (worktreeStatus !== '.' && worktreeStatus !== ' ') {
      counts.unstaged += 1;
      if (worktreeStatus === 'M') counts.modified += 1;
      if (worktreeStatus === 'D') counts.deleted += 1;
      if (worktreeStatus === 'T') counts.typeChanged += 1;
    }
  }

  return {
    branch,
    entries,
    entriesTruncated: entries.length >= 200,
    counts,
    dirty: entries.length > 0,
  };
}

export function parseLsRemote(stdout) {
  const heads = [];
  const tags = [];
  const headMap = Object.create(null);
  const tagMap = Object.create(null);

  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const match = /^([0-9a-f]{40,64})\t(.+)$/.exec(trimmed);
    if (!match) continue;
    const sha = match[1];
    const ref = match[2];
    if (ref.startsWith('refs/heads/')) {
      const item = { name: ref.slice('refs/heads/'.length), ref, sha };
      heads.push(item);
      headMap[item.name] = sha;
    } else if (ref.startsWith('refs/tags/')) {
      const item = { name: ref.slice('refs/tags/'.length), ref, sha };
      tags.push(item);
      tagMap[item.name] = sha;
    }
  }

  return { heads, tags, headMap, tagMap };
}

export function parseWorktreeList(stdout) {
  const worktrees = [];
  const blocks = String(stdout).split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (block.trim() === '') continue;
    const item = {
      path: null,
      head: null,
      branch: null,
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) item.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) item.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch refs/heads/')) item.branch = line.slice('branch refs/heads/'.length);
      else if (line === 'detached') item.detached = true;
      else if (line === 'bare') item.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) item.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) item.prunable = true;
    }
    if (item.path) worktrees.push(item);
  }
  return worktrees;
}

export function parseRootCommits(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function parseConfigLines(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}
