# @local/dsh-git-manager — V2.1 public source

**Status: public, sanitized distribution copy of the v2.1.0 source.** It ships a generic example
registry and keeps both `writeEnabled` and `autonomous.enabled` off by default. Point
`src/project-registry.js` at your own repositories before using any write tool. Enabling the
`autonomous` block is itself an explicit write authorization: the named branches will be
committed and pushed by the plugin with no human approval file.

Host-only Cordis plugin for four example repositories (edit `src/project-registry.js`). It provides eight always-on
read-only tools, four approval-gated write tools only when `writeEnabled: true`, an opt-in
autonomous full-auto upload path (`git_upload_plan` / `git_upload`) that is registered whenever the
plugin is enabled but stays **inert** until `autonomous.enabled: true`, metadata-only untracked
handling, hash-chained audit, and isolated Commit/Push fixtures.

> **ADVISORY_ONLY.** Neither the approval workflow nor autonomous upload is a production
> permission boundary. The same OS user can run raw Git/`pwsh` outside the plugin. See
> `docs/P4_P5_ARCHITECTURE.md`, `docs/SECURITY.md` and `docs/AUTONOMOUS_UPLOAD.md`.

## Public distribution copy

This repository is a sanitized public copy of the v2.1.0 source, not a preconfigured deployment.

- The four projects in `src/project-registry.js` are **examples**. Edit that file to map your
  own repositories: ids/labels, `commonRoot` / `workspaces[].root` (your real checkout paths),
  worktree branches, `origin` URLs (`https://github.com/<account>/<repo>.git`, never with
  embedded credentials) and each repository group's root-commit `anchorCommit` (40 hex chars).
- `projectId` tool enums are derived from that registry at runtime; write policies live in
  `src/write-service.js` and `src/proposal.js` if you want different frozen / feature-only /
  status-only behaviour.
- **ADVISORY_ONLY:** the plugin runs as the same OS user as the agent. Neither the approval
  workflow nor autonomous upload is an OS security boundary, and no repository is enabled for
  autonomous upload in this distribution.

## Tools

| Tool | Availability | Purpose |
|---|---|---|
| `git_repo_inspect` | always | Root, common dir, HEAD, branch, origin, worktrees, locks, state, config warnings |
| `git_status` | always | Porcelain v2 status, ahead/behind, bounded entries |
| `git_remote_verify` | always | Origin binding, anchor, bound branch, live heads/tags |
| `git_branch_verify` | always | Current/bound branch, detached, upstream, ahead/behind |
| `git_diff` | always | Unstaged/staged/range diff; no external diff/textconv |
| `git_audit_query` | always | Read-only audit chain query |
| `git_update_prepare` | always | Read-only metadata-only update Proposal |
| `git_update_proposal_inspect` | always | Revalidate Proposal/digest/expiry |
| `git_commit_prepare` | `writeEnabled` | Exact allowlist/content-hash commit plan |
| `git_commit_apply` | `writeEnabled` | One-time-approved commit |
| `git_push_prepare` | `writeEnabled` | Origin/ref/remote-SHA push plan |
| `git_push_apply` | `writeEnabled` | One-time-approved fast-forward push |
| `git_upload_plan` | always (plugin enabled) | Read-only autonomous upload preview: policy, exact files/hashes, message/trailer, remote SHA, plan digest. Returns `allowed:false` + `AUTONOMOUS_DISABLED` until configured |
| `git_upload` | always (plugin enabled) | Autonomous commit + fast-forward push + remote-SHA verification in one call. Throws `AUTONOMOUS_DISABLED` with zero side effects until configured |

`writeEnabled` defaults to `false`, so a normal v2.1 install registers the eight read-only tools
plus the two autonomous tools in their inert state (ten tools total); no write is possible until
`writeEnabled` or autonomy is explicitly enabled.
The two autonomous tools are registered whenever the plugin is enabled so the capability stays
inspectable/diagnosable, but they re-check config at runtime: with `autonomous.enabled: false`
(the default) `git_upload_plan` returns a blocked plan (`allowed:false`,
`blockedReasons:[{code:"AUTONOMOUS_DISABLED"}]`) and `git_upload` throws `AUTONOMOUS_DISABLED`
before any repository or remote access — no write is possible until autonomy is explicitly
configured. `autonomous.enabled` is independent of `writeEnabled`: neither switch requires the
other. Prepare/plan tools return `readOnly:true`; apply tools return `readOnly:false` and
`writePolicy:"approval_required"`; `git_upload` returns `readOnly:false` and
`writePolicy:"autonomous"`.

## Safety properties

- Fixed four-project registry; no arbitrary `cwd`/`repoPath`.
- Metadata-only untracked handling: no open/read/hash, no recursion, no symlink/junction follow.
- Sensitive paths are rejected/redacted before content access.
- Commit allowlists are exact regular files, independently SHA-256-hashed, with filter/hooks/attr
  checks and a temporary index.
- Push is origin-only, branch-ref-only, fast-forward-only; no force/tags/delete/main.
- Approval is HMAC-bound to project/branch/HEAD/content/remote, one-time, expiring, and replay
  protected within the plugin.
- Audit is append-only JSONL with hash chain and redaction.
- All Commit/Push tests use temporary repositories and a local bare remote; no real project write
  or GitHub push was performed.
- v2.1 autonomous upload reuses the same guards and adds: per-project branch allowlist, optional
  `pathPrefixes` allowlist, runtime re-check of the autonomous switch on every call, one shared
  write lock with the HMAC tools, secret-content scan of the exact commit bytes, and mandatory
  post-push remote-SHA verification. No force, rebase, merge, amend, deletion, rename or history
  rewrite.

## Autonomous upload (v2.1)

Autonomous upload is **opt-in, host-only and inert by default**. Both tools are registered as soon
as the plugin is enabled so the planned behavior can be diagnosed, but every call is blocked with
`AUTONOMOUS_DISABLED` until the user explicitly configures and enables autonomy for a project and
branch. See `docs/AUTONOMOUS_UPLOAD.md` for the full contract.

> **What enabling means.** Writing `autonomous.projects` / `autonomous.enabled: true` in the
> profile patch is an **explicit write authorization**: for the named branch the plugin performs
> autonomous commit + push **with no human approval file**. It intentionally supersedes the v2.0
> project policy for that project/branch (including the `example-site` FREEZE and the
> feature-only defaults). `example-paper` is still config-rejected and hard-blocked,
> protected branches are still blocked, and the path allowlist + secret scan still apply. Review
> the diff before enabling, not after.

```yaml
# profile patch row config — example only
config:
  enabled: true
  auditDir: 'C:\Users\you\.dsh\git-manager\audit'
  autonomous:
    enabled: true
    requireUpstreamInSync: true
    secretScan: true
    commitTrailer: true
    projects:
      example-site:
        branches: ['feature/preview']
        pathPrefixes: ['apps/', 'tests/', 'docs/reports/']
        maxFiles: 50
```

Usage:

```text
git_upload_plan { projectId, workspaceId?, paths: ["exact/file"], message: "..." }
git_upload      { projectId, workspaceId?, paths: ["exact/file"], message: "..." }
```

`git_upload_plan` is read-only and returns `allowed`/`blockedReasons`; run it first. `git_upload`
re-runs the full plan, commits the exact allowlist through a temporary index, fast-forward pushes
to `origin`, and verifies the remote SHA equals the new commit. If the push fails after the commit
was created it throws `PUSH_FAILED_AFTER_COMMIT` and keeps the local commit for inspection — no
rollback, amend, force or automatic retry. To switch autonomy off, set `autonomous.enabled: false`
(or remove the block) and restart DSH: both tools stay registered but every call is blocked with
`AUTONOMOUS_DISABLED` and has zero side effects. Disable the whole plugin (`enabled: false`) or
uninstall it if the tools must disappear from the tool list.

**Honesty boundary:** enabling autonomy removes the human approval file from the loop by design.
It is a plugin policy/correctness/audit layer, **not an OS security boundary** — the same Windows
user can bypass it with `pwsh` and raw `git`. No real repository is enabled in this release.

## Project policy

| Project | Write status |
|---|---|
| example-site | FROZEN; commit/push blocked; manual push gate remains |
| example-app | feature-branch-only; current `main` blocked |
| example-model | feature-branch-only + explicit allowlist; current `main` blocked |
| example-paper | status-only; no write path (autonomous config is rejected) |

The table above describes the **v2.0 HMAC approval tools**. Autonomous upload is authorized by its
own explicit `autonomous.projects` entry: `example-paper` stays hard-blocked and protected
branches stay blocked, but naming another project/branch there (including `example-site`)
intentionally permits the plugin to commit and push that branch without a human approval file.
Treat editing the `autonomous` block as a write authorization.

## Layout

```text
dsh-git-manager/
├── index.js                     Host plugin entry
├── package.json                 no dependencies, no build step
├── cordis.patch.yml             disabled by default
├── QUICK_START.md               human workflow (v2.0 approval + v2.1 autonomous)
├── README.md
├── src/
│   ├── config.js                runtime config, writeEnabled/autonomous false by default
│   ├── project-registry.js      frozen four-project allowlist
│   ├── policy.js                path/origin/anchor/branch checks
│   ├── git-commands.js          argv builders (read-only + write paths)
│   ├── git-runner.js            execFile runner, no shell
│   ├── parsers.js               porcelain v2, ls-remote, worktree parsers
│   ├── repository.js            read-only repository service
│   ├── proposal.js              metadata-only Proposal generation
│   ├── approval.js              HMAC plans, one-time approval store
│   ├── write-lock.js            project/workspace lock
│   ├── write-service.js         commit/push prepare+apply executors
│   ├── write-tools.js           four conditional HMAC tools
│   ├── autonomous-policy.js     v2.1 autonomous config/policy/secret scan helpers
│   ├── autonomous-service.js    v2.1 plan()/upload() orchestration
│   ├── autonomous-tools.js      v2.1 git_upload_plan / git_upload tools
│   ├── tools.js                 eight always-on tools
│   ├── audit.js                 redaction + hash chain
│   ├── plugin.js                apply(), tool registration
│   └── errors.js
├── test/                        isolated unit + write fixture tests
│   └── acceptance/              independent acceptance matrix
├── scripts/
│   ├── static-check.mjs
│   ├── approve-git-plan.mjs     human approval CLI
│   ├── smoke-readonly.mjs
│   └── package-release.mjs      v2.1 release tarball builder
├── docs/
│   ├── API.md
│   ├── SECURITY.md
│   ├── P4_P5_ARCHITECTURE.md
│   ├── AUTONOMOUS_UPLOAD.md
│   └── RELEASE_NOTES_2.1.0.md
└── releases/                    local build output (git-ignored)
```

## Local checks

```powershell
node scripts/static-check.mjs
node --test
```

`node --test` creates temporary Git repositories and a local bare remote. It never targets the
example repositories or any real repository for add/commit/push. The full suite takes about
three minutes.

Git is resolved from `DSH_GIT_MANAGER_GIT_PATH` when that environment variable is set, otherwise
from the common Git-for-Windows install paths (`C:\Program Files\Git\cmd\git.exe`,
`D:\Git\cmd\git.exe`). Set the variable if your Git executable lives elsewhere; if no Git is found
the plugin fails closed with `GIT_NOT_FOUND`.

## Packaging

No dependencies, no install script, no build step. `cordis.patch.yml` keeps `enabled: false`.
`writeEnabled` and `autonomous.enabled` are false by default; a normal install registers the eight
read-only tools plus the two inert autonomous tools, and no write is possible until a switch is
explicitly enabled.

Build a release tarball with:

```powershell
node scripts/package-release.mjs              # validates, runs node --test, npm pack
node scripts/package-release.mjs --skip-tests # packaging only
```

Artifacts (local build output, git-ignored): `releases/local-dsh-git-manager-2.1.0.tgz` and
`releases/RELEASE_MANIFEST_2.1.0.json` (tarball SHA-256, size, file list summary). Keep release
artifacts; do not overwrite a frozen tarball.

## Compatibility with v2.0

- Package name, `index.js`, `inject: ['tools']`, `cordis.patch.yml` row id `dsh-git-manager` and
  the existing v2.0 config keys are unchanged.
- Read-only tools and the four HMAC write tools keep their v2.0 contracts; the write service
  refactor only exposes internal executors for the autonomous service.
- An existing v2.0 profile config loads unchanged; all new config is optional and autonomous is
  disabled by default.
- Rollback: reinstall the frozen `2.0.0-rc.1` tarball (SHA-256
  `0A8F81D1B01250AD3E23A3179E583F757720F57022AD8C8A6D8FA2CD153AA9D4`) and remove the
  `autonomous` block from the plugin config.

See:
- `QUICK_START.md`
- `DESIGN_V2.1_AUTONOMOUS_UPLOAD.md`
- `docs/AUTONOMOUS_UPLOAD.md`
- `docs/API.md`
- `docs/SECURITY.md`
- `docs/P4_P5_ARCHITECTURE.md`
- `docs/RELEASE_NOTES_2.1.0.md`
