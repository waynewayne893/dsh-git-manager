# Release Notes — `@local/dsh-git-manager` v2.1.0

- **Release date**: 2026-10-28
- **Package**: `@local/dsh-git-manager` (local Host plugin package)
- **Version**: `2.1.0` (previous frozen release: `2.0.0-rc.1`)
- **Artifact**: produced locally by `scripts/package-release.mjs` into `releases/` (git-ignored,
  not part of this public source distribution); the generated manifest records its SHA-256,
  size and file inventory.
- **Status**: public, sanitized source distribution. The four repositories in
  `src/project-registry.js` are generic examples, **no repository is enabled for autonomous
  upload by default**, and this source tree does not install itself into any profile.

## 1. Highlights

v2.1.0 adds an **opt-in autonomous upload** capability to the existing Host-only Git Manager while
keeping every v2.0 tool working unchanged.

New tools (always registered while the plugin is enabled; inert until configured):

| Tool | Type | Behavior |
|---|---|---|
| `git_upload_plan` | read-only preview | resolves policy, exact file SHA-256s, secret scan, commit message/trailer, live remote SHA and plan digest; blocking results come back as `allowed:false` + `blockedReasons` |
| `git_upload` | write | re-runs the plan, commits exactly the allowlisted regular files through a temporary index, fast-forward pushes to `origin`, verifies the remote SHA, and audits the result |

With the default `autonomous.enabled: false`, both tools are registered but **inert**:
`git_upload_plan` returns `AUTONOMOUS_DISABLED` as a blocked plan (no Git access, no network) and
`git_upload` throws `AUTONOMOUS_DISABLED` with zero side effects. This keeps the capability
inspectable/diagnosable after installation while making writes impossible until configured.

Key properties of the autonomous path:

- explicit per-project `autonomous.projects` allowlist with exact non-protected branch names,
  optional `pathPrefixes` file allowlist and `maxFiles` / `maxTotalBytes` caps;
- one shared project/workspace write lock with the v2.0 HMAC tools — autonomous and manual writes
  cannot interleave;
- exact content SHA-256 per file, clean-index requirement, temporary-index commit, hooks/filters/
  attribute checks;
- secret-content scan (private-key blocks, GitHub/GH PAT/AWS/Google/Slack token patterns) of the
  exact bytes that would be committed, reporting only `{ path, pattern }`;
- origin-only, branch-ref-only, **fast-forward-only** push: no force, no tags, no ref deletion,
  no history rewrite, no branch creation;
- mandatory post-push remote-SHA verification before `decision: "allowed"` is audited;
- hash-chained audit records for both tools (plan allowed/denied, upload allowed/denied,
  `PUSH_FAILED_AFTER_COMMIT` with the kept local `commitSha`);
- `PUSH_FAILED_AFTER_COMMIT` never rolls back, amends, forces or retries: the local commit stays for
  inspection; `stderr` in the error details is redacted by the Git runner (`redactText`) and
  truncated to 1000 characters, and is never written to the audit log.

Full contract: `docs/AUTONOMOUS_UPLOAD.md`; tool/API reference: `docs/API.md`; human workflow:
`QUICK_START.md` §5.

## 2. Compatibility

- Package identity, `index.js` entry, `inject: ['tools']`, `cordis.patch.yml` row id
  (`dsh-git-manager`) and all existing config keys are unchanged.
- The eight always-on read-only tools and the four `writeEnabled` HMAC tools keep their v2.0
  contracts. A normal v2.1 install now registers the eight read-only tools plus the two inert
  autonomous tools; with `writeEnabled: true` it registers all fourteen.
- An existing v2.0 profile config loads unchanged: `autonomous` is an optional new key and
  autonomy stays off unless explicitly enabled.
- The `write-service.js` refactor only exposes internal prepare/execute/inspect primitives to the
  autonomous service; the HMAC prepare/apply tool behavior is unchanged (v2.0 regression suite
  green, see §5).
- The autonomous upload path replaces the human approval file with the explicit `autonomous`
  configuration: **editing that block is a write authorization**. It intentionally supersedes the
  v2.0 project policy for the named project/branch (including the `example-site` FREEZE and the
  example-app/example-model feature-only defaults). `example-paper` stays config-rejected and hard-blocked,
  protected branches stay blocked, and the path allowlist / secret scan still apply.

## 3. Upgrade from v2.0.0-rc.1

1. Build and hash the artifact locally: `node scripts/package-release.mjs` writes the tarball
   and manifest into `releases/` (git-ignored).
2. Close DSH Desktop and back up the profile directory.
3. Install the tarball into the target profile (do not use a dev-source `link:`):
   `dsh plugin --profile desktop add <absolute path>\local-dsh-git-manager-2.1.0.tgz --ignore-scripts`.
4. Confirm the profile dependency records `file:...local-dsh-git-manager-2.1.0.tgz` and the
   installed `package.json` reports version `2.1.0`.
5. Keep `autonomous` absent/disabled on first activation. The two new tools appear; calling them
   returns `AUTONOMOUS_DISABLED` as a blocked plan or throws `AUTONOMOUS_DISABLED` until §4 is
   done deliberately.
6. Restart DSH and verify the v2.0 tools still behave as before.

The installation itself was **not** performed by the release build; it remains a separate
human-authorized step.

## 4. Enabling autonomous upload (explicit authorization required)

Only after the user names the target project/branch:

1. Add the `autonomous` block to the profile patch (example in `QUICK_START.md` §5.1 and
   `docs/AUTONOMOUS_UPLOAD.md` §4) with `enabled: true`, `branches`, optional `pathPrefixes`, and
   caps.
2. Restart/reload DSH so the config is loaded.
3. Run `git_upload_plan` and review `allowed`, `blockedReasons`, `files`, `finalMessage`, `trailer`
   and `remoteSha`.
4. Only then call `git_upload`.

Turning autonomy off: set `autonomous.enabled: false` (or delete the block) and restart. The tools
stay registered but every call is blocked with `AUTONOMOUS_DISABLED` and zero side effects.

## 5. Verification evidence (authoritative)

Authoritative run: maintainer-side environment with full child-process access (normal pipes; no
sandbox shim, no `--test-isolation` override). The source tree must be green before packing; the
packager may be run with `--skip-tests` when only the artifact is needed.

| Check | Command | Result |
|---|---|---|
| Full suite | `node --test` (package root) | **exit 0** — tests 160, pass 159, fail 0, skipped 1, 152135 ms. The single skip is a pre-existing baseline environment case unrelated to v2.1. (Maintainer-side log; not shipped.) |
| Focused P8/P16 re-run | `node --test test/acceptance/p07-p08-content-guards.test.js test/acceptance/p16-commit-trailer.test.js` | **exit 0** — tests 4, pass 4, fail 0, skipped 0, 57189 ms. (Maintainer-side log; not shipped.) |
| Static check | `node scripts/static-check.mjs` | **exit 0** — `STATIC_CHECK_OK files=55 readOnlySubcommands=10`. (Maintainer-side log; not shipped.) |
| Acceptance matrix | independent suite in `test/acceptance/` (P1–P19, 31 cases) | **all PASS** in the maintainer's authoritative run, including real push and remote-drift paths; two implementation deviations (D1/D2) found by the independent verifier were fixed and re-verified. The detailed report stays in the maintainer's private records. |
| Real repositories | read-only HEAD/branch snapshot before/after | untouched; all fixtures are temporary repositories plus a local bare remote under `%TEMP%`. |

Additional artifact checks performed at packaging time: the tarball inventory is printed by
`scripts/package-release.mjs` and recorded in its generated manifest; the required files
(`index.js`, `cordis.patch.yml`, `src/autonomous-policy.js`, `src/autonomous-service.js`,
`src/autonomous-tools.js`, `docs/AUTONOMOUS_UPLOAD.md`, `docs/API.md`,
`docs/RELEASE_NOTES_2.1.0.md`, `README.md`, `QUICK_START.md`, `package.json`) are verified present
inside the tarball. Note that, like the v2.0 artifact, the release package ships no `test/` tree
(`package.json.files` does not include it); running `node --test` inside the unpacked tarball exits
0 with zero tests, and the meaningful test suite runs from the source tree (the maintainer's authoritative
run above).

## 6. Rollback to v2.0.0-rc.1

Frozen v2.0 artifact (keep it; do not overwrite):

```text
path    : C:\Users\you\releases\2.0.0-rc.1-20261027\local-dsh-git-manager-2.0.0-rc.1.tgz
SHA-256 : 0A8F81D1B01250AD3E23A3179E583F757720F57022AD8C8A6D8FA2CD153AA9D4
size    : 98920 bytes
```

Procedure:

1. Verify the 2.0.0-rc.1 tarball SHA-256 shown above.
2. Close DSH Desktop and back up the profile.
3. Reinstall the frozen tarball into the profile
   (`dsh plugin --profile desktop add <tarball> --ignore-scripts`) and confirm the dependency is a
   `file:` tarball (not a `link:`).
4. Remove the `autonomous` block from the plugin config; restart DSH.
5. Confirm the `git_upload_plan` / `git_upload` tools are gone, the eight read-only tools work, and
   the v2.0 HMAC tools follow `writeEnabled` as before. The v2.1.0 tarball stays in `releases/`
   for audit only.

## 7. Known limitations / security honesty

- **ADVISORY_ONLY, not an OS boundary.** The plugin and the agent run as the same Windows user;
  raw `git`/`pwsh`, a modified config or a same-user process can bypass every plugin guardrail.
  Autonomous mode removes the human approval file from the loop **by design**; it is a policy,
  correctness and audit layer, not privilege separation.
- **No real repository is enabled in this release.** `autonomous.enabled` stays `false` in the
  installed desktop profile until the user explicitly names a project/branch and restarts.
- **The `autonomous` block is a write authorization.** Enabling it for a project/branch allows
  those branches to be committed and pushed by the plugin without human approval. It intentionally
  overrides the v2.0 project policy for that project/branch (`example-site` FREEZE,
  example-app/example-model feature-only); `example-paper` is still hard-blocked and protected branches
  are still blocked.
- **Deletion/rename unsupported.** Autonomous upload only adds/modifies regular files; deletions
  and renames remain in the manual approval flow.
- **No automatic recovery.** A failed push after a commit leaves the local commit in place; the
  plugin never resets, amends, reverts, rebases, merges or force-pushes. Resolve manually after
  inspecting local and remote state.
- **Path allowlist is not a sandbox**, and the **branch allowlist is not GitHub branch
  protection**: server-side reviews/rules are out of scope. Secret scanning is a high-confidence
  heuristic, not data-loss prevention. The audit log is tamper-evident, not tamper-proof.
- **Concurrency** is coordinated only between plugin writers (shared lock); external Git is not
  coordinated. `git_upload_plan` and `git_upload` require network access for the live remote check.

## 8. Release contents (summary)

- `src/` — v2.0 modules plus `autonomous-policy.js`, `autonomous-service.js`, `autonomous-tools.js`
  and the refactored `write-service.js` / `plugin.js` / `config.js`.
- `docs/` — `API.md`, `AUTONOMOUS_UPLOAD.md`, `SECURITY.md`, `P4_P5_ARCHITECTURE.md`,
  `RELEASE_NOTES_2.1.0.md`.
- `scripts/` — `static-check.mjs`, `approve-git-plan.mjs`, `smoke-readonly.mjs`,
  `package-release.mjs`.
- `index.js`, `cordis.patch.yml` (plugin disabled by default), `locale/en.json`, `locale/zh.json`,
  `icon.svg`, `README.md`, `QUICK_START.md`, `package.json`.

`package.json.files` includes `QUICK_START.md`, so documentation references resolve inside an
installed package. This public distribution intentionally excludes maintainer-only material:
internal handoff/deployment notes, release tarballs and manifests, and the private verification
report. The shipped `README.md`, `QUICK_START.md` and `docs/` cover the operational contract.

External references: `docs/API.md`, `docs/AUTONOMOUS_UPLOAD.md`, `docs/SECURITY.md`,
`docs/P4_P5_ARCHITECTURE.md`, `QUICK_START.md`, `README.md`.
