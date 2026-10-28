# Git Manager V2.1 — Tool and API reference

## Scope

Eight read-only tools are always registered, plus four approval-gated write tools when
`writeEnabled: true` (default false), plus two autonomous upload tools that are registered whenever
the plugin is enabled but stay inert until `autonomous.enabled: true` (default false). No real
project write is enabled by default and no real repository is configured for autonomous upload in
v2.1.0. The plugin refuses any project that is not in the frozen registry and refuses any
repository path supplied by the caller.

Autonomous upload is opt-in per project and branch; its full design, policy checks and operational
rules are in `AUTONOMOUS_UPLOAD.md`.

> The write workflow is **ADVISORY_ONLY** until a real execution boundary exists. See
> `P4_P5_ARCHITECTURE.md` and `SECURITY.md`.

## Common argument rules

- `projectId` is required and must be one of the four frozen ids.
- `workspaceId` is optional only for single-worktree projects.
- `example-site` has two worktrees; `workspaceId` is required there: `main` or `preview`.
- No tool accepts `cwd`, `repoPath`, `root`, `remote`, `branch` (except the diff range revisions) or
  an environment map.
- `additionalProperties` is `false` for every tool schema.

## Tools

### `git_repo_inspect`

Input: `{ projectId, workspaceId? }`

Read-only checks:

- registered root exists and is a worktree;
- `git rev-parse --show-toplevel` matches the registered root;
- common dir matches the repository group;
- `origin` has exactly one URL, no alternate write URL, and the effective URL matches;
- root revision equals the registered `anchorCommit`;
- current branch, detached state and bound branch;
- worktree list, `index.lock`/`HEAD.lock`, merge/rebase/cherry-pick/revert/bisect markers;
- config warnings for `core.hooksPath`, `core.fsmonitor`, `diff.external`, `filter.*`,
  `url.*.insteadOf`/`pushInsteadOf`.

Returns a JSON object with `ok`, `checks`, `worktrees`, `locks`, `inProgress`,
`configWarnings`, `writePolicy: "none"` and `readOnly: true`.

### `git_status`

Input: `{ projectId, workspaceId? }`

Runs `git status --porcelain=v2 -z --branch --untracked-files=normal --ignore-submodules=all`
with optional locks disabled. Returns branch, upstream, ahead/behind, dirty counts, up to 200
entries and `ok` (branch binding only).

### `git_remote_verify`

Input: `{ projectId, workspaceId? }`

Checks the same identity binding, then runs `git ls-remote --heads --tags origin`.
Returns `localRef`, `remoteSha`, `branchExists`, `inSync`, bounded `remoteHeads`/`remoteTags`
and the protected-branch flag. No `fetch` and no remote-tracking ref update.

### `git_branch_verify`

Input: `{ projectId, workspaceId? }`

Returns current branch, bound branch, `branchMatches`, `detached`, `protectedBranch`,
`localRef`, `upstream`, `ahead`, `behind` and `ok`.

### `git_diff`

Input:

```json
{
  "projectId": "example-site",
  "workspaceId": "main",
  "mode": "unstaged | staged | range",
  "from": "HEAD~1",
  "to": "HEAD",
  "paths": ["src/a.ts"],
  "maxBytes": 262144
}
```

- `from`/`to` only with `mode: "range"`; each must be `HEAD`, `HEAD~N` or 7–64 hex.
- `paths` are repo-relative, at most 100; absolute paths, `..`, empty segments, control characters and
  `.git` are rejected.
- The command always includes `--no-ext-diff --no-textconv --no-color --no-renames
  --ignore-submodules=all`.
- Output is capped by `maxBytes` (bounded by the plugin config); `truncated` and `bytes` are returned.
- The current branch must equal the registered branch.

### `git_audit_query`

Input: `{ projectId?, limit?, since? }`

Reads JSONL audit files, verifies the hash chain per file, filters by project/time and returns at
most `limit` records. It never returns tokens, credentials or file contents. `chainOk` is `false`
if any record was altered; `brokenAt` names the file and sequence. The successful response includes
`readOnly: true` and `writePolicy: "none"` like every other tool.

### `git_update_prepare`

Input: `{ projectId, workspaceId? }`

Builds a read-only update proposal for the current worktree. It re-runs identity and branch
validation, reads status and staged/unstaged diff digests, collects **metadata only** for untracked
entries, and attempts a live `ls-remote`. It does not open, read or hash untracked file content.
A remote failure is returned as `remote.verified: false` / `remote.verification: "unverified"` with
`REMOTE_UNVERIFIED`; no cached remote-tracking SHA is substituted.

Sensitive untracked paths (`.env*`, `*.pem`, `*.key`, `id_*`, `credentials*`, `.ssh/`, `.aws/`,
`.npmrc`, `.pypirc`, `.secrets.*` and similar) are classified before any filesystem access. They are
returned as `[SENSITIVE_PATH]` plus a non-reversible `sensitiveId`; their names are not returned in
`changes.entries`, `diff.untracked`, proposal text or audit metadata. A proposal containing such a
path carries `SENSITIVE_PATH_DETECTED`.

The untracked digest is metadata-only: path, type, size, mtime and sensitive/redaction state. It is
**not** a content-integrity proof. A proposal containing untracked files carries
`CONTENT_NOT_VERIFIED`; content may change while the metadata digest remains unchanged.

Git may report an untracked directory with exactly one trailing separator. Only that explicit
`kind: "untracked"` directory marker is stripped; internal Windows separators are normalized before
the existing path validator runs. Repeated trailing separators, mixed trailing separators, empty or
root paths, absolute paths, `..`, `.git`, control characters and root escapes are rejected. A
directory path is still not recursed and its content is not read.

The proposal is process-local, advisory and non-executable:

- `approvalStatus: "NOT_AUTHORIZED"`, `executable: false`, `requiresSeparateAuthorization: true`;
- `suggested.pushRecommended: false`; no Commit/Push authorization;
- `expiresAt` defaults to 30 minutes after generation;
- `git_update_prepare` does not stage, commit, push, fetch, reset, clean or change refs.

Project policy:

| Project | Proposal behavior |
|---|---|
| `example-site` | `review_only`; example-site FREEZE remains; target is the current review branch; manual push gate |
| `example-app` | protected `main`; suggests `feat/example-app-update-<date>` and `create_branch_then_commit` |
| `example-model` | protected `main`; suggests `feat/example-model-update-<date>` |
| `example-paper` | `status_only`; no commit message, target branch or executable proposal |

### `git_update_proposal_inspect`

Input: `{ proposalId }`

Revalidates a stored proposal against current state. Returns the original proposal, `valid`,
`stale`, `expired`, `reasons`, `currentDigest`, `expectedDigest` and the current-state error if
verification failed. A stale/expired proposal is never upgraded to an authorization.

`proposalId` is process-local: a restart invalidates it. The digest covers the semantic proposal
(identity, HEAD, branch, remote verification state, metadata/tracked-diff digest, suggestion and
risk) but not the random ID or creation time, so identical state produces an identical digest. The
digest does not verify untracked file content.

## Proposal contract

`git_update_prepare` returns:

```json
{
  "schemaVersion": 1,
  "proposalId": "gitprop-...",
  "createdAt": "2026-10-27T...",
  "expiresAt": "2026-10-27T...",
  "projectId": "example-site",
  "repositoryGroup": "example-site",
  "workspaceId": "main",
  "currentBranch": "main",
  "boundBranch": "main",
  "branchMatches": true,
  "head": "<40-hex>",
  "remote": { "sha": "<40-hex>|null", "verified": true, "verification": "live_ls_remote", "state": "in_sync" },
  "local": { "ahead": 0, "behind": 0 },
  "changes": { "counts": {}, "entries": [], "entriesTruncated": false, "dirty": false, "sensitivePathCount": 0, "contentVerified": false },
  "diff": {
    "digest": "<sha256>",
    "digestScope": "metadata_only",
    "contentVerified": false,
    "untrackedContentVerified": false,
    "stagedBytes": 0,
    "unstagedBytes": 0,
    "truncated": false,
    "untracked": [],
    "untrackedTruncated": false,
    "sensitivePathCount": 0
  },
  "contentVerification": "metadata_only",
  "untrackedContentVerified": false,
  "digestLimitations": [
    "untracked file content is not opened, read or hashed",
    "untracked content-only changes can leave this digest unchanged",
    "metadata-only digest is not a content-integrity proof"
  ],
  "suggested": { "operation": "none", "commitMessage": null, "targetBranch": null, "pushRecommended": false, "pushPolicy": "manual" },
  "risk": { "level": "low", "notes": [] },
  "kind": "no_changes",
  "approvalStatus": "NOT_AUTHORIZED",
  "executable": false,
  "requiresSeparateAuthorization": true,
  "invalidWhen": ["HEAD changes", "current or bound branch changes", "file status, metadata or tracked diff digest changes", "remote SHA or remote verification state changes", "repository identity, origin or anchor changes", "proposal expires", "untracked content changes without metadata changes are not detected"],
  "digest": "<sha256>"
}
```

Untracked entries appear as metadata only, for example:

```json
{ "path": "notes/new.md", "sensitive": false, "type": "file", "size": 12, "mtimeMs": 1760000000000, "metadataOnly": true, "truncated": false, "large": false }
```

Sensitive entries use `path: "[SENSITIVE_PATH]"` and a non-reversible `sensitiveId`; the original
path is not returned. The digest never contains untracked content or a content hash.

`invalidWhen` is checked by `git_update_proposal_inspect`; digest mismatch or expiry makes the
proposal stale. Logs store only proposal ID, digest, risk level and validity, never the full
proposal, a complete diff, sensitive paths or credentials. A metadata-only digest must not be used
by Commit Apply as a content-safety proof.

## Result contract

Every successful read-only call is normalized at the tool boundary to include:

```json
{
  "readOnly": true,
  "writePolicy": "none"
}
```

`git_commit_prepare` and `git_push_prepare` are also read-only and return this contract.
`git_commit_apply` and `git_push_apply` are **not** read-only:

```json
{
  "readOnly": false,
  "writePolicy": "approval_required"
}
```

The v2.1 autonomous tools use their own write policy label while keeping the same
`readOnly` semantics:

```json
{ "readOnly": true,  "writePolicy": "autonomous" }   // git_upload_plan
{ "readOnly": false, "writePolicy": "autonomous" }   // git_upload
```

Denied calls are error results rather than success values. The read-only contract is covered by
`test/tools.test.js`; the write-tool contract is covered by `test/write-tools.test.js`.

## Write tools (only with `writeEnabled: true`)

### `git_commit_prepare`

Input: `{ projectId, workspaceId?, paths[], message }`

Validates repository identity, branch/HEAD, a clean index, an exact file allowlist, regular-file
and realpath safety, sensitive-path rejection, independent content SHA-256, hooks/filters/attribute
risk. It does not stage or commit. Returns a plan with `approvalStatus: "NOT_AUTHORIZED"`,
`executable: false` and `approvalRequired: true`.

### `git_commit_apply`

Input: `{ projectId, workspaceId?, approvalId }`

Re-runs prepare, verifies the HMAC approval signature, expiry, one-time marker, exact binding and
lock. It consumes the approval before using a temporary index to add exactly the allowlisted files
and create the commit, verifies the parent, synchronizes the real index, and audits the result.
Failures do not roll back a successful commit.

### `git_push_prepare`

Input: `{ projectId, workspaceId?, remoteRef?, expectedRemoteSha? }`

Origin-only, `refs/heads/*` only, protected branches rejected, live `ls-remote`, expected remote SHA
and fast-forward required. No force, tags, deletion or implicit main.

### `git_push_apply`

Input: `{ projectId, workspaceId?, approvalId }`

Revalidates approval and remote state, runs a non-force, non-tag, exact refspec push, verifies the
remote SHA and audits the result. It cannot automatically undo a successful push.

## v2.1 autonomous upload tools (registered whenever the plugin is enabled)

Both tools are registered as soon as the plugin is enabled, so the capability stays inspectable
and diagnosable, but they re-check config at call time and are **inert by default**. With
`autonomous.enabled: false` (the default): `git_upload_plan` returns `allowed:false` with
`blockedReasons:[{code:"AUTONOMOUS_DISABLED"}]` (no Git write, no remote call), and `git_upload`
throws `AUTONOMOUS_DISABLED` with zero side effects. `autonomous.enabled` is independent of
`writeEnabled`; no HMAC approval key is required for the autonomous path. Enabling
`autonomous.enabled: true` with a configured project/branch is an explicit write authorization for
those branches **without a human approval file**, and it intentionally supersedes the v2.0 project
policy for that project/branch. The full policy, configuration schema and operational rules are
in `AUTONOMOUS_UPLOAD.md`.

### Common input schema

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["projectId", "paths", "message"],
  "properties": {
    "projectId": {
      "type": "string",
      "enum": ["example-site", "example-app", "example-model", "example-paper"]
    },
    "workspaceId": { "type": "string" },
    "paths": { "type": "array", "minItems": 1, "maxItems": 100, "items": { "type": "string" } },
    "message": { "type": "string" }
  }
}
```

- `projectId` must be a registered project with an `autonomous.projects` entry; `example-paper`
  is hard-blocked (`PROJECT_WRITE_FORBIDDEN`).
- `workspaceId` is required for `example-site` (`main` or `preview`).
- `paths` are exact repo-relative regular files (no directories, globs, absolute paths, `..`,
  `.git`, duplicates or unchanged files).
- `message` is trimmed, 1..2000 characters, no unsupported control characters.
- No `cwd`, `repoPath`, `root`, `remote`, `branch`, `force`, `tag` or `delete` argument is accepted.

### `git_upload_plan`

Read-only preview: identity/branch/policy/path/content/secret/remote-SHA validation, then the
planned commit message, trailer, file hashes and plan digest. It never stages, commits, pushes,
resets, fetches or moves refs; it may run `ls-remote` (network read) to bind the live remote SHA.

Blocking policy/content/state denials do **not** throw here: the result has `allowed: false`,
`blockedReasons: [{ code, message }]`, `files: []` and `planDigest: null`. This includes the
default-off case (`AUTONOMOUS_DISABLED`, no Git write and no remote call). A blocked result still
keeps the `policy` config snapshot and the computed `message`/`finalMessage`/`trailer`; repository
fields (`head`, `upstream`, `remoteSha`) are populated only when the read-only inspection ran
before the denial (they are `null` for the default-off case). Argument errors
(`INVALID_ARGUMENT`), Git failures (`GIT_*`) and unexpected internal errors still throw. When
autonomy is enabled, the plan ends with a live `ls-remote` fast-forward check; the plan is
process-local and never reused by `git_upload`.

Successful result:

```json
{
  "ok": true,
  "kind": "autonomous-upload-plan",
  "projectId": "example-site",
  "workspaceId": "preview",
  "branch": "feature/preview",
  "head": "<40 hex>",
  "origin": "https://github.com/example-user/example-site.git",
  "allowed": true,
  "blockedReasons": [],
  "policy": {
    "autonomous": true,
    "projectConfigured": true,
    "configuredBranches": ["feature/preview"],
    "matchedPathPrefixes": ["apps/"],
    "requireUpstreamInSync": true,
    "secretScan": true,
    "commitTrailer": true
  },
  "files": [{ "path": "apps/web/src/a.ts", "size": 123, "sha256": "<64 hex>" }],
  "message": "user message",
  "finalMessage": "user message\n\nDSH-Autonomous-Upload: project=example-site workspace=preview branch=feature/preview",
  "trailer": "DSH-Autonomous-Upload: project=example-site workspace=preview branch=feature/preview",
  "upstream": { "ahead": 0, "behind": 0 },
  "remoteSha": "<40 hex or null>",
  "planDigest": "<64 hex>",
  "readOnly": true,
  "writePolicy": "autonomous",
  "executable": false
}
```

### `git_upload`

Full-auto write path. Validates arguments, checks the autonomy switch, acquires the
project/workspace write lock shared with `git_commit_apply`/`git_push_apply`, then builds the
fresh plan again (never trusting an earlier preview), creates the commit through a temporary index
containing exactly the allowlisted files, pushes a non-force branch ref to `origin`, and verifies
that the remote SHA equals the new commit before reporting success. The tool timeout is 120 s
(`git_upload_plan` uses the default 60 s).

`trailer` is `null` when `autonomous.commitTrailer` is false; `remoteShaBefore` is `null` when the
remote branch did not exist yet.

```json
{
  "ok": true,
  "kind": "autonomous-upload",
  "projectId": "example-site",
  "workspaceId": "preview",
  "branch": "feature/preview",
  "parentHead": "<40 hex>",
  "commitSha": "<40 hex>",
  "message": "final commit message (user message + trailer)",
  "trailer": "DSH-Autonomous-Upload: project=... workspace=... branch=...",
  "files": [{ "path": "apps/web/src/a.ts", "size": 123, "sha256": "<64 hex>" }],
  "remoteName": "origin",
  "remoteRef": "refs/heads/feature/preview",
  "remoteShaBefore": "<40 hex or null>",
  "remoteShaAfter": "<40 hex>",
  "pushed": true,
  "pushVerified": true,
  "aheadBefore": 0,
  "durationMs": 0,
  "autonomous": true,
  "readOnly": false,
  "writePolicy": "autonomous"
}
```

Every denial/failure throws a `GitManagerError`; the tool never reports partial success. This
includes `AUTONOMOUS_DISABLED` when the switch is off — the call fails before touching the
repository or the remote. If the push fails after the commit was created, the error is
`PUSH_FAILED_AFTER_COMMIT` with details `{ commitSha, remoteShaBefore, exitCode, stderr, reason }`:
`exitCode` may be `null`; `stderr` is redacted by the Git runner (`redactText`) and then truncated
to 1000 characters (never stored in the audit and never containing file content); `reason` is the
underlying code (for example `NON_FAST_FORWARD`, `REMOTE_SHA_MISMATCH`, `PUSH_VERIFY_FAILED`,
`GIT_FAILED`). When the
reason is `PUSH_VERIFY_FAILED`, the push command may have succeeded but the post-push `ls-remote`
verification failed — inspect the remote branch SHA before acting. An `ABORTED` result is
propagated as-is and is not wrapped. There is **no rollback, no amend and no automatic retry**: the
local commit stays for inspection.

The commit message is the user message plus, when `autonomous.commitTrailer` is true, one blank
line and the trailer `DSH-Autonomous-Upload: project=<id> workspace=<id> branch=<branch>`.

**Project-policy note.** The v2.0 project write policy (example-site FREEZE, feature-only rules,
status-only example-paper) applies to the HMAC approval tools. Autonomous upload is authorized by its own
per-project `autonomous.projects` entry: `example-paper` is config-rejected and hard-blocked,
and protected branches are always blocked, but naming another project/branch (including
`example-site`) intentionally allows the plugin to commit and push that branch without a human
approval file. Treat the `autonomous` block as a write authorization.

The tool layer appends `projectLabel` (the human-readable project label) to successful plan/upload
results, matching the v2.0 write-tool convention.

## Write approval

Human CLI:

```text
node scripts/approve-git-plan.mjs --plan <plan.json> --approval-dir <dir>
```

Requires `DSH_GIT_MANAGER_APPROVAL_KEY` (at least 32 bytes); the key is not stored in source or the
approval file. Approvals default to 10 minutes and are single-use. The plugin exposes no
issue/approve tool.

This is **ADVISORY_ONLY**: the same OS user can run raw Git or alter same-user state. It is not a
production permission boundary.

## Validation and audit boundary

Cordis runs `tools/pre-execute` before dispatch; `defineTool` validates model arguments inside the
tool's `execute` wrapper, and invalid input becomes a normal error result. A `tools/result` listener
can observe the final outcome, but this plugin does not install a global tool observer.

The eight Git Manager tools use raw `ToolDefinition` objects and validate their arguments locally.
That validation now runs **inside** `audited()`, so `INVALID_ARGUMENT`, unknown `cwd`, bad
`workspaceId`, invalid path and similar plugin-level denials are written to the audit log.

**Explicit exception:** a future tool that relies on Cordis `defineTool` schema validation instead
of the Git Manager validators will have its framework-level `INVALID_ARGS` rejection converted to a
normal error result without a Git Manager audit record. This plugin does not change DSH Core,
monkey-patch the tool registry, disable validation, or relax `additionalProperties: false`.

## Error codes

| Code | Meaning |
|---|---|
| `UNKNOWN_PROJECT` | projectId is not in the frozen registry |
| `UNKNOWN_WORKSPACE` | workspaceId does not belong to the project |
| `WORKSPACE_REQUIRED` | multi-worktree project was called without workspaceId |
| `INVALID_ARGUMENT` | malformed tool input |
| `INVALID_PATH` | absolute/traversal/`.git`/malformed path |
| `INVALID_REVISION` | unsupported revision syntax |
| `REPO_NOT_FOUND` | registered root or `.git` missing |
| `REPO_ROOT_MISMATCH` | Git worktree root differs from the registry |
| `REPO_COMMON_DIR_MISMATCH` | common dir differs from the repository group |
| `ORIGIN_MISMATCH` | origin has zero/multiple values or a different URL |
| `ORIGIN_HAS_CREDENTIALS` | origin contains userinfo |
| `ORIGIN_REWRITE_DETECTED` | effective origin differs from the registered origin |
| `REMOTE_WRITE_URL_PRESENT` | `remote.origin.pushurl` is configured |
| `ANCHOR_MISMATCH` | root revision differs from the registered anchor |
| `BRANCH_MISMATCH` | current branch does not match the registered branch |
| `STATE_CHANGED` | repository state changed while preparing a proposal |
| `REPOSITORY_NOT_READY` | identity checks did not all succeed |
| `DIFF_UNAVAILABLE` | diff digest could not be computed |
| `UNTRACKED_METADATA_FAILED` | untracked metadata collection failed |
| `PROPOSAL_NOT_FOUND` | proposal ID is absent from this process |
| `ABORTED` | proposal preparation was cancelled |
| `GIT_TIMEOUT` | Git command exceeded its timeout |
| `GIT_FAILED` | Git returned a non-zero exit |
| `AUDIT_FAILED` | audit record could not be appended |
| `AUDIT_CORRUPT` | audit JSON or hash chain is unreadable |
| `APPROVAL_KEY_REQUIRED` | write mode needs a 32+ byte approval key |
| `APPROVAL_NOT_FOUND` | approval ID is absent |
| `APPROVAL_EXPIRED` | approval TTL elapsed |
| `APPROVAL_REPLAY` | approval was already consumed |
| `APPROVAL_SIGNATURE_INVALID` | approval HMAC does not verify |
| `APPROVAL_STATE_MISMATCH` | approval does not bind the fresh plan |
| `WRITE_BUSY` | another plugin write holds the project lock |
| `PROJECT_FROZEN` / `PROJECT_STATUS_ONLY` | project policy blocks writing |
| `PROTECTED_BRANCH` | main/master or another protected target |
| `SENSITIVE_PATH_BLOCKED` | sensitive allowlist path |
| `UNSAFE_FILE_TYPE` | directory, symlink, junction or non-regular file |
| `STAGED_CHANGES_PRESENT` | real index was not clean before a write plan |
| `FILTER_CONFIGURED` / `HOOKS_CONFIGURED` / `ATTRIBUTE_RISK` | content-transform risk |
| `NON_FAST_FORWARD` / `REMOTE_SHA_MISMATCH` | push remote is not the approved fast-forward |
| `INVALID_REMOTE_REF` | tag/delete/invalid push target |
| `COMMIT_PARENT_MISMATCH` | post-commit parent differs from approved HEAD |
| `UNEXPECTED_STAGED_FILES` | temporary index contains paths outside the allowlist |
| `COMMIT_VERIFY_FAILED` | post-commit repository state check failed |
| `PUSH_VERIFY_FAILED` | post-push `ls-remote` did not match the pushed HEAD; in `git_upload` it surfaces as the `reason` inside `PUSH_FAILED_AFTER_COMMIT` |
| `FILE_NOT_FOUND` | allowlist path does not exist |
| `CONFLICTED_WORKTREE` | conflicted files are present |
| `AUTONOMOUS_DISABLED` | autonomous mode is off in config |
| `AUTONOMOUS_PROJECT_NOT_ALLOWED` | project has no `autonomous.projects` entry |
| `AUTONOMOUS_BRANCH_NOT_ALLOWED` | current branch is not in the configured `branches` |
| `AUTONOMOUS_PATH_NOT_ALLOWED` | path does not match any configured `pathPrefixes` |
| `AUTONOMOUS_TOO_MANY_FILES` | allowlist exceeds `maxFiles` |
| `AUTONOMOUS_TOTAL_SIZE_EXCEEDED` | allowlist exceeds `maxTotalBytes` |
| `PROJECT_WRITE_FORBIDDEN` | `example-paper` hard block |
| `SECRET_CONTENT_DETECTED` | secret scan matched a high-confidence pattern; `git_upload` error details carry `{ path, pattern }` (no content), while `git_upload_plan` reports only `{ code, message }` in `blockedReasons` |
| `UNPUSHED_COMMITS_PRESENT` | local branch is ahead of upstream |
| `REMOTE_AHEAD` | remote branch has commits not present locally |
| `PUSH_FAILED_AFTER_COMMIT` | commit exists locally but the push failed |

In `git_upload_plan`, the blocking autonomous/policy/content/state codes are returned inside
`blockedReasons` instead of being thrown. In `git_upload` all of them throw.

## Audit record

Each call appends one record to `<auditDir>/<projectId>/<YYYY-MM>.jsonl`:

```json
{
  "seq": 1,
  "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
  "projectId": "example-site",
  "tool": "git_status",
  "operation": "status",
  "decision": "allowed",
  "workspaceId": "main",
  "sessionId": null,
  "durationMs": 12,
  "ts": "2026-10-27T02:30:00.000Z",
  "hash": "<sha256 of the canonical unsigned record>"
}
```

Denied calls append `decision: "denied"` with a machine-readable `reason` code. Values under keys
such as `token`, `password`, `secret`, `authorization`, `cookie`, `credential` and `pat` are replaced
with `[REDACTED]`; URL userinfo and common token formats are also redacted.

## Config

The only accepted config keys are:

```yaml
enabled: false
writeEnabled: false
auditDir: 'C:\Users\you\.dsh\git-manager\audit'
approvalDir: 'C:\Users\you\.dsh\git-manager\approvals'
timeoutMs: 15000
remoteTimeoutMs: 30000
maxOutputBytes: 1048576
maxDiffBytes: 262144
autonomous:                      # optional; defaults to disabled
  enabled: false
  requireUpstreamInSync: true
  secretScan: true
  commitTrailer: true
  maxTotalBytes: 26214400
  projects:
    example-site:              # registered projectId only
      branches: ['feature/preview']
      pathPrefixes: ['apps/', 'tests/', 'docs/reports/']
      maxFiles: 50
```

`projects` is deliberately rejected. The registry is code-fixed. `enabled` defaults to `false`;
the plugin registers no tools while disabled. `writeEnabled` defaults to `false`; when true,
`DSH_GIT_MANAGER_APPROVAL_KEY` (32+ bytes) is required and the four write tools are added. The
approval directory must be outside the registered projects.

The optional `autonomous` block is validated at load time (`INVALID_CONFIG` on any violation):
unknown keys are rejected, project ids must be registered, `example-paper` is rejected,
`branches` must contain 1..200 unique non-protected exact names, `pathPrefixes` are 1..50
repo-relative prefixes (matched case-insensitively on the normalized path), `maxTotalBytes` is
1024..104857600 and `maxFiles` is 1..100. The autonomous tools are registered whenever the plugin
is enabled; the block's `enabled: true` is re-checked on every call (with `enabled: false` or no
block, calls are blocked with `AUTONOMOUS_DISABLED`). The block does not imply `writeEnabled` and
vice versa. When `autonomous.enabled: true`, `approvalDir` (also the shared write-lock directory)
must be outside the registered projects.
