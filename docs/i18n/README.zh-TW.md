<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align：讓每個程式開發 Agent 始終依循核准的計畫推進" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>讓每個程式開發 Agent 始終依循核准的計畫推進。</strong><br>
  專為 Claude Code、Codex、Antigravity、Cursor 與 Gemini CLI 打造的版本化團隊目標、多供應商 BYOK 程式碼審查、支援跨系統核准的零 Docker 與封閉容器可復原沙盒，以及多人協作的團隊成員收件匣（Teammate Inbox）。
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="支援 Claude Code、Codex、Antigravity、Cursor 與 Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID 與 Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">實機預覽</a> · <a href="#quick-start">快速上手</a> · <a href="#how-it-works">運作方式</a> · <a href="#why-align">為什麼需要 Align</a> · <a href="../../packages/align-agent/README.md">CLI 與指令</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">維運與自架部署</a> · <a href="../../SECURITY.md">資安與信任</a>
</p>

---

<a id="see-it-in-action"></a>
## 實機預覽

**公開首頁與互動式 Northstar 控制迴圈預覽（`/`）：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align 公開首頁與互動式 Northstar 控制迴圈預覽" width="100%">
  </picture>
</p>

**多人協作團隊成員收件匣（`/app/inbox`）與 4 項日常工作循環導覽：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align 團隊成員收件匣與 4 項日常工作循環導覽" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## 為什麼需要 Align？

程式開發 Agent 推進得很快，但團隊的計畫變得更快。一旦缺少共用的控制層，執行中的工作階段就會偏離昨天的舊規格、程式碼變更未經審查直接落地、Token 花費要等到月底帳單寄來才曝光，而跨成員的 Agent 協作更會退化成在 Slack 上互貼 diff。

| 常見痛點 | 沒有 Align | 使用 Align |
| --- | --- | --- |
| **Agent 偏離計畫** | 計畫調整只寫在 Slack 或 Notion 裡，執行中的工作階段依然照昨天的舊規格開發。 | 不可變的版本化目標、明確的核准者名單、每次讀取皆保留送達回條，並可跨 Claude Code、Codex、Antigravity、Cursor 與 Gemini CLI 即時送出重規劃（replan）、暫停（hold）或停止（stop）指令。 |
| **毫無防護的修改與審查** | 單次 Shell 執行直接改動你的工作樹，既無稽核紀錄也無法復原。 | 多供應商 BYOK 程式碼審查（Anthropic、OpenAI 或本機 OpenAI 相容端點）、零 Docker 的 `patch_worktree` 或封閉容器沙盒編輯，搭配跨系統本機核准（macOS Touch ID 或 Linux/SSH Ed25519 TTY；瀏覽器登入支援 WebAuthn 通行金鑰）、逐位元組收據（`align sent --share-card`），並可透過 `align undo` 立即復原。 |
| **花費完全不透明** | 看不出哪些目標在燒 Token，也無法掌握團隊何時突破月預算。 | 依官方定價在本機計量對話紀錄消耗（對雲端不透明的用戶端誠實標示未計量狀態）、目標層級的 Agent 時間配比，以及具備 80% / 100% 提醒的團隊月預算。 |
| **靠聊天室複製貼上審查** | 同事透過即時通訊軟體來回傳 patch，很容易互相覆寫正在編輯的檔案。 | 多人協作的 **Teammate Inbox**（`/app/inbox`）與靜態零位元組留存的 `/app/h/<token>` 交接邀請連結，可單次核准、儲存長期權限，或將收到的修改套用至新的草稿分支（`align drafts`）。 |

---

## Align 目前提供的功能

<table>
  <tr>
    <td><b>版本化目標與變更提案</b></td>
    <td>為公司與團隊定義明確的目標，包含負責人、衡量指標與邊界限制（<code>must</code>、<code>must not</code>、<code>out of scope</code>）。任何成員皆可在<b>目標提案</b>（<code>/app/w/&lt;ws&gt;/requests</code>）發起變更，僅核准者名單內的成員有權拍板（其餘成員將收到 HTTP 403），且<b>核准不等於上線</b>：在核准者正式發佈更新前，已連線的工作階段都會維持在現行版本。目標的負責人也可以不經提案直接儲存新版本，該目標的工作階段會在下一輪收到。</td>
  </tr>
  <tr>
    <td><b>橫跨 5 大開發工具的即時 Hooks</b></td>
    <td>透過零相依的 <code>align</code> CLI 配對你的電腦，連接 <b>Claude Code</b>、<b>OpenAI Codex</b>、<b>Antigravity</b>、<b>Cursor</b> 與 <b>Gemini CLI</b>（另含 OpenCode）。離線 Hooks 在 300 ms 時限內執行完畢，於本機計量 Token 用量、誠實回報各工具能力與執行邊界狀態，並在下一次提示詞或工具呼叫時送達已發佈的目標差異、replan / checkpoint / switch-goal 請求、停止指令，以及預設阻斷（fail-closed）的目標暫停狀態。</td>
  </tr>
  <tr>
    <td><b>多供應商 BYOK、零 Docker 沙盒與跨系統核准</b></td>
    <td>執行 <code>align on</code> 即可透過直連 TLS 使用 <b>Anthropic</b>、<b>OpenAI</b> 或<b>本機 / OpenAI 相容</b> BYOK 端點（提示詞絕不經由 Align 代理）。立即以<b>零 Docker</b> Tier 1（<code>patch_worktree</code>）模式啟動，或升級為無網路的 Tier 2 封閉容器（<code>align sandbox setup</code>）。每次敏感傳輸皆於本機經 <b>macOS Touch ID</b>（Secure Enclave P-256）或 Linux/SSH <b>Ed25519 TTY 軟體金鑰</b>核准（瀏覽器登入支援 <b>WebAuthn 通行金鑰</b>），逐位元組記錄於 <code>align sent</code>，可透過 <code>align sent --share-card</code> 匯出 PR 就緒的 Markdown 卡片，以 <code>align limit</code> 設定花費上限，並以 <code>align undo</code> 乾淨復原。</td>
  </tr>
  <tr>
    <td><b>多人協作 Teammate Inbox 與 <code>/app/h/&lt;token&gt;</code> 交接</b></td>
    <td>透過 <code>align ask</code>、<code>/app/inbox</code> 或 <code>align inbox</code> 與團隊成員互傳程式碼審查與編輯請求。將靜態零位元組留存的 <code>/app/h/&lt;token&gt;</code> 交接邀請連結分享給尚未加入工作區的同事（雙方確認前不會上傳任何原始碼位元組），支援單次核准、依儲存庫或成員儲存權限、婉拒，或將收到的修改套用至全新草稿分支（<code>align drafts</code>），完全不影響你目前的工作樹。</td>
  </tr>
  <tr>
    <td><b>Agent 時間配比與團隊預算</b></td>
    <td>為目標掛載版本化的 Agent 時間目標配比，在 Spend 頁面檢視過去 7 天與過去 6 週的實際佔比，並可選擇性地將新工作階段導離已超標的目標（<a href="../ALLOCATION_EXPERIMENT.md">詳細說明</a>）。支援以 UTC 計算的月度團隊預算、額度管理、CSV 匯出，以及不中斷作業的 80% / 100% 通知。</td>
  </tr>
  <tr>
    <td><b>唯讀 OAuth MCP</b></td>
    <td>讓 AI 應用程式透過 OAuth 連線至 <code>/api/mcp</code>，以已連線使用者的身分讀取目標、限制條件、提案、決策紀錄、指令、團隊請求與摘要。任何 MCP 工具都無法建立、修改或核准目標；若選擇性啟用 <code>changes:evidence</code>，則可附加標記來源的佐證連結（<a href="../MCP.md">設定方式</a>）。</td>
  </tr>
  <tr>
    <td><b>本機優先與內建信任頁面</b></td>
    <td>預設於本機 <code>127.0.0.1:3100</code> 執行，僅需單一 SQLite 檔案且無須外部帳號或資料庫（開箱即啟用 Teammate Inbox）；亦可切換至託管模式（<code>HOSTED=1</code>）自架部署，整合 Turnstile、通行金鑰（Passkeys）、Google/GitHub OAuth、電子郵件驗證碼、自動資料保留排程，以及直接由 <code>docs/trust/</code> 建置的即時 <code>/privacy</code> 與 <code>/trust</code> 頁面。</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## 運作方式

```mermaid
flowchart LR
    People["團隊與核准者 (/app)"] --> Proposals["版本化目標與提案"]
    People --> Inbox["團隊收件匣 (/app/inbox & /app/h/token)"]
    Proposals -- "發佈 / 暫停 / 停止" --> CLI["align CLI 與 Hooks (本機 SQLite)"]
    Proposals -- "唯讀 OAuth" --> MCP["/api/mcp (MCP 伺服器)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK 審查與零 Docker / 容器沙盒"]
    MCP -. "目標、限制、摘要" .-> Agents
```

1. **由人在 Web 應用程式中做決策。** 目標帶有不可變版本號、衡量指標、限制邊界與時間配比。核准者審核提案，並自行決定何時向執行中的工作階段發佈變更。
2. **本機 Hooks 維持工作階段同步。** 橫跨 Claude Code、Codex、Antigravity、Cursor 與 Gemini CLI 的離線 Hooks 只讀取本機檔案（絕不發起網路請求），在 300 ms 內結束，並於背景觸發一次輕量的單輪 `align sync`。停止與目標暫停在同步送達本機後即以預設阻斷（fail-closed）生效；在此之前的一次工具呼叫仍會執行。
3. **敏感的本機操作全程受控。** 直連 BYOK 審查（Anthropic、OpenAI 或本機端點）、零 Docker 或封閉容器沙盒編輯，以及 `/app/h/<token>` 團隊交接皆須經人工核准（macOS Touch ID 或 Linux/SSH Ed25519 TTY；WebAuthn 通行金鑰用於瀏覽器登入），保留完整的本機收據（`align sent --share-card`），且能乾淨地復原。

---

<a id="quick-start"></a>
## 快速上手

系統需求為 **Node.js 24 或更新版本**以及 git。一切都在你的電腦上執行，無須任何外部帳號。首次執行會下載套件，需要幾分鐘。安裝程式會取得最新的發行版本並以提交 ID 驗證；再次執行即可更新。

```sh
# macOS 或 Linux：align CLI 與本機 Web 應用程式，位於 ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 或在 macOS 上：以 Homebrew 安裝 CLI，再只安裝 Web 應用程式
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. 啟動本機 Web 應用程式（監聽 127.0.0.1:3100，單一 SQLite 檔案位於 data/）
cd ~/.align-app
npm run quickstart    # 自動安裝相依套件、啟動 Align 並開啟預填登入連結
# 或手動執行：npm ci && npm run dev
```

首次啟動時，Align 會在 `/` 提供免登入互動式公開預覽，建立一個 **Local owner** 帳號（`owner@align.localhost`），並在終端機印出一次性登入連結（同時寫入 `data/v2/sign-in.txt`）。開啟該連結即可建立新工作區，或直接探索內建的 **Northstar** 範例工作區。

```sh
# 2. 在另一個終端機中，將 align CLI 與本機伺服器配對
align login --server http://127.0.0.1:3100   # 前往 /app/device 核准裝置驗證碼
align install                                # 為偵測到的開發工具安裝 hooks（Claude Code、Codex、Antigravity、Cursor、Gemini CLI）

# 3. 將某個資料夾的新工作階段分享到一個目標。在此之前，不會有任何內容送達代理，也不會傳送任何工作階段資料
cd ~/your-project
align goals                                  # 可選擇的目標
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # 顯示將要傳送的內容
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # 正式開啟
```

現在在該資料夾中啟動新的 Claude Code 或 Codex 工作階段：一開始就會帶入目標、衡量指標與限制。在 Codex 中，請先開啟 `/hooks` 並信任 Align 的 Hooks。

```sh
# 4. 選用：模型審查、沙箱修改、核准與 Teammate Inbox。會要求輸入模型供應商的 API 金鑰
align on --provider anthropic                # 或 openai（預設），或搭配 --base-url 與 --model 使用 openai-compatible
                                             # 在 Linux 上請加上 --allow-software-key
align supervise up                           # 上述審查與收件匣使用的服務，請保持執行
```

如需完整的操作導覽（通行金鑰、邀請成員、MCP 設定與日常工作流程），請參閱 [docs/user/getting-started.md](../user/getting-started.md)。如需環境變數、資料保留排程、團隊預算、測試套件與自架部署（`HOSTED=1`），請參閱 [docs/OPERATIONS.md](../OPERATIONS.md)。

---

## CLI 指令一覽

用於本機協同、隱私控管、預算檢視與團隊流程的頂層指令（執行 `align advanced` 查看底層指令；仍保留 `align v3 <subcommand>` 作為相容別名）：

| 指令 | 用途 |
| --- | --- |
| `align status` | 跨已配對工作區、啟用中 Hooks、審查、Teammate Inbox 與本機服務的統一唯讀摘要（支援 `--json`） |
| `align doctor` | 驗證本機狀態儲存庫、工具 Hook 探測、核准金鑰狀態與選用的線上連線能力（`--fix`、`--online`） |
| `align on` | 設定跨系統核准（macOS Touch ID 或 Linux/SSH Ed25519 TTY）、BYOK 供應商（Anthropic / OpenAI / 本機端點）、零 Docker 或封閉容器沙盒與 Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | 向團隊成員傳送去識別化審查或 `--change` 修改請求，或產生靜態零位元組留存的 `/app/h/<token>` 交接邀請連結 |
| `align sent` | 列出從本機送出的審查、修改與團隊成員請求（`align sent --show <sha256>` 可逐位元組檢視原始內容；`align sent --share-card` 可印出無原始碼的 Markdown PR 安全收據）。已分享工作階段的資料不在此清單中：`align sessions` 會顯示哪些工作階段已分享 |
| `align undo` | 復原目前儲存庫中最近一次套用的沙盒編輯 |
| `align inbox` | 檢視收到與發出的團隊成員程式碼審查及編輯請求（對應 `/app/inbox`） |
| `align approve <id>` | 核准指定的團隊成員請求（另提供 `align decline`、`align withdraw`） |
| `align drafts <person> on` | 將指定成員送來的編輯請求套用至全新草稿分支，不更動你目前的工作樹檔案 |
| `align permissions` | 檢視或撤銷針對特定儲存庫或成員儲存的權限 |
| `align limit <dollars>` | 設定每日消費上限（單位：美元） |
| `align budget` | 檢視目前目錄所屬的 UTC 月度團隊預算（透過 `align budget request` 提交核准申請） |
| `align data-sharing` | 檢視並控制哪些中繼資料、`--signals`、衍生檢查結果或摘錄可以離開本機 |

完整的 CLI 參考文件、工作階段內嵌指令 `::align` 與選用的本機監控功能（`align supervise`），請參閱 [packages/align-agent/README.md](../../packages/align-agent/README.md)。

---

## 為信任而生，而非追逐話題

**預設守護工作階段隱私。** 模型供應商的連線流量絕不會經過 Align。在你主動分享（`align share` 或 `::align share`）之前，所有工作階段都只留存在你的本機。預設分享僅會傳送中繼資料；要附上儲存庫相對路徑與標籤必須明確指定 `--signals`，衍生的限制檢查結果預設關閉（在託管模式下亦僅限本機保留），而主動摘錄則須另外開啟，並明確確認摘錄段落、對象、用途與有效期限。原始對話紀錄始終保留在原本的檔案中。

**Align 目前尚未涵蓋的範圍：**

- **不驗證佐證內容或交付成果。** 佐證連結僅依新增者身分標記（`self-reported` 或 `agent-reported`），系統不會自動查核真偽。Align 記錄的是目標讀取與送達回條，而非驗證 Agent 的產出是否達成目標。
- **目標更新與暫停指令僅能觸及透過 `align` CLI 連線的工作階段，並誠實揭露各工具邊界。** 更新、請求、停止與暫停指令僅會送達已安裝 CLI hooks 的 Claude Code、Codex、Antigravity、Cursor 與 Gemini CLI 工作階段（已知限制會於介面中清楚說明，例如 Codex 託管的 `WebSearch` 會繞過 `PreToolUse`，以及 Cursor 的 Token 用量在本機標記為未計量）。僅透過 MCP 連線的 AI 應用程式可以讀取目標，但無法由 Align 中止。
- **無法得知 MCP 應用程式實際依據哪個目標版本行動。** Home 與 Apps 頁面僅顯示應用程式最後一次連線與最後一次讀取目標的時間，不會記錄它如何使用這些資訊。
- **目標決策紀錄目前不含密碼學簽章。** 工作區決策紀錄儲存在 Align 資料庫中，未附加外部簽章（與用於本機傳輸及團隊收件匣核准的 macOS Touch ID 硬體及 Linux/SSH Ed25519 軟體金鑰核准簽章，以及用於瀏覽器登入的 WebAuthn 通行金鑰分開處理，介面與收據絕不混為一談）。
- **尚未經過外部團隊獨立評估。** Align 正準備迎接 Phase A 外部試點團隊（請參閱 [docs/HOSTING.md](../HOSTING.md) 與 [docs/roadmap/active-work.md](../roadmap/active-work.md)）。

---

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

---

## 社群與貢獻

如果 Align 讓你的程式開發 Agent 運作更有條理，歡迎替本專案加上 Star、透過 [Issue](https://github.com/liminalworksinc/align/issues) 回報錯誤或流程問題，或直接提交 [Pull Request](https://github.com/liminalworksinc/align/pulls)。我們歡迎程式碼、文件以及 `docs/i18n/` 多語系 README 翻譯的貢獻；開始前請參閱 [CONTRIBUTING.md](../../CONTRIBUTING.md)，資安漏洞負責任揭露流程請參閱 [SECURITY.md](../../SECURITY.md)。

<p align="center">
  依據 <a href="../../LICENSE">MIT 授權條款</a> 開源釋出。<br>
  由 <strong>Sean Nejad</strong> 與 <strong>Shruti Rajagopal Nejad</strong> 於 Liminal 打造。
</p>
