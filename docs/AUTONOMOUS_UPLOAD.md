# Autonomous Upload (v2.1) — Design, Configuration and Operations

> **Status: v2.1.0 source, opt-in, disabled by default.**
> `git_upload_plan` / `git_upload` are registered whenever the plugin is enabled so the capability
> is inspectable and diagnosable after installation. They are **inert by default**: with
> `autonomous.enabled: false` the plan returns `allowed:false` + `AUTONOMOUS_DISABLED` and the
> upload throws `AUTONOMOUS_DISABLED`, both with zero side effects (no Git write, no remote call).
> The installed desktop profile keeps autonomy **off**, and **no real repository is enabled for
> autonomous upload in this release**. All verification for this feature ran against temporary
> fixture repositories and a local bare remote.
>
> **ADVISORY_ONLY.** Autonomous mode intentionally removes the human approval file from the loop.
> It is a policy, correctness and audit layer inside the plugin — not an OS security boundary. The
> same Windows user can bypass it with raw `git` or `pwsh`.

## 1. Purpose

v2.0 shipped read-only tools plus four approval-gated write tools: the agent prepared exact
Commit/Push plans, a human ran `scripts/approve-git-plan.mjs` with an HMAC key, and the plugin
applied the approved plan. v2.1 adds an **opt-in full-auto upload** path for explicitly configured
project branches:

- one tool call validates policy, stages an exact file allowlist into a temporary index, commits,
  fast-forward pushes to `origin`, and verifies the remote SHA;
- no HMAC approval file and no human CLI step (that is what "autonomous" means here);
- every existing v2.0 guardrail is kept: fixed project registry, exact path allowlist, per-file
  SHA-256, temporary index, clean-index requirement, protected-branch block, fast-forward-only,
  no force/tags/delete, write lock, hash-chained audit, post-push verification;
- the human still decides *what* is autonomous: `autonomous.projects` is a per-project allowlist
  with explicit branch names and optional path prefixes.

Two tools are added:

| Tool | Type | Registration / activation |
|---|---|---|
| `git_upload_plan` | read-only diagnostic (may run `ls-remote`) | registered whenever the plugin is enabled; blocked with `AUTONOMOUS_DISABLED` until runtime config enables autonomy |
| `git_upload` | write (commit + push + verify) | registered whenever the plugin is enabled; throws `AUTONOMOUS_DISABLED` (zero side effects) until runtime config enables autonomy |

The v2.0 read-only tools stay always-on and the four HMAC write tools stay conditional on
`writeEnabled: true`. `autonomous.enabled` is independent of `writeEnabled`: turning on autonomy
does **not** require the HMAC approval key, and turning on `writeEnabled` does not enable autonomy.
The autonomous switch is re-checked at call time, so a running process keeps its loaded config;
enabling autonomy requires a profile patch change and a DSH restart/reload.

## 2. Non-goals

- Do not enable autonomy for any real repository in the v2.1.0 release.
- Do not change v2.0 tool behaviour or remove the approval workflow; both paths share one write
  lock and stay available side by side.
- No history rewriting, merge, rebase, force push, tag push, branch creation or ref deletion.
- No file deletion or rename commits in autonomous mode. v2.1 autonomous upload handles
  **regular-file add/modify only**; deletions and renames remain in the manual approval flow.
- No UI/client half in v2.1 (Host tools only), no background scheduler, no PR creation, no GitHub
  API access.
- No OS/account isolation: autonomy is a plugin policy, not a privilege boundary (see §10).

## 3. Enablement and prerequisites

The two tools appear as soon as the plugin is enabled, but they cannot write until autonomy is
explicitly configured. To make autonomous upload possible:

1. Package `@local/dsh-git-manager` version `2.1.0` installed in the target profile.
2. Host plugin enabled in the profile (`enabled: true`).
3. An explicit `autonomous` config block with at least one project, at least one non-protected
   branch and (recommended) path prefixes, plus `autonomous.enabled: true`.

> **The `autonomous` block is a write authorization.** Configuring a project/branch here means
> "allow the plugin to commit and push this branch without a human approval file". It
> intentionally supersedes the v2.0 project policy for that project/branch (including the
> `example-site` FREEZE and the example-app/example-model feature-only defaults). `example-paper` stays
> hard-blocked, protected branches stay blocked, and the `pathPrefixes` allowlist plus secret scan
> still apply. Only edit it after a human decision.

4. Restart/reload DSH so the new config is loaded.
5. The target worktree already has a clean index and no in-progress Git operation
   (`index.lock`, `MERGE_HEAD`, rebase/cherry-pick/revert/bisect state).
6. Local branch is configured as the registered branch of that workspace, and the local branch is
   not ahead of `origin` while `requireUpstreamInSync: true` (the default).
7. The remote is `origin` exactly as registered in `src/project-registry.js`; the plugin verifies
   that `origin` has one URL, no push URL override and no `url.*.insteadOf` rewrite.

The desktop profile config from v2.0 (`enabled: true`, `auditDir`) loads unchanged; every new
config key is optional and autonomy is off unless explicitly enabled.

## 4. Configuration schema

Raw plugin config gains one optional key `autonomous`:

```yaml
# profile patch / cordis.patch.yml row config (example only; do not enable until the user
# names a target project/branch)
config:
  enabled: true
  auditDir: 'C:\Users\you\.dsh\git-manager\audit'
  autonomous:
    enabled: true                 # boolean, default false
    requireUpstreamInSync: true   # boolean, default true
    secretScan: true              # boolean, default true
    commitTrailer: true           # boolean, default true
    maxTotalBytes: 26214400       # int 1024..104857600, default 25 MiB
    projects:
      example-site:             # key must be a registered projectId
        branches:                 # required, non-empty list of exact branch names
          - feature/preview
        pathPrefixes:             # optional; if present, every upload path must match one
          - apps/
          - tests/
          - docs/reports/
        maxFiles: 50              # optional int 1..100, default 100
```

Key reference:

| Key | Type | Default | Notes |
|---|---|---|---|
| `autonomous.enabled` | boolean | `false` | master switch for both tools |
| `autonomous.requireUpstreamInSync` | boolean | `true` | reject upload when local branch is ahead of upstream |
| `autonomous.secretScan` | boolean | `true` | scan exact bytes for high-confidence secret patterns |
| `autonomous.commitTrailer` | boolean | `true` | append the autonomous-upload trailer to the commit message |
| `autonomous.maxTotalBytes` | integer | `26214400` | total size of the upload allowlist, 1024..104857600 |
| `autonomous.projects` | object | `{}` | per-project autonomy allowlist |
| `…projects.<id>.branches` | string[] | required | 1..200 unique exact branch names; protected names rejected |
| `…projects.<id>.pathPrefixes` | string[] | omitted | 1..50 repo-relative prefixes; when present every path must match one |
| `…projects.<id>.maxFiles` | integer | `100` | 1..100 files per upload |

Strict validation runs at plugin load and throws `INVALID_CONFIG`:

- `autonomous` must be a plain object; unknown keys are rejected.
- Booleans are type-checked; `maxTotalBytes` / `maxFiles` must be integers in range.
- `projects` keys must be registered project ids; unknown ids are rejected.
- `example-paper` is rejected at config load: that project is explicitly "DSH must not
  write". It is also hard-blocked at runtime (`PROJECT_WRITE_FORBIDDEN`).
- `branches` entries must match `^[A-Za-z0-9._\/-]{1,200}$`, with no leading/trailing `/`, no
  `//`, no `..`, no `.lock` suffix, and must not be a protected branch.
- `pathPrefixes` may end with `/`; absolute paths, `..` segments, `.git` segments, control
  characters and NUL are rejected. Backslashes are normalized to `/`.
- Existing v2.0 keys keep their current validation and defaults.

Path-prefix semantics (v2.1.0 implementation): matching is done on the normalized
forward-slash repo-relative path and is **case-insensitive** (Windows filesystem semantics). A
prefix with a trailing `/` matches every path under that directory; a prefix without it matches
that exact file/path or any path under it, never a partial name (`apps` does not match
`apps2/x`). `pathPrefixes` is a commit-allowlist guardrail, not a filesystem sandbox.

All validation happens when the profile loads the plugin config; an invalid `autonomous` block
prevents activation with `INVALID_CONFIG`. The tools themselves are always registered while the
plugin is enabled, and the `enabled` flag is re-checked on every call. When `autonomous.enabled`
is true the plugin additionally requires the configured `approvalDir` (also used as the shared
write-lock directory) to be outside all registered projects.

Protected branches are always blocked, in config and again at runtime:
`main`, `master`, `production`, `prod`, `gh-pages`, `release/*`, `deploy/*`.

## 5. Tools

Both tools take the same arguments:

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

- `workspaceId` is required for `example-site` (`main` or `preview`).
- `paths` are repo-relative exact file names; directories, globs, absolute paths, `..`, `.git`,
  duplicate entries and unchanged files are rejected with `INVALID_ARGUMENT` / path errors.
- `message` is trimmed and must be 1..2000 characters without unsupported control characters.
- No tool accepts `cwd`, `repoPath`, `root`, `remote`, `branch`, `force`, `forcePush`, `tags`,
  `delete` or similar arguments; `additionalProperties` is `false`.

### 5.1 `git_upload_plan` (read-only preview)

- Never stages, commits, pushes, resets or changes refs/index/HEAD; it may run `ls-remote`
  (network read only) to bind the current remote SHA.
- When `autonomous.enabled` is false it returns immediately with `allowed: false`,
  `blockedReasons: [{ code: "AUTONOMOUS_DISABLED", message }]`, `files: []` and
  `planDigest: null` — no Git access at all, so `head`, `upstream` and `remoteSha` are `null`. The
  blocked result still echoes the user message, the computed `finalMessage`/`trailer` and the
  `policy` snapshot (`autonomous: false`, `projectConfigured` from config). For denials that occur
  after the read-only inspection (for example a branch/path denial), `head` and `upstream` may be
  populated, but `files` stays empty and `planDigest` stays `null`.
- For policy/content/state denials it returns `allowed: false` with `blockedReasons` instead of
  throwing; malformed arguments and unexpected internal errors still throw.
- When autonomy is enabled the preview ends with a live `ls-remote` fast-forward check, so it may
  fail with a network `GIT_*` error instead of a blocked reason; the plan is never persisted or
  reusable, and `git_upload` always rebuilds it.
- Result fields:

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
  "message": "the user message",
  "finalMessage": "the user message\n\nDSH-Autonomous-Upload: project=example-site workspace=preview branch=feature/preview",
  "trailer": "DSH-Autonomous-Upload: project=example-site workspace=preview branch=feature/preview",
  "upstream": { "ahead": 0, "behind": 0 },
  "remoteSha": "<40 hex or null>",
  "planDigest": "<64 hex>",
  "readOnly": true,
  "writePolicy": "autonomous",
  "executable": false
}
```

A blocked plan has `allowed: false`, populated `blockedReasons: [{ code, message }]`,
`files: []` and `planDigest: null`.

### 5.2 `git_upload` (commit + push + verify)

1. Acquires the project/workspace write lock shared with the HMAC tools
   (`"<projectId>-<workspaceId>"`), so autonomous and manual writes cannot interleave.
2. Builds the same plan freshly: repository identity, branch, upstream state, path policy,
   exact content SHA-256, secret scan, live remote SHA.
3. Writes the exact allowlist into a temporary index and creates the commit; only the listed
   regular files enter the commit, and the real index stays clean (`read-tree` sync).
5. Repos to `origin` with a non-force, non-tag, branch-only refspec and verifies the pushed
   commit by a live `ls-remote` of the branch.
6. Appends one audit record (`decision: "allowed"` only after remote verification).

Result fields (`projectLabel` is added by the tool layer, not by the service):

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

`trailer` is `null` when `commitTrailer: false`. `remoteShaBefore` is `null` when the branch did
not exist on `origin` yet. The tool has a 120 s timeout (the plan tool has 60 s).

Failure semantics:

- Every denial or failure throws a `GitManagerError`; the tool never reports a partial success.
  This includes `AUTONOMOUS_DISABLED` when the switch is off: the call fails before touching the
  repository or the remote (and before acquiring the write lock).
- If the push fails **after** the commit was created, the error is `PUSH_FAILED_AFTER_COMMIT` with
  details `{ commitSha, remoteShaBefore, exitCode, stderr, reason }`:
  - `exitCode` is the failed Git exit code (or `null` when unavailable);
  - `stderr` is redacted by the Git runner (`redactText`) and then truncated to 1000 characters;
    it is **not** written to the audit log and does not contain file content;
  - `reason` is the underlying code (for example `NON_FAST_FORWARD`, `REMOTE_SHA_MISMATCH`,
    `PUSH_VERIFY_FAILED`, `GIT_FAILED`, `GIT_TIMEOUT`).
  When `reason` is `PUSH_VERIFY_FAILED` the push command itself may have succeeded but the
  post-push `ls-remote` verification did not match; inspect the remote branch SHA and the local
  commit before choosing the next step. There is **no rollback, no amend and no automatic retry**:
  the local commit stays so it can be inspected, and the operator decides what to do next.
- An aborted operation (`ABORTED`, e.g. the call signal fired) is propagated as `ABORTED` and is
  not wrapped into `PUSH_FAILED_AFTER_COMMIT`; use the audit log to see whether a commit was
  created before the abort.
- The plugin never runs `git reset`, `git revert`, `git rebase`, `git merge` or a force push.

## 6. Policy and guardrail checklist

Before the policy checks, the service runs a read-only repository inspection (identity, HEAD,
status) to obtain the branch and upstream counters; disabled autonomy is answered before any Git
access. `git_upload` additionally acquires the shared write lock before building the plan
(§6.3).

### 6.1 Policy phase (order as evaluated)

| # | Check | Failure code |
|---|---|---|
| 1 | autonomy enabled in config | `AUTONOMOUS_DISABLED` |
| 2 | project is not `example-paper` | `PROJECT_WRITE_FORBIDDEN` |
| 3 | project has an `autonomous.projects` entry | `AUTONOMOUS_PROJECT_NOT_ALLOWED` |
| 4 | current branch equals the registered branch | `BRANCH_MISMATCH` |
| 5 | current branch is in the configured `branches` | `AUTONOMOUS_BRANCH_NOT_ALLOWED` |
| 6 | branch is not protected (defence in depth; config already rejects it) | `PROTECTED_BRANCH` |
| 7 | `requireUpstreamInSync: true` and local is not ahead | `UNPUSHED_COMMITS_PRESENT` |
| 8 | local is not behind the remote | `REMOTE_AHEAD` |

### 6.2 File/commit phase (plan stage, in order)

| # | Check | Failure code |
|---|---|---|
| 9 | every path matches a configured `pathPrefixes` entry (when present) | `AUTONOMOUS_PATH_NOT_ALLOWED` |
| 10 | repository identity (root, common dir, origin, anchor, no push URL/rewrite) | `REPO_*` / `ORIGIN_*` / `ANCHOR_MISMATCH` |
| 11 | current branch equals the registered branch (re-checked by the write service) | `BRANCH_MISMATCH` |
| 12 | real index is clean before writing | `STAGED_CHANGES_PRESENT` |
| 13 | no `index.lock` / merge/rebase/cherry-pick/revert/bisect state | `REPOSITORY_BUSY` |
| 14 | no conflicted files | `CONFLICTED_WORKTREE` |
| 15 | path is not sensitive (`.env*`, keys, credentials, …) | `SENSITIVE_PATH_BLOCKED` |
| 16 | exact regular files, inside the repo, changed/untracked, within the per-file size cap | `FILE_NOT_CHANGED` / `UNSAFE_FILE_TYPE` / `PATH_OUTSIDE_ALLOWLIST` / `FILE_NOT_FOUND` / `FILE_TOO_LARGE` |
| 17 | secret scan of the exact bytes that would be committed | `SECRET_CONTENT_DETECTED` |
| 18 | hooks/filters/attributes cannot transform content | `FILTER_CONFIGURED` / `HOOKS_CONFIGURED` / `ATTRIBUTE_RISK` |
| 19 | file count ≤ `maxFiles` | `AUTONOMOUS_TOO_MANY_FILES` |
| 20 | total bytes ≤ `maxTotalBytes` | `AUTONOMOUS_TOTAL_SIZE_EXCEEDED` |
| 21 | remote branch is still at the live SHA and the push is a fast-forward | `REMOTE_SHA_MISMATCH` / `NON_FAST_FORWARD` |

The plan stage ends with a digest of the planned commit; the result is advisory and process-local:
`git_upload` always rebuilds the plan from scratch instead of trusting a previous preview.

### 6.3 Upload phase (only `git_upload`)

| # | Check | Failure code |
|---|---|---|
| 22 | no other plugin write holds the project/workspace lock (acquired before the plan) | `WRITE_BUSY` |
| 23 | all checks above pass again on the fresh plan | as listed above |
| 24 | temporary index contains exactly the allowlisted paths | `UNEXPECTED_STAGED_FILES` |
| 25 | post-commit parent equals the planned HEAD | `COMMIT_PARENT_MISMATCH` |
| 26 | post-commit repository is not conflicted | `COMMIT_VERIFY_FAILED` |
| 27 | push succeeds (non-force, non-tag, branch ref only) | wrapped as `PUSH_FAILED_AFTER_COMMIT` |
| 28 | remote branch SHA after push equals the new commit (live `ls-remote`) | `PUSH_VERIFY_FAILED` → wrapped as `PUSH_FAILED_AFTER_COMMIT` (`reason: "PUSH_VERIFY_FAILED"`) |

`git_upload` checks the write lock after argument validation and the `AUTONOMOUS_DISABLED` check,
so a disabled or malformed call never touches the lock, the repository or the remote.

**Project-policy note.** The v2.0 project write policy (`example-site` FREEZE, feature-only
rules, `example-paper` status-only) applies to the HMAC approval tools. Autonomous upload is
authorized by the explicit per-project `autonomous.projects` entry instead: `example-paper`
stays hard-blocked and protected branches stay blocked, but enabling autonomy for another project
intentionally permits the named branch even where the v2.0 approval path is frozen. Treat the
`autonomous` block itself as a write authorization that a human must decide and review.

Guardrails that the plugin does not offer (by design): force push, tag push, branch creation,
ref deletion, history rewrite/merge/rebase, deletion or rename commits, an implicit `main`
target, or an OS-level sandbox against raw `git`/`pwsh`.

## 7. Secret-content scan

`autonomous.secretScan` defaults to `true` and is applied to the exact bytes that would be
committed (after attribute/filter checks). The plugin reports `{ path, pattern }` only — never the
matched content or a line number. High-confidence patterns:

- `-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----`
- `\bgh[pousr]_[A-Za-z0-9]{36}\b`
- `\bgithub_pat_[A-Za-z0-9_]{22,255}\b`
- `\bAKIA[0-9A-Z]{16}\b`
- `\bAIza[0-9A-Za-z_-]{35}\b`
- `\bxox[baprs]-[A-Za-z0-9-]{10,}\b`

On a match the call fails with `SECRET_CONTENT_DETECTED` before the commit is created. In
`git_upload` the error details carry `{ path, pattern }`; `git_upload_plan` reports it as a
blocked reason with only `{ code, message }` (the plan result shape never includes file paths of
denied content). The scan is a heuristic for obvious credentials, not a data-loss-prevention
system: a custom secret format or an encoded secret is not detected.

## 8. Error codes

New codes in v2.1:

| Code | Meaning |
|---|---|
| `AUTONOMOUS_DISABLED` | autonomous mode is off in config |
| `AUTONOMOUS_PROJECT_NOT_ALLOWED` | project has no `autonomous.projects` entry |
| `AUTONOMOUS_BRANCH_NOT_ALLOWED` | current branch is not in the configured `branches` |
| `AUTONOMOUS_PATH_NOT_ALLOWED` | path does not match any configured `pathPrefixes` |
| `AUTONOMOUS_TOO_MANY_FILES` | allowlist exceeds `maxFiles` |
| `AUTONOMOUS_TOTAL_SIZE_EXCEEDED` | allowlist exceeds `maxTotalBytes` |
| `PROJECT_WRITE_FORBIDDEN` | `example-paper` (hard block) |
| `SECRET_CONTENT_DETECTED` | secret scan matched a high-confidence pattern |
| `UNPUSHED_COMMITS_PRESENT` | local branch is ahead of upstream |
| `REMOTE_AHEAD` | remote branch has commits not present locally |
| `PUSH_FAILED_AFTER_COMMIT` | commit exists locally but the push failed |

Reused v2.0 codes include `INVALID_CONFIG`, `INVALID_ARGUMENT`, `UNKNOWN_PROJECT`,
`UNKNOWN_WORKSPACE`, `WORKSPACE_REQUIRED`, `PROTECTED_BRANCH`, `SENSITIVE_PATH_BLOCKED`,
`UNSAFE_FILE_TYPE`, `FILE_NOT_CHANGED`, `FILE_TOO_LARGE`, `PATH_OUTSIDE_ALLOWLIST`, `FILE_NOT_FOUND`,
`STAGED_CHANGES_PRESENT`, `REPOSITORY_BUSY`, `CONFLICTED_WORKTREE`, `WRITE_BUSY`, `BRANCH_MISMATCH`,
`ORIGIN_MISMATCH`, `ANCHOR_MISMATCH`, `REPO_*`, `STATE_CHANGED`, `NON_FAST_FORWARD`,
`REMOTE_SHA_MISMATCH`, `UNEXPECTED_STAGED_FILES`, `COMMIT_PARENT_MISMATCH`, `COMMIT_VERIFY_FAILED`,
`FILTER_CONFIGURED`, `HOOKS_CONFIGURED`, `ATTRIBUTE_RISK`, `GIT_*`, `ABORTED`, `INTERNAL_ERROR`.

`git_upload_plan` returns blocking policy/content/state codes as `blockedReasons` (all
`AUTONOMOUS_*` and `REPO_*` codes plus the write-service blocking list above); argument errors
(`INVALID_ARGUMENT`), Git failures and unexpected internal errors still throw. `git_upload` throws
every one of them. `PUSH_VERIFY_FAILED` is an internal write-service code that surfaces only as
the `reason` detail inside `PUSH_FAILED_AFTER_COMMIT`.

## 9. Audit records and how to query them

Both autonomous tools append to the same hash-chained audit log as the v2.0 tools
(`<auditDir>/<projectId>/<YYYY-MM>.jsonl`). Records include `tool`,
`operation` (`autonomous-upload-plan` / `autonomous-upload`), `decision` (`allowed` / `denied`),
`autonomous: true`, `projectId`, `workspaceId`, `sessionId`, `durationMs`, and where applicable
`planDigest`, `commitSha`, `remoteSha`, `remoteShaBefore`, `remoteRef`, `pushed` and `reason`.

Rules:

- `git_upload` records `allowed` only after the remote SHA verification passes; its `remoteSha`
  audit field is the verified post-push SHA (`remoteShaAfter` in the tool result).
- A commit-then-push-failure records `denied` with `reason: "PUSH_FAILED_AFTER_COMMIT"`, the local
  `commitSha` and `remoteShaBefore`.
- `git_upload_plan` records `allowed` for `allowed: true` and `denied` for blocked plans; the
  denied `reason` is the first blocked reason code (for example `AUTONOMOUS_DISABLED`).
- No file content, secret value, token, Git stderr or full path of a sensitive file is written to
  the audit. Audit failure is fail-closed like the v2.0 tools.

Query the chain read-only with the always-on tool:

```text
git_audit_query { projectId: "example-site", limit: 50 }
git_audit_query { limit: 20, since: "2026-10-28T00:00:00.000Z" }
```

The response verifies `prevHash`/`hash` per file. `chainOk: false` and `brokenAt` identify the
first altered record; the audit log is tamper-evident, not tamper-proof (a same-user process with
wider permissions can rewrite it).

## 10. Risks and limitations

- **ADVISORY_ONLY / not an OS boundary.** The plugin and the agent run as the same Windows user.
  Raw `git` or `pwsh` commands, a modified local config, or a same-user process can bypass every
  plugin guardrail. Autonomous mode removes the human approval file from the loop by design; the
  protection it provides is policy consistency, exact-content binding, fast-forward-only pushing,
  locking and audit — not privilege separation.
- **No real repository is enabled in v2.1.0.** `autonomous.enabled` stays `false` in the installed
  desktop profile until the user explicitly names a target project/branch and re-installs/reloads
  the configured profile. Enabling autonomy is a human decision, not a plugin default.
- **The autonomous config is the write authorization.** The v2.0 project policy (example-site
  FREEZE, feature-only rules, status-only example-paper) protects the HMAC approval tools, not autonomous
  upload. Configuring a project/branch in `autonomous.projects` intentionally allows that branch
  to be committed and pushed by the plugin without a human approval file, even for
  `example-site`. `example-paper` remains config-rejected and hard-blocked; protected
  branches remain blocked. Treat editing the `autonomous` block as authorizing writes.
- **Deletion/rename not supported.** Autonomous upload only adds/modifies regular files; deletion
  and rename commits remain in the manual approval flow.
- **No automatic recovery.** A failed push after a commit leaves the local commit in place by
  design; the plugin does not reset, amend, revert, rebase, merge or force push. Resolution is a
  human operation.
- **Path allowlist is not a sandbox.** `pathPrefixes` prevents accidental wide commits inside the
  plugin; a same-user process can still write anywhere in the worktree.
- **Branch allowlist is not GitHub branch protection.** Server-side branch protection, required
  reviews or CI rules are out of scope; the plugin only refuses its own pushes.
- **Secret scan is heuristic.** Only the listed high-confidence patterns are detected, on the
  exact bytes being committed; no content is echoed.
- **Audit is tamper-evident only.** An external append-only anchor is future work.
- **Network reads.** `git_upload_plan` and `git_upload` may run `ls-remote` (read-only) to bind and
  re-verify the live remote SHA; they never fetch, never update remote-tracking refs and never
  write the remote. A network failure makes the call fail instead of falling back to cached SHAs.
- **No concurrency beyond the plugin lock.** Two plugin writers serialize; external `git` is not
  coordinated.

## 11. Operations and rollback principles

Turning autonomy off (recommended first response):

1. Set `autonomous.enabled: false` (or delete the `autonomous` block) in the profile patch and
   restart/reload DSH. The two tools stay registered but are inert: every call is blocked with
   `AUTONOMOUS_DISABLED` before any repository or remote access, and the v2.0 tools continue to
   work unchanged.
2. Set `writeEnabled: false` as well if no plugin write should be possible at all; only read-only
   tools remain active.
3. Disable the whole plugin (`enabled: false`) or uninstall it if the autonomous tool names must
   disappear from the tool list entirely.

After a failure:

1. Do **not** force push and do not reuse or rewrite the commit blindly. Run `git_status` /
   `git_diff` / `git_commit_prepare` read-only tooling (or plain read-only Git commands) to inspect
   local state, and `git_remote_verify` to compare the remote SHA.
2. `PUSH_FAILED_AFTER_COMMIT` means a local commit exists that was never pushed. Either push it
   through the normal (manual or approved) path after inspection, or keep it locally; the plugin
   will not delete it.
3. `REMOTE_AHEAD` / `NON_FAST_FORWARD` means the remote moved. Re-sync manually (fetch + rebase or
   merge outside the plugin) or choose a different branch; the plugin never rewrites history.

Rolling back to v2.0.0-rc.1:

- Frozen v2.0 release tarball (keep it; do not overwrite):
  `C:\Users\you\releases\2.0.0-rc.1-20261027\local-dsh-git-manager-2.0.0-rc.1.tgz`
- SHA-256: `0A8F81D1B01250AD3E23A3179E583F757720F57022AD8C8A6D8FA2CD153AA9D4`
- Install that tarball into the profile again (`dsh plugin --profile <profile> add <tarball>
  --ignore-scripts`) and reload/restart DSH with `autonomous` removed from the plugin config; the
  v2.1.0 tarball stays in `releases/` for audit only.
- After rollback, only the eight read-only tools are registered unless `writeEnabled` /
  approval-key setup is restored.

Hard rule for autonomous operations: never `git push --force`, never rewrite/delete audited
commits, and never point autonomy at a repository/branch that is not explicitly named by the user.
