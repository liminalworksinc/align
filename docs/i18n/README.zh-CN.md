<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：让每个编程 Agent 始终按已批准的计划前进" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>让每个编程 Agent 始终按已批准的计划前进。</strong><br>
  面向 Claude Code 与 Codex 的版本化团队目标、隔离的 Codex 代码审查、经 macOS Touch ID 确认且可撤销的沙盒编辑，以及多人协作的队友收件箱（Teammate Inbox）。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Works with Claude Code and Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">快速开始</a> · <a href="#how-it-works">工作原理</a> · <a href="#why-align">为什么选择 Align</a> · <a href="../../packages/align-agent/README.md">CLI 与命令</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">运维与自托管</a> · <a href="../../SECURITY.md">安全与信任</a>
</p>

---

<a id="why-align"></a>
## 为什么选择 Align？

编程 Agent 跑得很快，而团队计划变化得更快。缺少统一的控制层时，运行中的会话容易偏离最新规格，代码改动未经审查就直接落地，Token 消耗直到月底收到账单才浮出水面，跨队友的 Agent 协作则沦为在 Slack 里互相粘贴 diff。

| 痛点 | 没有 Align | 使用 Align |
| --- | --- | --- |
| **Agent 偏离目标** | 计划变更停留在 Slack 或 Notion 里，运行中的会话仍在按昨天的旧规格写代码。 | 不可变的版本化目标、明确的审批人集合、每次读取均留有送达回执，并向运行中的会话实时下发重规划（replan）、暂停（hold）或停止（stop）指令。 |
| **无保护的直接修改与审查** | 一次性 Shell 执行直接改写工作区，没有审计记录也无法回滚。 | 隔离的 Codex 代码审查与容器沙盒编辑，经 macOS Touch ID 确认，按字节完整记录于 `align sent`，并可通过 `align undo` 一键撤销。 |
| **Token 开销不透明** | 看不清哪些目标在消耗 Token，也无法及时察觉团队何时超出月度预算。 | 按官方标价在本地计量对话记录消耗、目标级 Agent 时间目标占比，以及带 80% / 100% 提醒的团队月度预算。 |
| **在聊天软件里复制粘贴 diff** | 队友通过聊天工具来回传补丁，很容易互相覆盖本地工作文件。 | 多人协作的 **Teammate Inbox**（`/app/inbox`），支持单次批准、保存长期权限，或将收到的修改落地到新的草稿分支（`align drafts`）。 |

---

## Align 现已提供的能力

<table>
  <tr>
    <td><b>版本化目标与提案</b></td>
    <td>为公司与团队定义清晰的目标，包含负责人、衡量指标与约束边界（<code>must</code>、<code>must not</code>、<code>out of scope</code>）。任何人都可以在<b>目标提案</b>（<code>/w/&lt;ws&gt;/requests</code>）中发起变更，仅审批人集合有权决定（其他人将收到 HTTP 403），且<b>批准不等于上线</b>：在审批人正式发布更新前，已连接的会话仍停留在当前版本。</td>
  </tr>
  <tr>
    <td><b>Claude Code 与 Codex 实时 Hooks</b></td>
    <td>使用零依赖的 <code>align</code> CLI 配对你的电脑，将选定会话共享到指定目标，在本地计量 Token 消耗，并在下一次提示词或工具调用时送达已发布的目标变更、replan / checkpoint / switch-goal 请求、停止指令以及默认阻断（fail-closed）的目标暂停指令。</td>
  </tr>
  <tr>
    <td><b>隔离的 Codex 审查与 Touch ID 确认编辑</b></td>
    <td>在 macOS 上运行 <code>align on</code>，即可直接在编程应用中启用隔离的 Codex 代码审查与容器沙盒编辑。除非已被已保存的权限覆盖，否则每次传输都需要 macOS Touch ID（或 Mac 密码）确认；所有传输均记录在 <code>align sent</code> 中，可用 <code>align limit</code> 设限，并用 <code>align undo</code> 回滚。</td>
  </tr>
  <tr>
    <td><b>多人协作的 Teammate Inbox</b></td>
    <td>通过 <code>/app/inbox</code> 或 <code>align inbox</code> 在工作区队友之间收发代码审查与编辑请求。支持单次批准、按仓库或队友保存权限、拒绝，或将收到的修改直接保存到新的草稿分支，不触碰当前工作区文件。</td>
  </tr>
  <tr>
    <td><b>Agent 时间分配与团队预算</b></td>
    <td>为目标配置版本化的 Agent 时间目标占比，在 Spend 页面追踪近 7 天与近 6 周的实际消耗，并可选择性地引导新会话避开已超配额的目标（<a href="../ALLOCATION_EXPERIMENT.md">查看详情</a>）。支持按 UTC 结算的月度团队预算、额度分配、CSV 导出，以及不中断工作的 80% / 100% 预警通知。</td>
  </tr>
  <tr>
    <td><b>只读 OAuth MCP</b></td>
    <td>让 AI 应用通过 OAuth 连接至 <code>/api/mcp</code>，以当前登录用户身份读取目标、约束、提案、决策记录、指令、团队请求与简报。所有 MCP 工具均无法创建、修改或批准目标；按需开启 <code>changes:evidence</code> 后可附加带来源标记的证据链接（<a href="../MCP.md">配置指南</a>）。</td>
  </tr>
  <tr>
    <td><b>本地优先与内置信任页面</b></td>
    <td>默认运行在本地 <code>127.0.0.1:3100</code>，仅依赖单个 SQLite 文件且无任何外部依赖；也可通过托管模式（<code>HOSTED=1</code>）自托管部署，内置通行密钥（Passkeys）、Google/GitHub OAuth、邮箱验证码、自动数据保留策略，以及直接由 <code>docs/trust/</code> 构建的实时 <code>/privacy</code> 与 <code>/trust</code> 页面。</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## 工作原理

```mermaid
flowchart LR
    People["团队与审批人 (/app)"] --> Proposals["版本化目标与提案"]
    People --> Inbox["队友收件箱 (/app/inbox)"]
    Proposals -- "发布 / 暂停 / 停止" --> CLI["align CLI 与 Hooks (本地 SQLite)"]
    Proposals -- "只读 OAuth" --> MCP["/api/mcp (MCP Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code 与 Codex 会话"]
    CLI -- "macOS Touch ID" --> Sandbox["隔离 Codex 审查与可撤销沙盒"]
    MCP -. "目标、约束、简报" .-> Agents
```

1. **人在 Web 应用中做决策。** 目标包含不可变的版本号、衡量指标、约束边界与目标时间占比。审批人对提案做出决定，并自行选择何时向运行中的会话发布更新。
2. **本地 Hooks 让会话保持同步。** Hooks 仅读取本地文件（从不发起网络请求），在 300 ms 内退出，并在后台触发一次轻量级的 `align sync`。停止锁存（stop latches）与目标暂停（goal holds）会立即默认阻断。
3. **敏感的本地操作始终受控。** 隔离的 Codex 审查、沙盒编辑与队友请求均需经 macOS Touch ID 确认，在隔离容器中执行，保留完整的本地回执，并可干净地撤销。

---

<a id="quick-start"></a>
## 快速开始

需要 **Node.js 24 或更高版本**。无需任何外部账号，30 秒内在本地启动 Align：

```sh
# 一行命令快速安装 align CLI（macOS / Linux，需要 Node.js 24+）
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. 启动本地 Web 应用（监听 127.0.0.1:3100，数据保存在 data/ 目录的单个 SQLite 文件中）
npm ci
npm run dev        # 或执行：npm run build && npm start
```

首次启动时，Align 会创建一个 **Local owner** 账号（`owner@align.localhost`），并在终端打印一次性登录链接（同时保存在 `data/v2/sign-in.txt`）。打开该链接即可创建工作区，或先体验内置的 **Northstar** 示例工作区。

```sh
# 2. 构建 align CLI 并与本地服务配对
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # 在 /app/device 页面确认设备码
node dist/cli.js install                                # 安装 Claude Code 与 Codex hooks

# 3. 可选（macOS）：启用 Touch ID 审批、隔离沙盒与 Teammate Inbox
node dist/cli.js on
```

如需完整上手指南（通行密钥、邀请队友、MCP 配置与日常工作流），请参阅 [docs/user/getting-started.md](../user/getting-started.md)。如需了解环境变量、数据保留策略、团队预算、测试套件与自托管部署（`HOSTED=1`），请参阅 [docs/OPERATIONS.md](../OPERATIONS.md)。

---

## CLI 速览

用于本地协同、隐私控制、预算管理与队友协作的顶层命令（仍保留 `align v3 <subcommand>` 前缀作为兼容别名）：

| 命令 | 说明 |
| --- | --- |
| `align on` | 配置 macOS Touch ID 审批（`/app/approval-key`）、模型提供商密钥、隔离沙盒镜像与 Teammate Inbox |
| `align sent` | 列出所有曾离开本机的负载记录（`align sent --show <sha256>` 可逐字节查看原始内容） |
| `align undo` | 撤销当前代码仓库中最近一次应用的沙盒编辑 |
| `align inbox` | 查看收到与发出的队友代码审查及编辑请求（与 `/app/inbox` 同步） |
| `align approve <id>` | 批准某条队友请求（另提供 `align decline`、`align withdraw`） |
| `align drafts <person> on` | 将某位队友发来的编辑请求落地到新的草稿分支，不改动当前工作区文件 |
| `align permissions` | 查看或撤销针对某个仓库或队友保存的权限 |
| `align limit <dollars>` | 设置每日消费上限（单位：美元） |
| `align budget` | 查看当前目录所属团队的 UTC 月度预算（使用 `align budget request` 提交预算审批请求） |
| `align data-sharing` | 检查并控制允许离开本机的元数据、`--signals`、派生发现或摘录内容 |

完整 CLI 参考手册、会话内联命令 `::align` 以及可选的本地监督功能（`align supervise`），请参阅 [packages/align-agent/README.md](../../packages/align-agent/README.md)。

---

## 为信任而建，拒绝概念炒作

**默认保护会话隐私。** 模型提供商的请求流量从不经过 Align。在你显式共享（`align share` 或 `::align share`）之前，所有会话都完全留在你的本机。默认共享仅发送元数据；附带仓库相对路径与标签需要开启 `--signals`，派生的约束检查发现默认关闭（且在托管模式下仅限本地保留），而主动摘录则需要单独开启，并明确确认摘录片段、受众、用途与过期时间。原始对话记录始终保留在原文件中。

**Align 目前尚未做的事情：**

- **不验证证据或交付结果。** 证据链接仅按添加者身份标注（`self-reported` 或 `agent-reported`），不会做事实校验。Align 记录的是目标读取与送达回执，而不是判断 Agent 的产出是否真正达成了目标。
- **目标更新与暂停指令仅触达通过 `align` CLI 连接的会话。** 更新、请求、停止与暂停指令只对运行了 CLI hooks 的 Claude Code 与 Codex 会话生效。仅通过 MCP 连接的 AI 应用可以读取目标，但无法被 Align 停止。
- **无法知晓 MCP 应用具体依据哪个目标版本执行了操作。** Home 与 Apps 页面只展示应用最近一次连接和最近一次读取目标的时间，而不追踪应用内部如何使用这些目标。
- **目标决策记录尚未进行加密签名。** 工作区决策记录存储在 Align 数据库中，暂未附带外部密码学签名（与用于本地传输和队友收件箱审批的 macOS Touch ID 确认签名相互独立）。
- **尚未有外部团队完成独立评估。** Align 目前仍处于活跃原型阶段，尚未面向外部团队正式部署。

---

## 文档与架构

| 主题 | 参考文档 |
| --- | --- |
| 上手指南与日常工作流 | [快速上手指南](../user/getting-started.md) · [项目文档索引](../README.md) |
| CLI、Hooks、沙盒与本地监督 | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [通信协议（Wire Contract）](../v2/WIRE.md) |
| 配置、预算、运维管理与测试 | [运维与配置指南](../OPERATIONS.md) |
| 自托管与 Docker / Fly.io 部署 | [部署与托管指南](../HOSTING.md) · [数据保留周期](../RETENTION.md) |
| 通过 OAuth MCP 连接 AI 应用 | [MCP 配置指南](../MCP.md) |
| 行为规范文档 | [`specs/align/spec.md`](../../specs/align/spec.md) · [Agent 时间分配实验](../ALLOCATION_EXPERIMENT.md) |
| 安全、隐私与漏洞披露 | [安全概览](../trust/security-overview.md) · [隐私政策](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| 参与贡献与多语言翻译 | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [行为准则](../../CODE_OF_CONDUCT.md) |

---

## 社区与贡献

如果 Align 帮你稳住了编程 Agent 的开发节奏，欢迎点亮 Star、提交 [Issue](https://github.com/liminalworksinc/align/issues) 反馈 Bug 或流程卡点，或直接发起 [Pull Request](https://github.com/liminalworksinc/align/pulls)。我们欢迎代码、文档以及 `docs/i18n/` 多语言 README 翻译贡献，请先阅读 [CONTRIBUTING.md](../../CONTRIBUTING.md) 了解流程，如需负责任地披露安全漏洞请参阅 [SECURITY.md](../../SECURITY.md)。

<p align="center">
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align Star 增长历史曲线图" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  基于 <a href="../../LICENSE">MIT 许可证</a> 开源。<br>
  由 <strong>Sean Nejad</strong> 与 <strong>Shruti Rajagopal Nejad</strong> 于 Liminal 打造。
</p>
