# DESIGN v2.1 — Autonomous Upload (`git_upload` / `git_upload_plan`)

> Owner: maintainers. Binding design contract for the v2.1 implementation.
> Status: implemented and verified. This public distribution ships the complete v2.1 feature
> set with a generic example registry and autonomy disabled by default.
> Package: `@local/dsh-git-manager` v2.1.0, built on the v2.0.0-rc.1 read-only foundation.

## 1. Goal

Add a **full-auto upload** capability to the existing Host plugin:

- one tool call performs: validate policy -> stage exact allowlist into a temporary index ->
  commit -> fast-forward push to `origin` -> verify remote SHA;
- no HMAC approval file / no human CLI step (that is what "autonomous" means here);
- every existing guardrail is kept: fixed project registry, exact path allowlist, per-file
  SHA-256, temporary index, clean-index requirement, protected-branch block, fast-forward-only,
  no force/tags/delete, write lock, hash-chained audit, post-push verification.

## 2. Non-goals

- Do not enable autonomy for any real repository in this round.
- Keep fixtures temporary; never touch a real repository during tests.
- Do not change existing v2.0 tools/behaviour (8 read-only tools + 4 HMAC write tools must keep
  working; their tests must stay green).
- No UI/client half in v2.1 (Host tools only).
- No history rewriting, no merge, no rebase, no force, no tag push, no branch creation.
- No support for file deletion / rename commits in v2.1 autonomous upload (regular-file
  add/modify only; deletion stays in the manual approval flow).

## 3. Package identity and compatibility

- package name stays `@local/dsh-git-manager`; version becomes `2.1.0`.
- entry `index.js` / `inject ['tools']` unchanged.
- `cordis.patch.yml` row id stays `dsh-git-manager` (desktop profile patch overrides it).
- The desktop profile config (`enabled: true`, `auditDir: C:\Users\you\.dsh\git-manager\audit`)
  must load unchanged: all new config is optional and **autonomous is disabled by default**.
- Read-only tools stay always-on. HMAC write tools stay conditional on `writeEnabled: true`.
  Autonomous tools (`git_upload_plan`, `git_upload`) are **always registered when the plugin is
  enabled**; each call re-checks config at runtime. With `autonomous.enabled: false` (default),
  `git_upload_plan` returns a blocked plan (`AUTONOMOUS_DISABLED`) and `git_upload` throws
  `AUTONOMOUS_DISABLED` — no write is possible until autonomy is explicitly configured and
  enabled. This keeps the capability inspectable/diagnosable after installation while remaining
  inert by default.

## 4. Config schema (strict validation)

Raw plugin config gains one optional key `autonomous`:

```yaml
autonomous:
  enabled: false                 # boolean, default false
  requireUpstreamInSync: true    # boolean, default true
  secretScan: true               # boolean, default true
  commitTrailer: true            # boolean, default true
  maxTotalBytes: 26214400        # int, 1024..104857600, default 25 MiB
  projects:
    example-site:              # key must be a registered projectId
      branches:                  # required, non-empty, unique, exact branch names
        - feature/preview
      pathPrefixes:              # optional; when present every upload path must match a prefix
        - apps/
        - tests/
        - docs/reports/
      maxFiles: 50               # optional int 1..100, default 100
```

Validation rules (throw `GitManagerError('INVALID_CONFIG', ...)` at plugin load):

- `autonomous` must be a plain object; unknown keys rejected (`INVALID_CONFIG`).
- booleans type-checked; `maxTotalBytes` integer in range.
- `projects` keys must exist in `PROJECT_IDS`; unknown project id rejected.
- `example-paper` MUST be rejected at config load (`INVALID_CONFIG`): that project is
  explicitly "DSH must not write" (hard block `PROJECT_WRITE_FORBIDDEN` at runtime too).
- `branches` required non-empty array of unique non-empty strings; each must match
  `^[A-Za-z0-9._\/-]{1,200}$`, no leading/trailing `/`, no `//`, no `..`, no `.lock` suffix;
  `isProtectedBranch(name)` true -> reject config.
- `pathPrefixes` optional array 1..50 of repo-relative prefixes; may end with `/`; reject
  absolute paths, `..` segments, `.git` segments, control chars, NUL; normalize backslashes to `/`.
- `maxFiles` optional integer 1..100.
- Existing keys (`enabled`, `writeEnabled`, `auditDir`, `approvalDir`, timeouts, byte limits)
  keep their current validation/defaults.

## 5. Runtime policy (autonomous upload only)

`evaluateAutonomousPolicy(project, workspace, config, { branch, status })` returns a frozen
policy decision. Checks, in order, each producing a `GitManagerError` code:

1. `!config.autonomous.enabled` -> `AUTONOMOUS_DISABLED`
2. `project.id === 'example-paper'` -> `PROJECT_WRITE_FORBIDDEN`
3. `project.id` not in `autonomous.projects` -> `AUTONOMOUS_PROJECT_NOT_ALLOWED`
4. current branch (already must equal `workspace.branch`) not in configured `branches` ->
   `AUTONOMOUS_BRANCH_NOT_ALLOWED`
5. `isProtectedBranch(branch)` -> `PROTECTED_BRANCH` (defence in depth; also rejected in config)
6. `requireUpstreamInSync && status.branch.ahead > 0` -> `UNPUSHED_COMMITS_PRESENT`
7. `status.branch.behind > 0` -> `REMOTE_AHEAD`

Autonomous calls pass `policyOverride: { mode: 'feature_only' }` to the reused write-service
prepare functions: an explicit `autonomous.projects` entry is the write authorization and
intentionally overrides the v2.0 project freeze / feature policy for that configured branch only.
`example-paper` remains hard-blocked and protected branches remain blocked; editing the
profile patch to configure a project is the human authorization step (documented as such).

Then, for the file allowlist (during `collectFiles` / upload service):

- each path must match one configured `pathPrefixes` entry when the array is present ->
  `AUTONOMOUS_PATH_NOT_ALLOWED`
- `isSensitivePath(path)` -> `SENSITIVE_PATH_BLOCKED` (existing code)
- file count > `maxFiles` -> `INVALID_ARGUMENT` (existing `FILE_COUNT` style; use
  `AUTONOMOUS_TOO_MANY_FILES`), total bytes > `maxTotalBytes` -> `AUTONOMOUS_TOTAL_SIZE_EXCEEDED`
- regular files only, no symlink, inside repo, changed/untracked status entry (existing checks)

`main`/`master`/`production`/`prod`/`gh-pages`/`release/*`/`deploy/*` are always blocked.

## 6. Tools

Both tools take the same arguments:

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["projectId", "paths", "message"],
  "properties": {
    "projectId": { "type": "string", "enum": ["example-site","example-app","example-model","example-paper"] },
    "workspaceId": { "type": "string" },
    "paths": { "type": "array", "minItems": 1, "maxItems": 100, "items": { "type": "string" } },
    "message": { "type": "string" }
  }
}
```

### 6.1 `git_upload_plan` (read-only diagnostic)

- Never writes the repository, never commits, never pushes. May call `ls-remote` (network read).
  When `autonomous.enabled` is false it returns immediately with `allowed:false` and
  `blockedReasons:[{code:'AUTONOMOUS_DISABLED'}]` (no Git write, no remote call).
- Returns a plan object; for policy/content/state denials returns `allowed: false` with
  `blockedReasons: [{ code, message }]` instead of throwing. Malformed arguments
  (`INVALID_ARGUMENT`) and unexpected internal errors still throw.

```json
{
  "ok": true,
  "kind": "autonomous-upload-plan",
  "projectId": "...", "workspaceId": "...",
  "branch": "...", "head": "<40 hex>", "origin": "https://github.com/...",
  "allowed": true,
  "blockedReasons": [],
  "policy": {
    "autonomous": true,
    "projectConfigured": true,
    "configuredBranches": ["..."],
    "matchedPathPrefixes": ["apps/"],
    "requireUpstreamInSync": true,
    "secretScan": true,
    "commitTrailer": true
  },
  "files": [{ "path": "src/a.ts", "size": 123, "sha256": "<64 hex>" }],
  "message": "user message",
  "finalMessage": "user message\n\nDSH-Autonomous-Upload: project=... workspace=... branch=...",
  "trailer": "DSH-Autonomous-Upload: project=... workspace=... branch=...",
  "upstream": { "ahead": 0, "behind": 0 },
  "remoteSha": "<40 hex or null>",
  "planDigest": "<64 hex>",
  "readOnly": true,
  "writePolicy": "autonomous",
  "executable": false
}
```

Blocked result has `allowed: false`, `blockedReasons` populated, `files: []`, `planDigest: null`.

### 6.2 `git_upload` (write, full auto)

- Acquires the same project/workspace write lock used by the HMAC tools (shared key
  `"<projectId>-<workspaceId>"`), so autonomous and manual writes cannot interleave.
- Re-runs the full plan freshly (context, policy, content hashes, secret scan, remote SHA)
  then executes commit via temporary index, then push, then verifies remote SHA == new HEAD.
- Returns:

```json
{
  "ok": true,
  "kind": "autonomous-upload",
  "projectId": "...", "workspaceId": "...", "branch": "...",
  "parentHead": "<40 hex>", "commitSha": "<40 hex>",
  "message": "final commit message",
  "trailer": "DSH-Autonomous-Upload: ...",
  "files": [{ "path": "...", "size": 0, "sha256": "..." }],
  "remoteName": "origin",
  "remoteRef": "refs/heads/...",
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

- Commit message = user message + (when `commitTrailer`) one blank line + trailer
  `DSH-Autonomous-Upload: project=<id> workspace=<id> branch=<branch>`.
- If the push fails **after** the commit was created: throw
  `GitManagerError('PUSH_FAILED_AFTER_COMMIT', ..., { commitSha, remoteShaBefore, exitCode, stderr })`
  (stderr has already passed through the Git runner's `redactText` and is then truncated to 1000
  chars; it is not written to the audit record).
  **No rollback, no amends, no retry** — the local commit stays for inspection.
- Any denial/failure throws a `GitManagerError` with the codes below; never reports success.

### 6.3 New error codes

`AUTONOMOUS_DISABLED`, `AUTONOMOUS_PROJECT_NOT_ALLOWED`, `AUTONOMOUS_BRANCH_NOT_ALLOWED`,
`AUTONOMOUS_PATH_NOT_ALLOWED`, `AUTONOMOUS_TOO_MANY_FILES`, `AUTONOMOUS_TOTAL_SIZE_EXCEEDED`,
`PROJECT_WRITE_FORBIDDEN`, `SECRET_CONTENT_DETECTED`, `UNPUSHED_COMMITS_PRESENT`, `REMOTE_AHEAD`,
`PUSH_FAILED_AFTER_COMMIT`.
Existing codes (`PROTECTED_BRANCH`, `SENSITIVE_PATH_BLOCKED`, `WRITE_BUSY`, `STAGED_CHANGES_PRESENT`,
`REPOSITORY_BUSY`, `BRANCH_MISMATCH`, `ORIGIN_MISMATCH`, `ANCHOR_MISMATCH`, ...) reused unchanged.

## 7. Secret-content scan (default on, `secretScan: true`)

Scanned on the exact bytes that would be committed (after attribute/filter checks). Never echo
matched content; report `{ path, pattern }` only. High-confidence patterns:

- `-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----`
- `\bgh[pousr]_[A-Za-z0-9]{36}\b`
- `\bgithub_pat_[A-Za-z0-9_]{22,255}\b`
- `\bAKIA[0-9A-Z]{16}\b`
- `\bAIza[0-9A-Za-z_-]{35}\b`
- `\bxox[baprs]-[A-Za-z0-9-]{10,}\b`

On match: throw `SECRET_CONTENT_DETECTED` with `{ path, pattern }` (no content, no line number).

## 8. Audit records (hash-chained, existing `AuditLog`)

Both tools append to the same audit dir. Records include:
`tool`, `operation` (`autonomous-upload-plan` / `autonomous-upload`), `decision`
(`allowed` / `denied`), `autonomous: true`, `projectId`, `workspaceId`, `sessionId`,
`durationMs`, and where applicable `planDigest`, `commitSha`, `remoteSha`, `remoteShaBefore`,
`pushed`, `reason`.

Rules: `git_upload` records `allowed` only after remote verification passes; a
commit-then-push-failure records `denied` with `reason: 'PUSH_FAILED_AFTER_COMMIT'` and the
`commitSha`. `git_upload_plan` records `allowed` for `allowed: true`, `denied` for blocked plans.

## 9. Code map (files to create / change)

| File | Change | Owner |
|---|---|---|
| `src/config.js` | parse/validate `autonomous` block; expose `config.autonomous` | implementation |
| `src/autonomous-policy.js` | new: config validation helpers, `evaluateAutonomousPolicy`, path-prefix matcher, secret scanner | implementation |
| `src/autonomous-service.js` | new: `createAutonomousService({ writeService, config, now })` with `plan()` / `upload()` | implementation |
| `src/autonomous-tools.js` | new: `git_upload_plan`, `git_upload` tool definitions + audit wrapper | implementation |
| `src/write-service.js` | tolerant refactor: optional `approvals`; `policyOverride` + `contentScanner` on prepare; expose `executePreparedCommit`, `executePreparedPush`, `inspect`; HMAC apply functions call the same executors (behaviour unchanged) | implementation |
| `src/plugin.js` | create write service always (`approvals` optional); register autonomous tools when the plugin is enabled (they self-gate on `autonomous.enabled`); validate approvalDir when writeEnabled or autonomous enabled | implementation |
| `src/errors.js` | no change required (codes are strings) | implementation |
| `src/tools.js`, `src/write-tools.js` | no change | implementation |
| `package.json` | version `2.1.0`, description update, keep scripts | maintainer |
| `cordis.patch.yml` | keep row id / disabled default; add commented autonomous example | maintainer |
| `test/autonomous-config.test.js`, `test/autonomous-service.test.js`, `test/autonomous-tools.test.js` | implementation-owned unit/integration tests | implementation |
| `test/acceptance/**` | independent acceptance matrix | independent verification |
| `README.md`, `QUICK_START.md`, `docs/AUTONOMOUS_UPLOAD.md`, `docs/API.md` | documentation | docs maintainers |

### Service contracts

```js
createAutonomousService({ writeService, config, now = () => new Date() })
  .plan({ project, workspace, paths, message, signal })   // never throws for BLOCKING_CODES
  .upload({ project, workspace, paths, message, signal }) // throws GitManagerError on denial/failure

createWriteService({ runGit, config, emptyHooksPath, approvals = undefined, policyFor = ..., now })
  .prepareCommit(project, workspace, { paths, message, signal, policyOverride, contentScanner })
  .executePreparedCommit(project, workspace, plan, { signal })        // no approval check
  .applyCommit(project, workspace, { approvalId, signal })            // approval path, unchanged
  .preparePush(project, workspace, { remoteRef, expectedRemoteSha, signal, policyOverride })
  .executePreparedPush(project, workspace, plan, { signal })          // no approval check
  .applyPush(project, workspace, { approvalId, signal })              // approval path, unchanged
  .inspect(project, workspace, { signal }) -> { branch, head, origin, status }
```

`BLOCKING_CODES` (plan() converts to `blockedReasons`): all `AUTONOMOUS_*`,
`PROJECT_WRITE_FORBIDDEN`, `PROTECTED_BRANCH`, `PROJECT_FROZEN`, `PROJECT_STATUS_ONLY`,
`WRITE_POLICY_BLOCKED`, `SECRET_CONTENT_DETECTED`, `SENSITIVE_PATH_BLOCKED`,
`UNPUSHED_COMMITS_PRESENT`, `REMOTE_AHEAD`, `FILE_NOT_CHANGED`, `FILE_TOO_LARGE`,
`UNSAFE_FILE_TYPE`, `PATH_OUTSIDE_ALLOWLIST`, `CONFLICTED_WORKTREE`, `STAGED_CHANGES_PRESENT`,
`REPOSITORY_BUSY`, `BRANCH_MISMATCH`, `ORIGIN_MISMATCH`, `ANCHOR_MISMATCH`, `REPO_*`.
`INVALID_ARGUMENT`, `GIT_*`, `INTERNAL_ERROR`, `ABORTED` still throw from `plan()`.

## 10. Acceptance matrix (independently owned, temp fixture repos only)

Fixtures: real temporary repo + real local bare remote (pattern in `test/write-fixture.js`),
fake runner for policy unit tests. **Never** touch the four example repositories.

| # | Case | Expected |
|---|---|---|
| P1 | clean feature branch, modified tracked file, allowed config | commit + push ok; remote SHA == commit SHA; audit chain ok |
| P2 | untracked regular file explicitly listed | ok |
| P3 | path outside configured `pathPrefixes` | `AUTONOMOUS_PATH_NOT_ALLOWED`, no commit |
| P4 | branch not in configured branches | `AUTONOMOUS_BRANCH_NOT_ALLOWED`, no commit |
| P5 | `main`/protected branch configured or current | rejected (`INVALID_CONFIG` / `PROTECTED_BRANCH`) |
| P6 | `example-paper` | config rejected; runtime `PROJECT_WRITE_FORBIDDEN` |
| P7 | `.env` / sensitive path | `SENSITIVE_PATH_BLOCKED`, no commit |
| P8 | fake PEM private key + fake `ghp_...` token content | `SECRET_CONTENT_DETECTED`, no commit, no content leak |
| P9 | remote advanced by another commit (non-fast-forward) | push blocked, remote unchanged, local commit stays, error code |
| P10 | concurrent upload (lock held) | `WRITE_BUSY`, no second commit |
| P11 | pre-staged changes in index | `STAGED_CHANGES_PRESENT`, no commit |
| P12 | `index.lock`/`MERGE_HEAD` present | `REPOSITORY_BUSY`, no commit |
| P13 | `git_upload_plan` | no ref/HEAD/index change, remote untouched, `readOnly: true` |
| P14 | local branch ahead of upstream (unpushed commits) | `UNPUSHED_COMMITS_PRESENT`, no commit |
| P15 | message too long / path traversal / `.git` path / duplicate / unchanged path | `INVALID_ARGUMENT` / path errors, no commit |
| P16 | commit trailer + `messageHash` binding + `commitTrailer:false` | trailer present/absent exactly |
| P17 | audit hash chain across plan+upload records | `git_audit_query`-style chain verification ok |
| P18 | `writeEnabled`/HMAC v2.0 regression + all baseline tests | green |

## 11. Verification commands

```powershell
# baseline + new suites (needs wider sandbox because Node child_process pipes are required)
cd "C:\path\to\workspace\dsh-git-manager"
node --test
node scripts/static-check.mjs
```

Full-suite runtime is ~3 minutes; run once per milestone, not per edit.

## 12. Security honesty (must appear in docs / final report)

- The plugin still runs as the same Windows user as the Agent; this is **ADVISORY_ONLY** for a
  determined same-user bypass (`pwsh` + raw `git`). Autonomous mode removes the human approval
  file from the loop by design; it is not an OS security boundary.
- Guardrails that do hold: fixed registry, branch/path allowlists, protected-branch block,
  exact content hashes, clean index, temp index isolation, fast-forward-only, no force/tags/
  delete, secret scan, write lock, hash-chained audit, post-push remote verification.
- No real repository is enabled by default; `autonomous.enabled` stays `false` in the
  default profile config until the user names a target branch.

## 13. Ownership / write scopes

- maintainers: design contract, packaging, install and live verification, release notes.
- implementation: `src/**` and `test/autonomous-*.test.js` (+ additive `test/helpers.js` changes).
- independent verification: `test/acceptance/**` only; must not edit `src/**` or implementation tests.
- docs: `README.md`, `QUICK_START.md`, `docs/**`, `scripts/package-release.mjs`.
- Nobody writes outside the package directory; maintainer-only material stays out of the public tree.
