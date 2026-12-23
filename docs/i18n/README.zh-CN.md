<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：让每个编程 Agent 始终按已批准的计划前进" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>让每个编程 Agent 始终按已批准的计划前进。</strong><br>
  计划只需改一次。Align 会把它送达团队共享的 Claude Code、Codex、Cursor、Gemini CLI 与 Antigravity 会话，并能在 Agent 下一次修改之前让它停下。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">快速开始</a> · <a href="#why-align">为什么选择 Align</a> · <a href="#how-it-works">工作原理</a> · <a href="#what-align-does-not-do-yet">限制</a> · <a href="../user/getting-started.md">文档</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="一项计划变更先被批准，再发布到正在运行的 Claude Code 会话，随后目标被暂停，Agent 的下一次修改因此被阻止。最后，队友的修改落地到一个草稿分支。" width="100%">
</p>

<p align="center"><sub>使用示例数据的交互式预览：批准计划变更，发布到运行中的会话，然后暂停目标。Agent 的下一次修改会被拒绝。</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## 先用自己的会话试试

`align audit` 读取你电脑上已有的 Claude Code 和 Codex 日志，显示你反复给出的指令。它不需要账号、服务器或 API 密钥，不发送任何内容，也不写入任何内容。

```sh
# macOS，使用 Homebrew
brew install liminalworksinc/tap/align

# 或 macOS / Linux，使用 Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

以下是部分输出，来自五个虚构的会话：

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

它只对你输入的文字做模式匹配，所以请把这些次数当作值得查看的提示，而不是测量结果。[审计的工作方式](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## 为什么选择 Align？

你会对一个 Agent 重复同样的话，团队就会对所有 Agent 重复同样的话。计划在 Slack 或文档里变了，已经在运行的会话却还在按旧计划开发。

| 没有 Align | 使用 Align |
| --- | --- |
| **Agent 偏离目标。** 运行中的会话仍按昨天的规格工作。 | 目标有版本、负责人和限制。审批人发布新版本后，共享到该目标的会话会在下一次提示时收到（在 Cursor 中是下一次工具调用之后）。 |
| **想让 Agent 停下，得先找到它的终端。** | 在 Web 应用中暂停目标或停止共享会话。Agent 所在的电脑同步之后，本地 hook 会阻止它的下一次工具调用。 |
| **Agent 的修改难以追溯和撤销。** | 沙盒修改需要你的批准，会留下记录实际发送内容的回执，并可用 `align undo` 撤销。 |
| **队友在聊天里粘贴 diff。** | 把审查或修改请求发送到队友的收件箱。收到的修改可以落地到草稿分支，不影响对方的工作文件。 |
| **看到账单才知道 Token 花了多少。** | 按目标查看用量（按官方标价估算），并设置团队月度预算，在 80% 和 100% 时提醒。 |

<a id="quick-start"></a>
## 快速开始

需要 **Node.js 24 或更高版本**以及 git。一切都在你的电脑上运行，无需任何外部账号。首次运行会下载依赖包，需要几分钟。安装脚本会获取最新的发布版本并用提交 ID 校验；再次运行即可更新。

**1. 安装 CLI 和 Web 应用。**

```sh
# macOS 或 Linux：align CLI 与本地 Web 应用，位于 ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 或在 macOS 上：用 Homebrew 安装 CLI，再只安装 Web 应用
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

如果你已经在[上文](#try-it-on-your-own-sessions-first)安装了 CLI，只需运行带 `--app-only` 的那一行，它会补装 Web 应用。如果用 curl 安装后 shell 找不到 `align`，请把 `~/.local/bin` 加入 `PATH`。

**2. 启动 Web 应用。**

```sh
cd ~/.align-app
npm run quickstart    # 自动安装依赖、启动 Align 并打开预填登录链接
```

首次启动时，Align 会在 `/` 提供免登录可交互的公开预览，同时创建一个 **Local owner** 账号（`owner@align.localhost`），并在终端打印一次性登录链接（同时保存在 `data/v2/sign-in.txt`）。打开该链接即可创建工作区，或先体验内置的 **Northstar** 示例工作区。请让应用保持运行。

**3. 在第二个终端中连接你的编码 Agent。**

```sh
align login --server http://127.0.0.1:3100   # 在 /app/device 页面确认设备码
align install                                # 为检测到的客户端安装 hooks（Claude Code、Codex、Antigravity、Cursor、Gemini CLI）
```

**4. 把一个文件夹中的新会话共享到某个目标。** 只有共享的会话才会收到计划更新、暂停和停止。这里的名称来自示例工作区，请换成你自己的。

```sh
cd ~/your-project
align goals                                  # 可选择的目标
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 显示将要发送的内容
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 正式开启
```

现在在该文件夹中启动新的 Claude Code 或 Codex 会话：会话一开始就带有目标、衡量指标与限制。在 Codex 中，请先打开 `/hooks` 并信任 Align 的 Hooks。如果只想共享当前会话，请在其中输入 `::align share`。`align unshare --dir` 会移除文件夹规则。

要查看这台电脑上的所有 Agent 以及它们需要你做什么，请运行 `align open`（0.5.0 之后的版本）：它会在浏览器中打开 **Mission Control**，如果 Align 后台服务没有运行，也会将其启动。如果它启动了该服务，请跳过第 5 步中的 `align supervise up`。

**5. 可选：开启代码审查、沙盒修改和队友请求。**

```sh
align on --provider anthropic                # 或 openai（默认），或配合 --base-url 与 --model 使用 openai-compatible
                                             # 在 Linux 上请加上 --allow-software-key
align supervise install
align supervise up                           # 上述审查与收件箱使用的服务，请保持运行
```

用 Ctrl+C 停止该服务；0.5.0 之后的版本也可以在任意终端运行 `align supervise stop`。

如需完整上手指南（通行密钥、邀请队友、MCP 配置与日常工作流），请参阅 [docs/user/getting-started.md](../user/getting-started.md)。如需了解环境变量、数据保留策略、团队预算、测试套件与自托管部署（`HOSTED=1`），请参阅 [docs/OPERATIONS.md](../OPERATIONS.md)。

<a id="how-it-works"></a>
## 工作原理

```mermaid
flowchart LR
    Team["你的团队"] -- "提议并批准" --> Goals["版本化目标"]
    Goals -- "发布、暂停、停止" --> CLI["align CLI 与 hooks<br/>在每台电脑上"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "只读 MCP" .-> Apps["其他 AI 应用"]
```

1. **由人做决定。** 任何人都可以提议修改目标，只有该目标的审批人可以接受。**批准不等于发布：** 在审批人发布新版本之前，共享会话会停留在当前版本。目标负责人也可以不经提案直接保存新版本，相关会话会在下一轮收到。
2. **由本地 hooks 送达。** Hooks 只读取本地文件，从不访问网络，时限为 300 ms。更新由后台的一次短同步获取，共享会话中的提示最多等待最新计划 1.5 秒。暂停和停止会阻止工具调用，直到被解除。它们在同步送达电脑之后才生效，所以在此之前的一次工具调用仍会执行。
3. **离开你电脑的内容由你批准。** 代码审查、沙盒修改和队友请求都需要你确认：macOS 上使用 Touch ID，Linux 和 SSH 上使用本地密钥。对信任的人和仓库，你可以保存权限。

**你的提示词和模型流量从不经过 Align。** 会话在你共享之前保持私有，共享时默认只发送元数据。Web 应用所用的框架 Next.js 会向其开发商发送使用情况报告，除非将其关闭：0.5.0 之后的版本会关闭它，在 0.5.0 及更早版本中请设置 `NEXT_TELEMETRY_DISABLED=1`。请参阅[安全概览](../trust/security-overview.md)和[隐私政策](../trust/privacy-policy.md)。

<a id="what-align-does-not-do-yet"></a>
## Align 目前做不到的事

- **它不检查工作成果。** Align 记录哪些目标已送达、已读取，不记录 Agent 是否达成目标。证据链接会标明由谁添加，但不经核实。
- **它只能更新或停止你通过 `align` CLI 共享的会话。** 仅通过 MCP 连接的 AI 应用可以读取目标，但 Align 无法停止它，也无法知道它依据的是哪个版本。
- **各个 Agent 的支持程度不同。** 例如，Codex 托管的 `WebSearch` 会绕过 hook；Cursor 不显示队友的请求，其 Token 用量也无法在本地计量。参见[各 Agent 的支持情况](../../packages/align-agent/README.md#coding-apps)。
- **目标限制和阻止规则不是安全边界。** 目标的限制只作为上下文提供给 Agent，不会阻止任何操作。你可以添加的本地阻止规则只读取 Agent 写出的命令，看不到脚本、别名或其他程序随后做了什么。对于不允许推送的分支，请在 Git 托管平台上使用分支保护。
- **目标决策记录没有加密签名。** 它们保存在 Align 的数据库中，与用于批准传输的本地签名是两回事。
- **尚无外部团队对它做过独立评估。** 参见[路线图](../roadmap/active-work.md)。

## CLI 速览

<details>
<summary>常用命令</summary>

| 命令 | 说明 |
| --- | --- |
| `align status` | 汇总已配对工作区、活跃 Hooks、审查记录、Teammate Inbox 与本地服务的统一只读状态（支持 `--json`） |
| `align doctor` | 检查本地状态存储、客户端 Hook 探针、审批密钥状态及可选的在线连通性（`--fix`、`--online`） |
| `align audit` | 读取你在本机最近的编码会话，列出你反复说的话和可能纠正过 Agent 的地方，并给出一项可以尝试的改动（`--last <n>`、`--days <n>`、`--show-text`、`--json`）。`--since <date>` 比较某次改动前后的日子。不发送也不写入任何内容 |
| `align on` | 配置跨系统审批（macOS Touch ID 或 Linux/SSH Ed25519 TTY）、BYOK 模型提供商（Anthropic / OpenAI / 本地端点）、零 Docker 或封闭容器沙盒以及 Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | 为队友创建交接链接：默认为代码审查，也可用 `--change` 或 `--message`（`--files` 选择要包含的内容）。每一次都要先由你在 Align 窗口中批准 |
| `align sent` | 列出从本机发出的审查、修改与队友请求（`align sent --show <sha256>` 可逐字节查看原始内容；`align sent --share-card` 可输出不含源码的 Markdown PR 安全回执卡片）。共享会话的数据不在此列表中：`align sessions` 会显示哪些会话已共享 |
| `align undo` | 撤销当前代码仓库中最近一次应用的沙盒编辑 |
| `align inbox` | 查看收到与发出的队友代码审查及编辑请求（与 `/app/inbox` 同步） |
| `align approve [<id>]` | 答复队友请求（`ho_...`）；0.5.0 之后的版本还可以在你自己的终端中签署编码应用在 Linux 或 SSH 上等待的批准（`ap_...`）；不带 id 时列出等待中的项目（另见 `align decline`、`align withdraw`） |
| `align drafts <person> on` | 将某位队友发来的编辑请求落地到新的草稿分支，不改动当前工作区文件 |
| `align permissions` | 查看或撤销针对某个仓库或队友保存的权限 |
| `align limit <dollars>` | 设置每日消费上限（单位：美元） |
| `align budget` | 查看当前目录所属团队的 UTC 月度预算（使用 `align budget request` 提交预算审批请求） |
| `align data-sharing` | 检查并控制允许离开本机的元数据、`--signals`、派生发现或摘录内容 |

</details>

运行 `align advanced` 查看更底层的命令，或参阅[完整 CLI 参考](../../packages/align-agent/README.md)。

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

## 社区与贡献

如果 Align 帮你稳住了编程 Agent 的开发节奏，欢迎点亮 Star、提交 [Issue](https://github.com/liminalworksinc/align/issues) 反馈 Bug 或流程卡点，或直接发起 [Pull Request](https://github.com/liminalworksinc/align/pulls)。我们欢迎代码、文档以及 `docs/i18n/` 多语言 README 翻译贡献，请先阅读 [CONTRIBUTING.md](../../CONTRIBUTING.md) 了解流程，如需负责任地披露安全漏洞请参阅 [SECURITY.md](../../SECURITY.md)。

<p align="center">
  基于 <a href="../../LICENSE">MIT 许可证</a> 开源。<br>
  由 <strong>Sean Nejad</strong> 与 <strong>Shruti Rajagopal Nejad</strong> 于 Liminal 打造。
</p>
