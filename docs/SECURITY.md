# Git Manager P1 — Security design

## 1. Scope and status

This is source-only P1. The plugin is **not installed, not enabled and not loaded** in the DSH
`desktop` profile. The only runtime tests performed are isolated Node tests with simulated Git output
and one read-only smoke run using the plugin's own repository service against the four registered
repositories.

There is no add, commit, push, reset, clean, checkout, switch, fetch or pull execution path in
`src/`. The only Git subcommands the code can build are:

```text
rev-parse, status, diff, config, ls-remote, worktree, show-ref, rev-list, merge-base, version
```

`git merge-base` and `git rev-list --count` are available for future read-only comparisons; the P1
tools do not expose a write operation.

## 2. Fixed allowlist, not caller-selected paths

- `projectId` is an enum of four frozen ids.
- `workspaceId` selects one of the registry's worktrees; it cannot be an arbitrary path.
- No tool takes `cwd`, `repoPath`, `root`, `remote` or `branch` (diff range revisions are not branch
  selection).
- The registry is frozen in `src/project-registry.js`; plugin config cannot add projects. Any
  `projects` config key is rejected by `loadRuntimeConfig`.
- The source directory is outside every registered repository root. A unit test asserts this.

## 3. Repository identity binding

Before a tool reads a repository, `assertRepositoryIdentity` checks:

1. `workspace.root` exists, is a directory and has `.git`.
2. `git rev-parse --show-toplevel` equals the registered root (Windows case-insensitive realpath).
3. `git rev-parse --git-common-dir` equals the repository group's common `.git`.
4. `git rev-parse --git-dir` is inside the group's common root.
5. `--is-inside-work-tree` is true and `--is-bare-repository` is false.
6. `origin` has exactly one URL; it contains no credentials and normalizes to the registered
   `https://github.com/...` origin.
7. `remote.origin.pushurl` is absent.
8. `git ls-remote --get-url origin` (no network) normalizes to the registered origin; a global or
   local `url.*.insteadOf` rewrite is therefore detected.
9. `git rev-list --max-parents=0 HEAD` is exactly the registered `anchorCommit`.
10. `HEAD` is a 40–64 character object id.

A mismatch is an error; the tool does not continue with a best-effort read.

## 4. Branch and worktree binding

- Each workspace has exactly one registered branch.
- `git_branch_verify` reports `branchMatches` and `detached`.
- `git_diff` refuses to run unless the current branch equals the registered branch.
- `example-site` has two linked worktrees under one `repositoryGroup`, bound to
  `main` and `feature/preview`. `workspaceId` is mandatory for that project.
- The tools report `writePolicy: "none"` and `readOnly: true` in every result.
- No tool changes branch, creates a branch, checks out, resets, cleans or stashes.

## 5. Git execution hardening

The runner uses `execFile` with an argv array, never a shell. It sets a fixed `cwd` and sanitizes the
environment:

- `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`;
- `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `PAGER=cat`, `NO_COLOR=1`;
- removes `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_EXTERNAL_DIFF`, `GIT_ASKPASS`,
  `SSH_ASKPASS`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*` injection variables and `GIT_TRACE*`;
- local read-only commands use `GIT_CONFIG_NOSYSTEM=1`;
- every command uses `-c core.fsmonitor=false`, `-c core.hooksPath=<empty non-existent path>`,
  `-c diff.external=`, `-c core.pager=cat`, `-c color.ui=false`;
- network verification pins `-c credential.helper=manager`; local commands disable the helper with
  `-c credential.helper=`;
- diff always uses `--no-ext-diff --no-textconv --no-color --no-renames --ignore-submodules=all`;
- status uses `--no-optional-locks`, `--ignore-submodules=all` and `-z`.

The plugin does not run project hooks, external diff drivers, textconv drivers or project scripts.
It does not read or print tokens, cookies or passwords. `ls-remote` uses the existing GCM credential
through Git; the plugin never calls `git credential fill` and never reads `.credentials.yaml`.

## 6. Audit

- Append-only JSONL under the configured `auditDir`, one directory per project and one file per month.
- Each record has `seq`, `prevHash`, `hash`; query verifies the chain and reports `chainOk`/`brokenAt`.
- Sensitive keys are replaced with `[REDACTED]`; URL userinfo and common token formats are scrubbed.
- The audit directory must not be inside any registered project; `assertAuditDirOutsideProjects`
  enforces this at activation.
- Audit failure is fail-closed: the tool call throws rather than proceeding without a record.
- The audit log is tamper-evident, not tamper-proof. Under `danger-full-access`, a same-user process
  can rewrite it; an external append-only store would be required for a stronger guarantee.

### 6.1 Cordis validation and audit boundary

Cordis executes `tools/pre-execute` before dispatch. `defineTool` performs its own parameter-schema
validation inside the tool `execute` wrapper, after pre-execute; an invalid call throws
`ToolArgsError` (`INVALID_ARGS`) and the registry turns it into a normal error result. The
`tools/result` event can observe that final outcome, but it is a global observer and is not used by
this plugin.

The eight Git Manager tools are raw `ToolDefinition`s, not `defineTool` wrappers. Their argument
validation runs inside `audited()`, so the rejection is a plugin-level denial and is logged before
the error is rethrown. This covers the observed `cwd`, `workspaceId`, path and argument-shape
rejections.

**Documented exception:** if a future tool relies only on Cordis `defineTool` schema validation, the
framework-level `INVALID_ARGS` rejection is not written to the Git Manager audit log. No DSH Core
change, global monkey patch, disabled validation, or weakened `additionalProperties` is used to
close that boundary. A future write-phase audit design must either wrap that validation locally or
accept the documented exception.

### 6.2 Proposal safety (P3-D)

- `git_update_prepare` and `git_update_proposal_inspect` are read-only. They have no apply path and
  no Git write command.
- Every proposal carries `approvalStatus: "NOT_AUTHORIZED"`, `executable: false` and
  `requiresSeparateAuthorization: true`; it is not a Commit/Push authorization.
- A proposal is process-local, expires after 30 minutes, and is revalidated by
  `git_update_proposal_inspect`. A digest mismatch or expiry makes it stale; inspection never
  upgrades a stale proposal to approval.
- The digest binds project/workspace identity, HEAD, branch, remote verification state, tracked diff
  digest, and metadata-only untracked summaries. The random proposal ID and creation time are
  excluded. The digest does **not** verify untracked file content.
- Untracked files are `METADATA_ONLY`: the plugin uses `lstat` only, never opens, reads, follows
  symlinks/junctions/reparse points, or hashes content. Metadata includes path/type/size/mtime and
  `metadataOnly: true`; directories are not recursed.
- Git's single trailing separator on an untracked directory is removed only for
  `kind: "untracked"`; internal Windows separators are normalized; repeated/mixed trailing
  separators are rejected. The existing absolute/`..`/`.git`/control/root-boundary validator runs
  after normalization. This fixes F-1 without weakening path checks.
- Sensitive paths (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_*`, `credentials*`, `.ssh/`,
  `.aws/`, `.npmrc`, `.pypirc`, `.secrets.*`, and similar) are classified before any filesystem
  access. They return `[SENSITIVE_PATH]` plus a non-reversible `sensitiveId`; the full path is not
  returned or audited. A proposal containing one carries `SENSITIVE_PATH_DETECTED`.
- Any untracked file makes the proposal `CONTENT_NOT_VERIFIED`. Content can change while the
  metadata-only digest remains unchanged; Commit Apply must not treat this digest as a
  content-integrity proof.
- A failed remote query sets `remote.verified: false`, `remote.verification: "unverified"` and
  `remote.sha: null` with `REMOTE_UNVERIFIED`; no remote-tracking cache is substituted.
- Project policy: `example-site` is `review_only` under FREEZE; `example-app` and
  `example-model` suggest feature branches, never direct `main`; `example-paper`
  is `status_only` with no commit message or target branch.
- Audit records for proposals contain only proposal ID, digest, risk level and validity; they do not
  contain the full proposal, a complete diff, sensitive paths, tokens or credentials.

### 6.3 Approval-gated Commit/Push (P4/P5)

**ADVISORY_ONLY. No production approval boundary exists.**

- Write tools are not registered unless `writeEnabled: true`; default is false.
- The approval key is a human-supplied env secret (32+ bytes), used only for HMAC verification in
  the plugin. The approval CLI is `scripts/approve-git-plan.mjs`; the plugin exposes no
  self-approval tool.
- Approvals bind kind, project/workspace, branch, HEAD, plan digest, exact files/content hashes,
  message hash, remote URL/ref/SHA and expiry. They default to 10 minutes.
- Approvals are single-use (`open(..., 'wx')` marker) and serialized by a project/workspace lock.
  Apply re-runs prepare and rejects any drift, replay, expiry or signature failure.
- Commit apply requires a clean real index, reads each allowlisted file independently, rejects
  sensitive paths and non-regular files, checks filters/hooks/attributes, uses a temporary index,
  commits only exact allowlist names, verifies parent, then syncs the real index with `read-tree`.
- Push apply is origin-only, branch-ref-only, fast-forward-only, expected-remote-SHA-bound, and
  rejects force, tags, deletion and protected main.
- Project policy blocks example-site FREEZE, example-app/example-model main, and example-paper status-only. Real project
  writes are not authorized in this sprint; all evidence is from temporary fixtures and a local
  bare remote.
- The same OS user can still run raw Git/`pwsh`, read the env key, or modify same-user approval
  state. No ACL/account/DSH permission change was made. This is why the classification is
  ADVISORY_ONLY and the production verdict is NO-GO_FOR_PRODUCTION.

## 7. Threat model and residual risk
| Risk | Residual status | Control |
|---|---|---|
| Raw `pwsh` Git commands bypass plugin tools | **Not prevented** | Plugin is not installed; future deployment must remove shell/write tools from read-only sessions or use OS ACL/credential scoping |
| Same-user access to GCM credentials | **Not prevented** | Plugin never reads them; P2 can use a read-only GCM credential or separate Windows account |
| Malicious repo hooks/fsmonitor | Mitigated for plugin writes | empty hooks path + `--no-verify`; configured hooks/fsmonitor checked before commit |
| External diff/textconv | Mitigated | `diff.external=`, `--no-ext-diff`, `--no-textconv` |
| Repo filters/LFS | Blocked in plugin write path | `filter.*` and `check-attr` risk checks; no transform-capable attributes |
| TOCTOU between identity check and write | Reduced in plugin | fresh prepare, clean index, temp index, parent verification; no OS-level isolation |
| Concurrent worktree change | Detected/read-only or denied | fresh plans, lock, parent/remote verification; external raw Git is not prevented |
| Cross-project access | Prevented in tool API | projectId enum + fixed registry; no cwd/path argument |
| Framework-level `defineTool` schema rejection | Documented exception | No core/monkey patch; raw Git Manager tools validate inside `audited()` |
| Proposal treated as authorization | Prevented in result contract | `NOT_AUTHORIZED`, `executable: false`; commit apply needs separate approval |
| Stale proposal after state change | Detected | semantic digest + expiry + inspect revalidation |
| Cached remote SHA presented as live | Prevented | live `ls-remote`; `remote.verified:false`, `remote.sha:null` on failure |
| Untracked content changed after proposal | **Not detected if metadata is unchanged** | metadata-only design; `CONTENT_NOT_VERIFIED`; Commit Apply re-reads allowlist content independently |
| Sensitive untracked path leaked | Prevented in proposal output | pre-classification, `[SENSITIVE_PATH]`, `sensitiveId` |
| Untracked content read/hash | Prevented | `lstat` only; no open/read/readlink; source + runtime tests |
| Approval bypass via raw Git/pwsh | **Not prevented** | ADVISORY_ONLY; no OS boundary |
| Approval replay | Mitigated in plugin | HMAC + one-time marker + project lock + fresh plan |
| Commit content substitution | Mitigated in plugin | independent content SHA-256, exact allowlist, clean index, temp index |
| Push remote drift/force | Mitigated in plugin | live remote SHA, fast-forward, exact refspec, no force/tags/delete |
| Sensitive file commit | Blocked by default | sensitive-path rejection before read |
| Unrelated staged files | Blocked | clean real index required; temp index verified for allowlist |
| Audit tampering | Tamper-evident only | Hash chain; external anchor is future work |

## 8. Production non-goals / limits (V2)

- **No production approval boundary.** The plugin workflow is ADVISORY_ONLY.
- No real project commit or push in this sprint; all writes were temporary fixtures/local bare remote.
- No force push, tags, ref deletion or implicit `main`.
- No branch creation or registry/workspace changes for real feature branches.
- No desktop installation or profile enablement.
- No GitHub API, PR, branch-protection or MCP integration.
- No Client UI.
- No modification of existing repositories, origin, refs or Git config.
- No GCM/ACL/system-account changes.

## 9. Release prerequisites

1. User authorization for profile installation.
2. Source review and acceptance of the 85 isolated tests + static check.
3. A dedicated test profile if possible; otherwise `desktop` with `enabled: false` first.
4. Audit directory outside all projects.
5. A fresh read-only baseline of HEADs and remote SHAs.
6. Explicit acceptance that the plugin is a policy/audit layer, not a sandbox against raw shell.
7. A real, separately-authenticated approval authority and OS execution boundary before any
   production write claim.
