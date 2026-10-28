# P4/P5 — Approval, Commit and Push Architecture

> **Security classification: ADVISORY_ONLY.**
>
> This is an isolated, approval-gated prototype. It is **not** a production permission
> boundary. The plugin runs as the same Windows user as the DSH agent, the generic `pwsh`/`write`
> tools remain available, and Git can be invoked outside the plugin. No ACL, service account,
> approval policy or DSH global permission was changed in this sprint.
>
> Do not describe `approvalStatus`, a plugin button, a plan digest or an approval file as a
> mandatory execution boundary. They are enforceable only against the plugin's own write path.

---

## 1. Implemented tools

### Always available (8 read-only)

```text
git_repo_inspect
git_status
git_remote_verify
git_branch_verify
git_diff
git_audit_query
git_update_prepare
git_update_proposal_inspect
```

### Registered only when `writeEnabled: true` (4)

```text
git_commit_prepare       read-only plan / content hashes
git_commit_apply         approval-gated write
git_push_prepare         read-only remote/ref plan
git_push_apply           approval-gated write
```

`writeEnabled` defaults to `false`. The desktop profile is not installed or enabled by this
sprint. The lab profile is disabled at the end of every test run.

---

## 2. Approval architecture

### Trust boundary

- The approval signer is a **separate human-run CLI**, not a model-facing tool.
- `scripts/approve-git-plan.mjs` reads a plan JSON, takes
  `DSH_GIT_MANAGER_APPROVAL_KEY` (at least 32 bytes) from the human environment, signs the
  binding, and writes `<approvalDir>/<approvalId>.json`.
- The plugin only verifies signatures; it does not expose an issue/approve tool.
- The secret is never written to the approval file, audit log, plan, or source.
- This separation is **advisory**: the same OS user can read the environment and run Git
  directly. There is no OS-level isolation.

### One-time token binding

An approval binds:

```text
kind (commit|push)
projectId / workspaceId / repositoryGroup
branch / HEAD
planDigest
exact allowlist files + content SHA-256 + sizes
commit message + message hash
remoteName / remoteUrl / remoteRef / expectedRemoteSha / newHead
issuedAt / expiresAt
HMAC-SHA256 signature
```

- Approval IDs are UUID-based (`apr-...`).
- Expiry defaults to 10 minutes.
- `used/<approvalId>.used` is created with `open(..., 'wx')`, which is atomic on the local
  filesystem; a second process gets `APPROVAL_REPLAY`.
- A project/workspace lock file (`locks/*.lock`) prevents two plugin writes from overlapping.
  A stale lock requires manual inspection; there is no automatic stale-lock deletion.
- Apply re-runs prepare and compares the fresh binding; a changed HEAD, branch, file content,
  remote SHA or message produces `APPROVAL_STATE_MISMATCH`.
- The approval is consumed **before** the write. A failed write cannot reuse it.

### What this does not prove

- It does not prove the user approved in a separate security domain.
- It does not prevent raw `git` or `pwsh` writes.
- It does not prevent a same-user process from changing the approval directory.
- It does not establish an append-only audit or a tamper-proof approval store.

---

## 3. Commit workflow

### Prepare

`git_commit_prepare({ projectId, workspaceId?, paths, message })`

1. Validates repository root, common dir, branch, HEAD, origin and anchor.
2. Requires a clean real index (no pre-staged unrelated files).
3. Normalizes the exact file allowlist; rejects:
   - absolute paths, `..`, `.git`, empty segments, control characters;
   - sensitive paths (`.env*`, PEM/KEY, `id_*`, credentials, `.ssh`, `.aws`, etc.);
   - directories, symlinks, junctions, non-regular files;
   - files outside the repository after realpath resolution;
   - files over 10 MiB; more than 100 files; duplicates.
4. Reads each allowlisted file explicitly and computes its SHA-256. **Metadata-only Proposal
   digests are not reused.**
5. Checks `filter.*` configuration (local/global), `core.hooksPath`, and
   `git check-attr filter diff merge text eol`; any transform risk is rejected.
6. Requires each path to be changed in status; returns a plan with
   `approvalStatus: "NOT_AUTHORIZED"`, `executable: false`, `approvalRequired: true`.

### Apply

`git_commit_apply({ projectId, workspaceId?, approvalId })`

1. Verifies approval signature, expiry, one-time marker and exact binding.
2. Re-runs prepare; any drift rejects before consumption.
3. Consumes approval, acquires the project lock.
4. Uses a **temporary index** copied from the real index. It runs:
   - `git add -- <exact allowlist>`
   - verify staged names are exactly the allowlist
   - `git commit --no-verify -m <message>` with `GIT_INDEX_FILE=<temp>`
   - verify parent == approved HEAD
   - synchronize the real index with `git read-tree HEAD`
5. Cleans the temporary index; releases the lock; appends audit metadata
   (`approvalId`, `planDigest`, `commitSha`), never file content.

Existing real-project policy blocks current writes:

| Project | Policy |
|---|---|
| example-site | **FROZEN**; commit/push rejected |
| example-app | feature branch only; current `main` rejected |
| example-model | feature branch only; current `main` rejected |
| example-paper | status-only; no commit/push |

The service supports a temporary fixture branch for tests. A future real feature branch would
need an explicitly registered workspace/branch; the current fixed registry binds example-app/example-model to
`main`, so the feature-branch workflow is not enabled for the real worktrees yet.

---

## 4. Push workflow

### Prepare

`git_push_prepare({ projectId, workspaceId?, remoteRef?, expectedRemoteSha? })`

- Only `origin`; exact remote URL must equal the registry.
- Only `refs/heads/*`; protected `main/master/...` and tags are rejected.
- Reads the live remote SHA via `ls-remote`; never uses remote-tracking cache.
- Requires remote SHA (if present) to be an ancestor of local HEAD: fast-forward only.
- Binds remote name, URL, ref, expected remote SHA, local HEAD and approval expiry.
- No force, deletion, tags or implicit main.

### Apply

`git_push_apply({ projectId, workspaceId?, approvalId })`

- Revalidates signature/expiry/replay/binding and remote SHA.
- Pushes exactly `<head>:refs/heads/<ref>` with
  `git push --porcelain --no-follow-tags origin ...` (no `--force`, no `--tags`, no delete).
- Verifies the remote ref equals the pushed HEAD.
- Appends audit metadata only (`approvalId`, remoteRef, remoteSha); no credentials.

Tests use a local bare remote in `%TEMP%`; no GitHub push was performed.

---

## 5. Project matrix

| Project | Commit | Push | Real-write status |
|---|---|---|---|
| example-site | blocked by FREEZE | blocked by FREEZE/Manual Push Gate | not authorized |
| example-app | feature-only; current main blocked | feature-only; main blocked | not authorized |
| example-model | feature-only + explicit allowlist | feature-only; main blocked | not authorized |
| example-paper | status-only | denied | not authorized |

No real project was modified in this sprint.

---

## 6. Remaining limitations / blockers

1. **ADVISORY_ONLY**: no enforced OS/DSH execution boundary; raw `pwsh` and Git bypass the plugin.
2. **Approval source**: human CLI + HMAC env key; no hardware token, no separate OS account,
   no signed user assertion, no approval UI. Same-user process can alter state.
3. **Real feature branch support**: registry currently binds example-app/example-model to `main`; a feature
   branch workflow needs a registry/workspace policy change, not yet authorized.
4. **Stale locks**: a crashed process can leave a lock; manual inspection is required.
5. **Audit**: hash chain is tamper-evident, not tamper-proof; ACL remains broad.
6. **Commit rollback**: a successful commit is not automatically reverted; recovery uses Git
   history/reflog by a human. Failed apply consumes approval and leaves the real index unchanged
   except for the successful commit path; temp index is cleaned.
7. **Push rollback**: a successful push cannot be automatically rolled back; no force/delete.

**Production verdict: NO-GO_FOR_PRODUCTION.**
Prototype verdict: **GO_FOR_LAB_PROTOTYPE** only.
