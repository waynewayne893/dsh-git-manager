# DSH Git Manager V2 — Quick Start

> **ADVISORY_ONLY prototype.** The approval key, approval files and plugin checks are not a
> production permission boundary. Do not enable writes on the daily desktop profile and do not
> point them at real GitHub until a separate security decision is made.
>
> v2.1 adds an **opt-in autonomous upload** path that removes the human approval file from the
> loop by design. It is disabled by default and **no real repository is enabled for autonomous
> upload in this release**.
>
> This is the **public distribution copy** with a generic example registry: edit
> `src/project-registry.js` (paths, origins, anchor commits, worktrees/branches) before any
> real use, and remember that enabling autonomy is an explicit write authorization.

## 1. Current safe state

- Eight read-only tools are always registered.
- Four write tools are conditional on `writeEnabled: true`:
  `git_commit_prepare`, `git_commit_apply`, `git_push_prepare`, `git_push_apply`.
- Two autonomous tools are registered whenever the plugin is enabled:
  `git_upload_plan`, `git_upload`. They are **inert by default**: until
  `autonomous.enabled: true` is configured, the plan returns `allowed:false` with
  `AUTONOMOUS_DISABLED` and the upload throws `AUTONOMOUS_DISABLED` before any repository or
  remote access. The switch is independent of `writeEnabled`.
- `writeEnabled` and `autonomous.enabled` both default to `false`; no write is possible by default.
- Disable the plugin after local testing; this public distribution does not ship a preconfigured profile.
- Real project policies (v2.0 approval tools) block example-site FREEZE, example-app/example-model `main`, and
  example-paper status-only. Autonomous upload uses its own explicit per-project allowlist (see §5), which
  intentionally overrides the v2.0 project freeze for the branch it names; `example-paper`
  stays hard-blocked and protected branches stay blocked.

## 2. Generate a Proposal (read-only)

Use the plugin-enabled profile:

```text
git_update_prepare { projectId, workspaceId? }
git_update_proposal_inspect { proposalId }
```

The Proposal is metadata-only for untracked files. It is not a commit authorization and its digest
does not verify untracked content.

## 3. Approve and commit in an isolated environment

First create a commit plan with the write tools enabled:

```text
git_commit_prepare {
  projectId,
  workspaceId?,
  paths: ["exact/file/a.ts", "exact/file/b.ts"],
  message: "feat: precise change"
}
```

Save the returned plan JSON. A human with the approval secret runs:

```powershell
$env:DSH_GIT_MANAGER_APPROVAL_KEY = '<at least 32 random bytes>'
node scripts/approve-git-plan.mjs `
  --plan .\commit-plan.json `
  --approval-dir C:\Users\<you>\.dsh\git-manager\approvals `
  --ttl-minutes 10
```

Then apply:

```text
git_commit_apply { projectId, workspaceId?, approvalId: "apr-..." }
```

Apply revalidates the exact files, content SHA-256, message, HEAD, branch, attributes and
approval. The approval is one-time and consumed before writing.

For a test only, use a temporary fixture repository and an isolated approval directory. Never use a
real project for the first write.

## 4. Approve and push in an isolated environment

After the approved commit exists:

```text
git_push_prepare {
  projectId,
  workspaceId?,
  remoteRef: "refs/heads/feature/example",
  expectedRemoteSha: "<live SHA or omit for a new branch>"
}
```

Save the push plan and approve it with the same CLI:

```powershell
node scripts/approve-git-plan.mjs --plan .\push-plan.json --approval-dir <approval-dir>
```

Then:

```text
git_push_apply { projectId, workspaceId?, approvalId: "apr-..." }
```

Push is origin-only, fast-forward-only, branch-ref-only; no force, tags, deletion or `main`.

## 5. Autonomous upload (v2.1) / 自主上传（v2.1）

Autonomous upload performs **validate policy → stage exact allowlist → commit → fast-forward push
→ verify remote SHA** in one tool call, with no HMAC approval file and no human CLI step. Both
tools are visible as soon as the plugin is enabled, but they cannot write until autonomy is turned
on explicitly. Turn it on only for a project branch the user explicitly names, and only after a
manual/approved run has been validated on a fixture repository.

> **Enabling = authorizing autonomous writes.** Adding a project/branch to `autonomous.projects`
> and setting `autonomous.enabled: true` is an **explicit write authorization without human
> approval** for those branches. It intentionally overrides the v2.0 project policy for that
> project/branch (including the `example-site` FREEZE and the example-app/example-model feature-only default).
> `example-paper` remains hard-blocked, protected branches remain blocked, and the
> `pathPrefixes` allowlist and secret scan still apply. Review the change before enabling it in a
> profile patch, and keep autonomy off until the user has named the target branch.

### 5.1 Enable in a profile patch

```yaml
# profile patch row config — example only; autonomy is disabled by default
- insert:
    - id: dsh-git-manager
      name: '@local/dsh-git-manager'
      disabled: false
      config:
        enabled: true
        auditDir: 'C:\Users\you\.dsh\git-manager\audit'
        autonomous:
          enabled: true                 # master switch for git_upload_plan / git_upload
          requireUpstreamInSync: true   # reject when local branch is ahead of origin
          secretScan: true              # scan exact commit bytes for high-risk secrets
          commitTrailer: true           # append "DSH-Autonomous-Upload: ..." trailer
          maxTotalBytes: 26214400       # 25 MiB total allowlist cap
          projects:
            example-site:
              branches: ['feature/preview']     # exact, non-protected branch names
              pathPrefixes: ['apps/', 'tests/', 'docs/reports/']  # optional allowlist
              maxFiles: 50              # optional, 1..100
```

Rules of thumb:

- `branches` is required per project and must name exact branches; `main`/`master`/`release/*` etc.
  are rejected.
- `pathPrefixes` is optional but strongly recommended: when present, every uploaded path must
  start with one of the prefixes.
- `maxFiles` / `maxTotalBytes` keep one call bounded (≤100 files, ≤100 MiB).
- `example-paper` is rejected in config (that project must not be written).
- Restart/reload DSH after changing the patch; config is re-checked at call time, so a stale
  process keeps the old policy. Before the block is applied and DSH restarted, every autonomous
  call is blocked with `AUTONOMOUS_DISABLED` (zero side effects) — that is the expected safe
  default, not an error to work around.

### 5.2 Preview first with `git_upload_plan` (read-only)

```text
git_upload_plan {
  projectId: "example-site",
  workspaceId: "preview",
  paths: ["apps/web/src/example.ts", "docs/reports/example.md"],
  message: "feat: example autonomous change"
}
```

`git_upload_plan` never stages, commits, pushes or moves refs. It returns `allowed: true` with the
exact files (`size`, `sha256`), `finalMessage`, `trailer`, `upstream`, `remoteSha`, `planDigest`, or
`allowed: false` with `blockedReasons: [{ code, message }]`. Common blockers: branch not allowed
(`AUTONOMOUS_BRANCH_NOT_ALLOWED`), path outside prefixes (`AUTONOMOUS_PATH_NOT_ALLOWED`),
sensitive path (`SENSITIVE_PATH_BLOCKED`), unpushed commits (`UNPUSHED_COMMITS_PRESENT`), remote
ahead (`REMOTE_AHEAD`), dirty index (`STAGED_CHANGES_PRESENT`), repository busy
(`REPOSITORY_BUSY`). `WRITE_BUSY` only applies to `git_upload` (the preview does not take the write
lock). Network/`ls-remote` failures throw `GIT_*` instead of a blocked plan. Fix the state first;
do not work around a block.

### 5.3 Upload with `git_upload`

Same arguments as `git_upload_plan`:

```text
git_upload {
  projectId: "example-site",
  workspaceId: "preview",
  paths: ["apps/web/src/example.ts"],
  message: "feat: example autonomous change"
}
```

The tool re-runs the whole plan from scratch (it never trusts the earlier preview), commits only
the listed regular files through a temporary index, pushes to `origin` with a
fast-forward-only branch refspec, and returns success only after verifying the remote SHA equals
the new commit. It shares one write lock with the v2.0 `git_commit_apply`/`git_push_apply` tools,
so autonomous and manual writes cannot interleave. The call has a 120 s timeout (the plan preview
60 s) and may run a short network round-trip for `ls-remote`. If autonomy is not enabled, the call
throws `AUTONOMOUS_DISABLED` before touching the repository or the remote.

### 5.4 Failure handling

| Symptom / code | Meaning | What to do |
|---|---|---|
| `PUSH_FAILED_AFTER_COMMIT` | commit was created locally, push failed (remote moved, auth, network, or post-push verification mismatch — see `reason`, e.g. `PUSH_VERIFY_FAILED`) | **Inspect, do not force.** The local commit stays (error carries `commitSha`, `remoteShaBefore`, `reason`). For `PUSH_VERIFY_FAILED` the push may actually have landed — compare the remote SHA before retrying. Reconcile manually or push later through the approved path; the plugin never rolls back or retries. |
| `REMOTE_AHEAD` / `NON_FAST_FORWARD` | remote branch moved; not a fast-forward | Fetch and reconcile manually outside the plugin, or pick another allowed branch. Never `git push --force`. |
| `UNPUSHED_COMMITS_PRESENT` | local branch ahead of upstream and `requireUpstreamInSync: true` | Push/reconcile those commits outside autonomy first, then retry. |
| `AUTONOMOUS_*` (`BRANCH`/`PATH`/`PROJECT_NOT_ALLOWED`, `TOO_MANY_FILES`, `TOTAL_SIZE_EXCEEDED`) | policy/config denial | Adjust config after explicit user decision; do not weaken the allowlist to "make it pass". |
| `SECRET_CONTENT_DETECTED` | scan matched a high-confidence secret pattern | Remove/rotate the secret; the plugin reports only `{path, pattern}` and never echoes content. |
| `SENSITIVE_PATH_BLOCKED` | `.env*`, keys, credentials and similar are never uploaded | Remove the path from the request. |
| `STAGED_CHANGES_PRESENT` / `REPOSITORY_BUSY` | real index dirty / `index.lock` or merge state present | Stop the other Git operation or unstage manually; check with `git_status` / `git_repo_inspect`. |
| `WRITE_BUSY` | another plugin write holds the project lock | Wait for it to finish; do not kill the process. |
| `INVALID_ARGUMENT` | bad path/message/duplicate/unchanged file | Fix the argument; `git_upload_plan` can be used to see `files[].sha256`. |

After any autonomous failure, inspect with read-only tools or plain read-only Git commands
(`git_status`, `git_diff`, `git_remote_verify`). Do not rewrite or delete the local commit the
plugin left behind; it is the evidence trail and is linked from the audit log.

### 5.5 Turn autonomy off

1. Set `autonomous.enabled: false` (or delete the `autonomous` block) in the profile patch.
2. Restart/reload DSH. `git_upload_plan` and `git_upload` stay registered but are now inert: every
   call is blocked with `AUTONOMOUS_DISABLED` and has zero side effects. The eight read-only tools
   keep working and the v2.0 write tools follow `writeEnabled` as before.
3. Set `writeEnabled: false` too if no plugin write should be possible at all; to remove the
   autonomous tools from the tool list entirely, disable the plugin (`enabled: false`) or
   uninstall it.
4. Review the audit chain with `git_audit_query { projectId, limit }`.

### 5.6 Roll back to v2.0.0-rc.1

Keep the frozen v2.0 tarball; do not overwrite it:

```text
C:\Users\you\releases\2.0.0-rc.1-20261027\local-dsh-git-manager-2.0.0-rc.1.tgz
SHA-256 0A8F81D1B01250AD3E23A3179E583F757720F57022AD8C8A6D8FA2CD153AA9D4
size    98920 bytes
```

Procedure:

1. Close DSH, verify the tarball SHA-256 above (`Get-FileHash <tarball> -Algorithm SHA256`).
2. Reinstall the frozen tarball into the profile
   (`dsh plugin --profile <profile> add <absolute tarball> --ignore-scripts`) and remove the
   `autonomous` block from the plugin config.
3. Confirm the profile dependency points at the `2.0.0-rc.1` tarball (not a dev-source `link:`),
   restart DSH, and check that `git_upload_plan`/`git_upload` are absent while the v2.0 tools are
   back.

## 6. What is still required before production

1. Replace the advisory HMAC approval with a real separately-authenticated approval authority, and
   decide the autonomous policy as a deliberate user decision (no default-on autonomy).
2. Establish an OS/DSH execution boundary so raw `pwsh`/Git cannot bypass the plugin. Autonomous
   upload removes the human approval file from the loop; without this boundary it remains
   ADVISORY_ONLY, not a security control.
3. Add explicit approval UI/CLI identity, one-time nonce storage with tamper resistance and
   durable, external audit anchoring.
4. Register your own feature branch/workspace policy in `src/project-registry.js` (the examples bind `main`).
5. Re-run the full local regression and acceptance matrix, then obtain human release approval.
6. Explicitly enable autonomy for one named project/branch only after (1)–(5).

**Do not enable autonomy for a real repository, do not push real GitHub repositories, and do
not claim production approval or OS-level security capability.**
