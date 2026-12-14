<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：让每个编程 Agent 始终按已批准的计划前进" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>让每个编程 Agent 始终按已批准的计划前进。</strong><br>
  观察 Agent 的工作，按已批准的目标进行协调，并在需要时才启用经人工授权的控制。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID 与 Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">从现有工作流开始</a> · <a href="#see-it-in-action">实景预览</a> · <a href="#quick-start">快速开始</a> · <a href="#how-it-works">工作原理</a> · <a href="#why-align">为什么选择 Align</a> · <a href="../../packages/align-agent/README.md">CLI 与命令</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">运维与自托管</a> · <a href="../../SECURITY.md">安全与信任</a>
</p>

---

<a id="start-with-your-workflow"></a>
## 从现有工作流开始

已经有 Agent、规则、记忆或自定义 harness？评估 Align 无需替换它们。先用合成数据，检查 Align 能提供哪些额外证据。

- 观察：在适配器覆盖范围内查看本地执行简报、工具历史、指令变更、冲突和费用估算。 [评估现有 harness](../user/evaluate-existing-harness.md).
- 协调：版本化目标、决策、启动变更、送达记录和显式共享。 [快速开始](#quick-start).
- 控制（可选）：受支持的目标暂停、引导、护栏、经授权的审查和沙盒编辑。 [CLI](../../packages/align-agent/README.md).

本页描述源代码。即使版本号相同，已发布的 CLI 也可能落后于 main。请核对发布对应的提交。英文 README 和对应提交的文档是完整参考。 [已发布的 CLI 版本](https://github.com/liminalworksinc/align/releases) · [英文完整参考](../../README.md).

---

<a id="see-it-in-action"></a>
## 实景预览

**公开首页与可交互的 Northstar 控制闭环预览（`/`）：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align 公开首页与可交互的 Northstar 控制闭环预览" width="100%">
  </picture>
</p>

**多人协作的队友收件箱（`/app/inbox`）与 4 项日常工作循环导航：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align 队友收件箱与 4 项日常工作循环导航" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## 为什么选择 Align？

计划变化时 Agent 仍在工作。Align 将人的决策、已观察的执行与证据联系起来。送达记录不能证明 Agent 遵循了计划。

---

## 当前源代码中的能力

- 包含 Claude Code、Codex、Antigravity、Cursor、Gemini CLI 和 OpenCode 的适配器。事件覆盖、计量和控制能力各不相同；钩子失败或被绕过可能限制覆盖范围。 [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- 目标与提案：有权限的成员提出变更，由审批者决定；批准与启动是两个步骤。OAuth MCP 可读取授权目标，并在显式选择加入时添加证据链接；不能批准目标，也不能停止仅通过 MCP 连接的客户端。 [MCP](../MCP.md).
- 本地监督：执行简报、日志、指令来源和关注信号。本地监督并非严格只读；部分工具可更改项目归属。引导、护栏、wake、代理和 OTLP 均为可选功能。 [评估现有 harness](../user/evaluate-existing-harness.md).
- 可选的 BYOK 审查、不需要 Docker 的补丁 worktree 编辑，或显式启用的容器执行。受支持的传输需要授权或适用的已保存权限。Touch ID 使用 Secure Enclave；当前源代码中 Linux/SSH 软件密钥需显式选择启用。WebAuthn 用于浏览器登录。 [CLI](../../packages/align-agent/README.md).
- Teammate Inbox 与交接链接：仅创建邀请不会上传源码内容，但收件人、脱敏摘要和元数据会发送到工作区服务器。费用视图提供估算和预算，覆盖范围因适配器而异。 [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## 工作原理

人定义并批准计划，再启动变更。受支持的钩子读取本地状态，并可能在后台同步。主动控制需单独启用；送达记录不能证明结果。

[完整能力与限制](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## 快速开始

需要 Node.js 24 或更高版本。选择一种安装路径；依赖安装和构建可能需要时间。

### A. 本地 Web 应用与源码构建的 CLI（macOS / Linux）

运行前请审查脚本和预期变更。完整安装默认将仓库克隆到 ~/.align-app 并构建 CLI。为可复现评估，请使用已审查的提交。

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --dry-run
bash align-install.sh
```

```sh
cd ~/.align-app
npm run quickstart
```

应用默认监听 127.0.0.1:3100。连接真实 Agent 前，请打开一次性登录链接并体验 Northstar 示例工作区。请勿泄露登录码。

### B. 仅安装 CLI（现有服务器或本地监督）

以下两种方法任选其一。Homebrew（macOS）：

```sh
brew install liminalworksinc/tap/align
```

或使用 A 中已审查的脚本（macOS / Linux）及固定发布版本的校验和：

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --cli-only --dry-run
bash align-install.sh --cli-only
```

```sh
align --version
align doctor
```

这两种方式均不会创建 Web 应用或其源码目录。请核对发布版本对应的提交；doctor 可能报告可选配置尚未完成。

### 需要时连接 harness

对 A 中的本地服务器请显式指定地址。否则 login 可能选择托管服务器或已保存的服务器。先预览钩子变更，再安装选定适配器。请先使用隔离测试账户。

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

首次本地观察无需配对工作区或运行 align on。请按评估指南操作，不注册 MCP 或启用主动控制。审查数据路径后再启用 BYOK 等控制。 [评估现有 harness](../user/evaluate-existing-harness.md).

---

## CLI 速览

常用命令；全部选项见 CLI 参考。

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [评估现有 harness](../user/evaluate-existing-harness.md)

---

## 为信任而建，拒绝概念炒作

工作区共享默认发送元数据，额外信号、派生结果和片段需要对应的显式选择。本地监督可能将提示、工具参数和结果保存到独立的本地台账（默认 ~/.align-local）。原始事件默认保留 7/14/30 天，汇总和部分记录保留更久。卸载不会删除台账或原始对话记录。

模型提供商连接、可选本地代理/OTLP 和决策模型有各自的数据路径。请检查目标地址和设置，不要假设完全没有网络通信。

Align 不独立验证证据链接或结果，不证明架构推理，也不自动诊断所有重复纠正。工作区决策记录未进行加密签名。无法停止仅通过 MCP 连接的客户端。历史运行审计与通用建议仍属实验功能。尚无外部团队完成独立评估。

[数据与清理](../user/evaluate-existing-harness.md#data-and-cleanup) · [安全与保留策略](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
  基于 <a href="../../LICENSE">MIT 许可证</a> 开源。<br>
  由 <strong>Sean Nejad</strong> 与 <strong>Shruti Rajagopal Nejad</strong> 于 Liminal 打造。
</p>
