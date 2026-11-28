# DSH Git Manager | DeepSeek Harness Git 管理插件

**A host-only Cordis plugin for DeepSeek Harness: allowlisted Git inspection, hash-chained audit, approval-gated commit/push, and opt-in autonomous upload.**

面向 DeepSeek Harness 的主机端 Cordis 插件。它只允许操作登记在白名单里的仓库，提供只读 Git 检查、哈希链式审计日志，以及在显式打开开关之后的提交/推送能力。

> **Project status / 项目状态：** 本仓库是 **v2.1.0** 源码的公开净化副本（包名 `@local/dsh-git-manager`，MIT License），不是一份已配置好的生产部署。`src/project-registry.js` 里的四个项目只是示例；使用任何写入工具前，请先改成你自己的仓库路径、origin 与锚点提交。`writeEnabled` 与 `autonomous.enabled` **默认均为关闭**。

> **ADVISORY_ONLY / 咨询性边界：** 插件与智能体运行在同一操作系统用户下。审批流程和自主上传都**不是**操作系统级权限隔离；同一用户仍可用系统里的 `git` 或 shell 绕过插件。详见 [`docs/SECURITY.md`](docs/SECURITY.md)、[`docs/P4_P5_ARCHITECTURE.md`](docs/P4_P5_ARCHITECTURE.md) 与 [`docs/AUTONOMOUS_UPLOAD.md`](docs/AUTONOMOUS_UPLOAD.md)。

## What this is / 这是什么

| | |
| --- | --- |
| Runtime | DeepSeek Harness 主机插件（Cordis；`inject: ['tools']`） |
| Version in this tree | 2.1.0（`package.json`） |
| Default tools | 8 个只读工具 + 2 个默认不可写入的自主上传工具 |
| Optional write tools | 4 个 HMAC 审批写入工具（需 `writeEnabled: true`） |
| Dependencies | 无 npm 依赖、无构建步骤；需要 **Node.js ≥ 20** 与本机 Git |
| Registry | 固定项目白名单，不接受任意 `cwd` / `repoPath` |

This is **not** a GitHub Releases publisher, a CI bot, or a production access-control system. It inspects and (when explicitly enabled) commits and fast-forward-pushes to `origin` on allowlisted branches.

这不是 GitHub Release 发布器，也不是持续集成机器人或生产级权限控制系统。它做的是白名单仓库上的检查，以及在开关打开后向 `origin` 做提交与快进推送。

## Tools / 工具

| Tool | Availability / 何时可用 | Purpose / 作用 |
| --- | --- | --- |
| `git_repo_inspect` | always | 仓库根、common dir、HEAD、分支、origin、worktree、锁与配置告警 |
| `git_status` | always | Porcelain v2 状态、ahead/behind、有界路径列表 |
| `git_remote_verify` | always | origin 绑定、锚点、绑定分支、远程 heads/tags（不更新远程引用） |
| `git_branch_verify` | always | 当前/绑定分支、detached、上游、ahead/behind |
| `git_diff` | always | 未暂存 / 已暂存 / 范围 diff；禁用外部 diff 与 textconv |
| `git_audit_query` | always | 只读查询哈希链审计日志（不返回令牌或文件内容） |
| `git_update_prepare` | always | 只读、元数据级更新提案（不可执行、不授权写入） |
| `git_update_proposal_inspect` | always | 复验提案摘要与是否过期 |
| `git_commit_prepare` | `writeEnabled` | 精确文件白名单与内容哈希的提交计划 |
| `git_commit_apply` | `writeEnabled` | 一次性审批后的提交 |
| `git_push_prepare` | `writeEnabled` | 针对 origin / 分支引用 / 远程 SHA 的推送计划 |
| `git_push_apply` | `writeEnabled` | 一次性审批后的快进推送 |
| `git_upload_plan` | 插件启用即注册 | 只读预览自主上传计划；未配置时返回 `allowed:false` / `AUTONOMOUS_DISABLED` |
| `git_upload` | 插件启用即注册 | 一次调用完成提交 + 快进推送 + 远程 SHA 校验；未配置时抛出 `AUTONOMOUS_DISABLED` 且无副作用 |

默认安装会注册上述 8 个只读工具，以及 2 个处于惰性状态的自主上传工具（共 10 个）。在显式打开 `writeEnabled` 或 `autonomous.enabled` 之前，插件不能写入仓库。两个自主上传工具与 `writeEnabled` 相互独立：打开其中一个并不自动打开另一个。

## Safety properties / 安全相关行为

这些是插件内部的策略与正确性检查，不是操作系统边界：

- 只接受登记过的项目，不接受任意仓库路径。
- 未跟踪文件只处理元数据：不打开、不读取、不哈希，不递归，不跟随符号链接。
- 敏感路径在读取内容前被拒绝或脱敏。
- 提交白名单必须是普通文件，独立计算 SHA-256，并检查 filter / hooks / attributes；使用临时 index。
- 推送仅限 `origin`、仅限分支引用、仅限快进；不做 force、打标签、删除引用或推送到受保护分支。
- HMAC 审批绑定项目、分支、HEAD、内容与远程 SHA，一次性、会过期，并在插件内防止重放。
- 审计日志为追加写入的 JSONL，带哈希链与脱敏。
- 测试使用临时仓库和本地裸远程，不会对示例仓库或真实 GitHub 做 add/commit/push。
- v2.1 自主上传复用上述护栏，并增加：按项目的分支白名单、可选 `pathPrefixes`、每次调用时重新读取开关、与 HMAC 写入工具共享的写入锁、对即将提交字节的密钥扫描，以及推送后必须做的远程 SHA 校验。不做 force、rebase、merge、amend、删除、重命名或改写历史。

## Example project policy / 示例项目策略

`src/write-service.js` 里，v2.0 HMAC 审批写入工具对四个示例如下（自主上传由配置里的 `autonomous.projects` 单独授权，见下节）：

| Project | HMAC write tools / 审批写入 |
| --- | --- |
| `example-site` | 冻结（`frozen` / `PERSONAL_FREEZE`），提交与推送被阻止 |
| `example-app` | 仅功能分支（`feature_only`）；受保护分支（如当前的 `main`）被阻止 |
| `example-model` | 仅功能分支；受保护分支被阻止 |
| `example-paper` | 仅状态（`status_only`），没有写入路径；自主上传配置也会被拒绝 |

公开副本里，`src/project-registry.js` 将各示例的 `writePolicy` 标为 `none`，路径与 origin 均为占位符（例如 `C:\path\to\workspace\...`、`https://github.com/example-user/...`）。使用前必须改成你自己的仓库。

## Autonomous upload (v2.1) / 自主上传

自主上传是**可选、默认关闭**的。在配置里写入 `autonomous.projects` 并设置 `autonomous.enabled: true`，等于明确授权插件在指定分支上**不经人工审批文件**直接提交并推送。它会有意覆盖该项目/分支上的 v2.0 策略（包括 `example-site` 的冻结）。`example-paper` 仍然被硬阻止，受保护分支仍然被阻止，路径白名单与密钥扫描仍然生效。请在打开之前审查配置，而不是打开之后。

完整约定、失败码与关闭步骤见 [`QUICK_START.md`](QUICK_START.md) 与 [`docs/AUTONOMOUS_UPLOAD.md`](docs/AUTONOMOUS_UPLOAD.md)。简要流程：

```text
git_upload_plan { projectId, workspaceId?, paths: ["exact/file"], message: "..." }
git_upload      { projectId, workspaceId?, paths: ["exact/file"], message: "..." }
```

先跑只读的 `git_upload_plan`。`git_upload` 会重新做完整规划（不信任上一次预览），经临时 index 提交精确白名单，快进推送到 `origin`，并在远程 SHA 与新提交一致后才视为成功。若提交已创建但推送失败，会抛出 `PUSH_FAILED_AFTER_COMMIT` 并保留本地提交供检查——插件不会回滚、amend、force 或自动重试。

## How to use / 使用方法

1. 需要 **Node.js ≥ 20** 和本机 Git。Git 可执行文件的解析顺序是：环境变量 `DSH_GIT_MANAGER_GIT_PATH`，否则常见的 Git for Windows 路径（`C:\Program Files\Git\cmd\git.exe`、`D:\Git\cmd\git.exe`）。如果找不到 Git，插件会以 `GIT_NOT_FOUND` 失败关闭。若 Git 不在上述默认位置（包括非 Windows 环境），请设置该环境变量。
2. 编辑 [`src/project-registry.js`](src/project-registry.js)：项目 id/标签、`commonRoot` / `workspaces[].root`、worktree 分支、不含凭据的 `origin` URL，以及每个仓库组的根提交 `anchorCommit`（40 位十六进制）。
3. 按 DeepSeek Harness / Cordis 的方式安装主机插件。本树提供 [`cordis.patch.yml`](cordis.patch.yml)，其中 `disabled: true` 且 `enabled: false`。仓库里没有单独的安装脚本；人工审批与自主上传的操作步骤见 [`QUICK_START.md`](QUICK_START.md)。
4. 本地检查（会创建临时 Git 仓库和本地裸远程，不会对真实仓库或示例仓库做写入）：

```bash
node scripts/static-check.mjs
node --test
```

也可使用 `npm test` / `npm run check`（见 `package.json`）。

打包发布包（先校验并默认跑测试）：

```bash
node scripts/package-release.mjs
```

产物写到本地、被 git 忽略的 `releases/` 目录，不是 GitHub Release。

## Documentation / 文档

| Document | 内容 |
| --- | --- |
| [QUICK_START.md](QUICK_START.md) | 人工审批工作流与 v2.1 自主上传操作说明 |
| [docs/API.md](docs/API.md) | 工具契约 |
| [docs/SECURITY.md](docs/SECURITY.md) | 安全模型与已知边界 |
| [docs/P4_P5_ARCHITECTURE.md](docs/P4_P5_ARCHITECTURE.md) | 架构说明 |
| [docs/AUTONOMOUS_UPLOAD.md](docs/AUTONOMOUS_UPLOAD.md) | 自主上传完整约定 |
| [docs/RELEASE_NOTES_2.1.0.md](docs/RELEASE_NOTES_2.1.0.md) | 2.1.0 发行说明 |
| [DESIGN_V2.1_AUTONOMOUS_UPLOAD.md](DESIGN_V2.1_AUTONOMOUS_UPLOAD.md) | v2.1 设计记录 |

## License / 许可

[MIT](LICENSE) © 2026 waynewayne893.

---

*DeepSeek Harness plugin · Git inspection · Hash-chained audit · Advisory-only write path*
