<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：讓每個程式開發 Agent 始終依循核准的計畫推進" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>讓每個程式開發 Agent 始終依循核准的計畫推進。</strong><br>
  計畫只需改一次。Align 會把它送達團隊共享的 Claude Code、Codex、Cursor、Gemini CLI 與 Antigravity 工作階段，並能在 Agent 下一次編輯之前讓它停下。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">快速上手</a> · <a href="#why-align">為什麼需要 Align</a> · <a href="#how-it-works">運作方式</a> · <a href="#what-align-does-not-do-yet">限制</a> · <a href="../user/getting-started.md">文件</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="一項計畫變更先獲得核准，再發佈到執行中的 Claude Code 工作階段，接著目標被暫停，Agent 的下一次編輯因此被阻擋。最後，團隊成員的編輯落到一個草稿分支。" width="100%">
</p>

<p align="center"><sub>使用範例資料的互動式預覽：核准計畫變更，發佈到執行中的工作階段，然後暫停目標。Agent 的下一次編輯會被拒絕。</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## 先用自己的工作階段試試

`align audit` 讀取你電腦上已有的 Claude Code 和 Codex 記錄，顯示你反覆給出的指示。它不需要帳號、伺服器或 API 金鑰，不傳送任何內容，也不寫入任何內容。

```sh
# macOS，使用 Homebrew
brew install liminalworksinc/tap/align

# 或 macOS / Linux，使用 Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

以下是部分輸出，來自五個虛構的工作階段：

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

它只對你輸入的文字做模式比對，所以請把這些次數當作值得查看的提示，而不是量測結果。[稽核的運作方式](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## 為什麼需要 Align？

你會對一個 Agent 重複同樣的話，團隊就會對所有 Agent 重複同樣的話。計畫在 Slack 或文件裡變了，已經在執行的工作階段卻還在照舊計畫開發。

| 沒有 Align | 使用 Align |
| --- | --- |
| **Agent 偏離目標。** 執行中的工作階段仍照昨天的規格工作。 | 目標有版本、負責人和限制。核准者發佈新版本後，共享到該目標的工作階段會在下一次提示時收到（在 Cursor 中是下一次工具呼叫之後）。 |
| **想讓 Agent 停下，得先找到它的終端機。** | 在 Web 應用程式中暫停目標或停止共享的工作階段。Agent 所在的電腦同步之後，本機 hook 會阻擋它的下一次工具呼叫。 |
| **Agent 的編輯難以追溯和復原。** | 沙箱編輯需要你的核准，會留下記錄實際傳送內容的收據，並可用 `align undo` 復原。 |
| **團隊成員在聊天中貼上 diff。** | 把審查或編輯請求傳送到團隊成員的收件匣。收到的編輯可以落到草稿分支，不影響對方的工作檔案。 |
| **看到帳單才知道 Token 花了多少。** | 依目標查看用量（依公開定價估算），並設定團隊每月預算，在 80% 和 100% 時通知。 |

<a id="quick-start"></a>
## 快速上手

系統需求為 **Node.js 24 或更新版本**以及 git。一切都在你的電腦上執行，無須任何外部帳號。首次執行會下載套件，需要幾分鐘。安裝程式會取得最新的發行版本並以提交 ID 驗證；再次執行即可更新。

**1. 安裝 CLI 和 Web 應用程式。**

```sh
# macOS 或 Linux：align CLI 與本機 Web 應用程式，位於 ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 或在 macOS 上：以 Homebrew 安裝 CLI，再只安裝 Web 應用程式
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

如果你已在[上文](#try-it-on-your-own-sessions-first)安裝 CLI，只需執行帶有 `--app-only` 的那一行，它會補裝 Web 應用程式。如果用 curl 安裝後 shell 找不到 `align`，請把 `~/.local/bin` 加入 `PATH`。

**2. 啟動 Web 應用程式。**

```sh
cd ~/.align-app
npm run quickstart    # 自動安裝相依套件、啟動 Align 並開啟預填登入連結
```

首次啟動時，Align 會在 `/` 提供免登入互動式公開預覽，建立一個 **Local owner** 帳號（`owner@align.localhost`），並在終端機印出一次性登入連結（同時寫入 `data/v2/sign-in.txt`）。開啟該連結即可建立新工作區，或直接探索內建的 **Northstar** 範例工作區。請讓應用程式保持執行。

**3. 在第二個終端機中連接你的程式設計 Agent。**

```sh
align login --server http://127.0.0.1:3100   # 前往 /app/device 核准裝置驗證碼
align install                                # 為偵測到的開發工具安裝 hooks（Claude Code、Codex、Antigravity、Cursor、Gemini CLI）
```

**4. 把一個資料夾中的新工作階段共享到某個目標。** 只有共享的工作階段才會收到計畫更新、暫停和停止。這裡的名稱來自範例工作區，請換成你自己的。

```sh
cd ~/your-project
align goals                                  # 可選擇的目標
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 顯示將要傳送的內容
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 正式開啟
```

現在在該資料夾中啟動新的 Claude Code 或 Codex 工作階段：一開始就會帶入目標、衡量指標與限制。在 Codex 中，請先開啟 `/hooks` 並信任 Align 的 Hooks。如果只想共享目前的工作階段，請在其中輸入 `::align share`。`align unshare --dir` 會移除資料夾規則。

要查看這台電腦上的所有 Agent 以及它們需要你做什麼，請執行 `align open`（0.5.0 之後的版本）：它會在瀏覽器中開啟 **Mission Control**，如果 Align 背景服務沒有執行，也會將其啟動。如果它啟動了該服務，請略過步驟 5 中的 `align supervise up`。

**5. 選用：開啟程式碼審查、沙箱編輯和團隊成員請求。**

```sh
align on --provider anthropic                # 或 openai（預設），或搭配 --base-url 與 --model 使用 openai-compatible
                                             # 在 Linux 上請加上 --allow-software-key
align supervise install
align supervise up                           # 上述審查與收件匣使用的服務，請保持執行
```

用 Ctrl+C 停止該服務；0.5.0 之後的版本也可以在任何終端機執行 `align supervise stop`。

如需完整的操作導覽（通行金鑰、邀請成員、MCP 設定與日常工作流程），請參閱 [docs/user/getting-started.md](../user/getting-started.md)。如需環境變數、資料保留排程、團隊預算、測試套件與自架部署（`HOSTED=1`），請參閱 [docs/OPERATIONS.md](../OPERATIONS.md)。

<a id="how-it-works"></a>
## 運作方式

```mermaid
flowchart LR
    Team["你的團隊"] -- "提案並核准" --> Goals["版本化目標"]
    Goals -- "發佈、暫停、停止" --> CLI["align CLI 與 hooks<br/>在每台電腦上"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "唯讀 MCP" .-> Apps["其他 AI 應用程式"]
```

1. **由人做決定。** 任何人都可以提議修改目標，只有該目標的核准者可以接受。**核准不等於發佈：** 在核准者發佈新版本之前，共享的工作階段會停留在目前版本。目標負責人也可以不經提案直接儲存新版本，相關工作階段會在下一輪收到。
2. **由本機 hooks 送達。** Hooks 只讀取本機檔案，從不存取網路，時限為 300 ms。更新由背景的一次短同步取得，共享工作階段中的提示最多等待最新計畫 1.5 秒。暫停和停止會阻擋工具呼叫，直到被解除。它們在同步送達電腦之後才生效，所以在此之前的一次工具呼叫仍會執行。
3. **離開你電腦的內容由你核准。** 程式碼審查、沙箱編輯和團隊成員請求都需要你確認：macOS 上使用 Touch ID，Linux 和 SSH 上使用本機金鑰。對信任的人和儲存庫，你可以儲存權限。

**你的提示詞和模型流量從不經過 Align。** 工作階段在你共享之前保持私密，共享時預設只傳送中繼資料。Web 應用程式所用的框架 Next.js 會向其開發商傳送使用情況報告，除非將其關閉：0.5.0 之後的版本會關閉它，在 0.5.0 及更早版本中請設定 `NEXT_TELEMETRY_DISABLED=1`。請參閱[安全概覽](../trust/security-overview.md)和[隱私權政策](../trust/privacy-policy.md)。

<a id="what-align-does-not-do-yet"></a>
## Align 目前做不到的事

- **它不檢查工作成果。** Align 記錄哪些目標已送達、已讀取，不記錄 Agent 是否達成目標。佐證連結會標明由誰新增，但未經查核。
- **它只能更新或停止你透過 `align` CLI 共享的工作階段。** 僅透過 MCP 連線的 AI 應用程式可以讀取目標，但 Align 無法停止它，也無法得知它依據的是哪個版本。
- **各個 Agent 的支援程度不同。** 例如，Codex 託管的 `WebSearch` 會繞過 hook；Cursor 不顯示團隊成員的請求，其 Token 用量也無法在本機計量。請參閱[各 Agent 的支援情況](../../packages/align-agent/README.md#coding-apps)。
- **目標限制和阻擋規則不是安全邊界。** 目標的限制只作為上下文提供給 Agent，不會阻擋任何操作。你可以新增的本機阻擋規則只讀取 Agent 寫出的指令，看不到指令碼、別名或其他程式隨後做了什麼。對於不允許推送的分支，請在 Git 代管平台上使用分支保護。
- **目標決策紀錄沒有密碼學簽章。** 它們儲存在 Align 的資料庫中，與用於核准傳輸的本機簽章是兩回事。
- **尚無外部團隊對它做過獨立評估。** 請參閱[路線圖](../roadmap/active-work.md)。

## CLI 指令一覽

<details>
<summary>常用指令</summary>

| 指令 | 用途 |
| --- | --- |
| `align status` | 跨已配對工作區、啟用中 Hooks、審查、Teammate Inbox 與本機服務的統一唯讀摘要（支援 `--json`） |
| `align doctor` | 驗證本機狀態儲存庫、工具 Hook 探測、核准金鑰狀態與選用的線上連線能力（`--fix`、`--online`） |
| `align audit` | 讀取你在本機最近的程式設計工作階段，列出你反覆說的話和可能糾正過 Agent 的地方，並給出一項可以嘗試的改動（`--last <n>`、`--days <n>`、`--show-text`、`--json`）。`--since <date>` 比較某次改動前後的日子。不傳送也不寫入任何內容 |
| `align on` | 設定跨系統核准（macOS Touch ID 或 Linux/SSH Ed25519 TTY）、BYOK 供應商（Anthropic / OpenAI / 本機端點）、零 Docker 或封閉容器沙盒與 Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | 為團隊成員建立交接連結：預設為程式碼審查，也可用 `--change` 或 `--message`（`--files` 選擇要包含的內容）。每一次都要先由你在 Align 視窗中核准 |
| `align sent` | 列出從本機送出的審查、修改與團隊成員請求（`align sent --show <sha256>` 可逐位元組檢視原始內容；`align sent --share-card` 可印出無原始碼的 Markdown PR 安全收據）。已分享工作階段的資料不在此清單中：`align sessions` 會顯示哪些工作階段已分享 |
| `align undo` | 復原目前儲存庫中最近一次套用的沙盒編輯 |
| `align inbox` | 檢視收到與發出的團隊成員程式碼審查及編輯請求（對應 `/app/inbox`） |
| `align approve [<id>]` | 答覆團隊成員請求（`ho_...`）；0.5.0 之後的版本還可以在你自己的終端機中簽署程式設計應用程式在 Linux 或 SSH 上等待的核准（`ap_...`）；不帶 id 時列出等待中的項目（另見 `align decline`、`align withdraw`） |
| `align drafts <person> on` | 將指定成員送來的編輯請求套用至全新草稿分支，不更動你目前的工作樹檔案 |
| `align permissions` | 檢視或撤銷針對特定儲存庫或成員儲存的權限 |
| `align limit <dollars>` | 設定每日消費上限（單位：美元） |
| `align budget` | 檢視目前目錄所屬的 UTC 月度團隊預算（透過 `align budget request` 提交核准申請） |
| `align data-sharing` | 檢視並控制哪些中繼資料、`--signals`、衍生檢查結果或摘錄可以離開本機 |

</details>

執行 `align advanced` 查看更底層的指令，或參閱[完整 CLI 參考](../../packages/align-agent/README.md)。

## 文件與架構

| 主題 | 參考連結 |
| --- | --- |
| 入門教學與日常工作流程 | [快速入門指南](../user/getting-started.md) · [專案文件導覽](../README.md) |
| CLI、Hooks、沙盒與本機監控 | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [通訊協定（Wire Contract）](../v2/WIRE.md) |
| 設定、預算、系統管理與測試 | [維運與設定指南](../OPERATIONS.md) |
| 自架部署與 Docker / Fly.io 部署 | [部署託管指南](../HOSTING.md) · [資料保留排程](../RETENTION.md) |
| 透過 OAuth MCP 連接 AI 應用程式 | [MCP 設定指南](../MCP.md) |
| 行為規格書 | [`specs/align/spec.md`](../../specs/align/spec.md) · [時間配比實驗](../ALLOCATION_EXPERIMENT.md) |
| 資安、隱私與漏洞通報 | [資安概覽](../trust/security-overview.md) · [隱私權政策](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| 參與貢獻與多語翻譯 | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [社群行為準則](../../CODE_OF_CONDUCT.md) |

## 社群與貢獻

如果 Align 讓你的程式開發 Agent 運作更有條理，歡迎替本專案加上 Star、透過 [Issue](https://github.com/liminalworksinc/align/issues) 回報錯誤或流程問題，或直接提交 [Pull Request](https://github.com/liminalworksinc/align/pulls)。我們歡迎程式碼、文件以及 `docs/i18n/` 多語系 README 翻譯的貢獻；開始前請參閱 [CONTRIBUTING.md](../../CONTRIBUTING.md)，資安漏洞負責任揭露流程請參閱 [SECURITY.md](../../SECURITY.md)。

<p align="center">
  依據 <a href="../../LICENSE">MIT 授權條款</a> 開源釋出。<br>
  由 <strong>Sean Nejad</strong> 與 <strong>Shruti Rajagopal Nejad</strong> 於 Liminal 打造。
</p>
